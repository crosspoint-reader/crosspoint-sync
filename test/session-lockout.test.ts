import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { SESSION_COOKIE, signSession } from '../src/auth/session.js';
import { makeTestApp, md5, registerUser } from './helpers.js';

beforeEach(() => { process.env.TOKEN_ENC_KEY = 'c'.repeat(64); resetEncryptionKeyCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); });

const json = { 'content-type': 'application/json' };
const cookieOf = (res: Response) => /cp_session=[^;]+/.exec(res.headers.get('set-cookie') ?? '')?.[0] ?? '';

async function attackerSession(app: ReturnType<typeof makeTestApp>['app'], headers: Record<string, string>) {
  const { token } = await (await app.request('/api/v1/account/recovery-token', { headers })).json();
  const login = await app.request('/auth/login', { method: 'POST', headers: json, body: JSON.stringify({ token }) });
  expect(login.status).toBe(200);
  return { token, cookie: cookieOf(login) };
}

describe('a credential change signs out other sessions', () => {
  it('ends a session made with a stolen sync key when the password changes', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const attacker = await attackerSession(app, headers);
    expect((await app.request('/auth/me', { headers: { cookie: attacker.cookie } })).status).toBe(200);

    const res = await app.request('/api/v1/account/password', {
      method: 'POST', headers: { ...headers, ...json }, body: JSON.stringify({ key: md5('new password') }),
    });
    expect(res.status).toBe(200);
    const { token: shown } = await res.json();

    expect((await app.request('/auth/me', { headers: { cookie: attacker.cookie } })).status).toBe(401);
    expect((await app.request('/api/v1/account/recovery-token', { headers: { cookie: attacker.cookie } })).status).toBe(401);
    expect((await app.request('/account/kosync/password', {
      method: 'POST', headers: { cookie: attacker.cookie, ...json }, body: JSON.stringify({ password: 'x' }),
    })).status).toBe(401);
    // The master token they read is replaced, so they can't sign in again.
    expect((await app.request('/auth/login', { method: 'POST', headers: json, body: JSON.stringify({ token: attacker.token }) })).status).toBe(401);
    // The owner can read the new one.
    const fresh = await (await app.request('/api/v1/account/recovery-token', { headers: { ...headers, 'x-auth-key': md5('new password') } })).json();
    expect(fresh.token).toMatch(/^xp1_/);
    expect(fresh.token).not.toBe(attacker.token);
    // The password change returned it, so the app can show it right away.
    expect(shown).toBe(fresh.token);
  });

  it('keeps the browser that changed the password signed in', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const other = await attackerSession(app, headers);
    const mine = await attackerSession(app, headers);
    const res = await app.request('/account/kosync/password', {
      method: 'POST', headers: { cookie: mine.cookie, ...json }, body: JSON.stringify({ password: 'newpw' }),
    });
    expect(res.status).toBe(200);
    const renewed = cookieOf(res);
    expect(renewed).toBeTruthy();
    expect((await app.request('/auth/me', { headers: { cookie: renewed } })).status).toBe(200);
    expect((await app.request('/auth/me', { headers: { cookie: other.cookie } })).status).toBe(401);
    // The web page shows the new token, since the saved one stops working.
    const { token } = await res.json();
    expect(token).toMatch(/^xp1_/);
    expect(token).not.toBe(mine.token);
    expect((await app.request('/auth/login', { method: 'POST', headers: json, body: JSON.stringify({ token }) })).status).toBe(200);
    expect((await app.request('/auth/login', { method: 'POST', headers: json, body: JSON.stringify({ token: mine.token }) })).status).toBe(401);
  });

  it('keeps the web app signed in after a password change made with its session', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const other = await attackerSession(app, headers);
    const mine = await attackerSession(app, headers);
    const res = await app.request('/api/v1/account/password', {
      method: 'POST', headers: { cookie: mine.cookie, ...json }, body: JSON.stringify({ key: md5('newpw') }),
    });
    expect(res.status).toBe(200);
    expect((await app.request('/api/v1/account/recovery-token', { headers: { cookie: cookieOf(res) } })).status).toBe(200);
    expect((await app.request('/auth/me', { headers: { cookie: other.cookie } })).status).toBe(401);
  });

  it('ends sessions on recovery and on token rotation', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const a = await attackerSession(app, headers);
    const rec = await app.request('/auth/recover', { method: 'POST', headers: json, body: JSON.stringify({ token: a.token, key: md5('pw2') }) });
    expect(rec.status).toBe(200);
    expect((await app.request('/auth/me', { headers: { cookie: a.cookie } })).status).toBe(401);
    expect((await app.request('/auth/login', { method: 'POST', headers: json, body: JSON.stringify({ token: a.token }) })).status).toBe(401);

    const keyed = { ...headers, 'x-auth-key': md5('pw2') };
    const other = await attackerSession(app, keyed);
    const mine = await attackerSession(app, keyed);
    const rot = await app.request('/auth/token/rotate', { method: 'POST', headers: { cookie: mine.cookie } });
    expect(rot.status).toBe(200);
    expect((await app.request('/auth/me', { headers: { cookie: cookieOf(rot) } })).status).toBe(200);
    expect((await app.request('/auth/me', { headers: { cookie: other.cookie } })).status).toBe(401);
  });

  it('rejects cookies signed before sessions carried a token fingerprint', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    await attackerSession(app, headers);
    const { id } = db.prepare('SELECT id FROM accounts').get() as { id: number };
    // No fingerprint in the payload, as in cookies from before this change.
    const old = signSession(id);
    expect(JSON.parse(Buffer.from(old.split('.')[0], 'base64url').toString())).not.toHaveProperty('tk');
    expect((await app.request('/auth/me', { headers: { cookie: `${SESSION_COOKIE}=${old}` } })).status).toBe(401);
    expect((await app.request('/api/v1/account/recovery-token', { headers: { cookie: `${SESSION_COOKIE}=${old}` } })).status).toBe(401);
  });

  it('ends other sessions when the app issues a new recovery token', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const other = await attackerSession(app, headers);
    const res = await app.request('/api/v1/account/recovery-token', { method: 'POST', headers });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull(); // a key caller has no browser session to renew
    expect((await app.request('/auth/me', { headers: { cookie: other.cookie } })).status).toBe(401);
    expect((await app.request('/auth/login', { method: 'POST', headers: json, body: JSON.stringify({ token: other.token }) })).status).toBe(401);
  });

  it('returns the new token after recovery', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const { token } = await (await app.request('/api/v1/account/recovery-token', { headers })).json();
    const res = await (await app.request('/auth/recover', { method: 'POST', headers: json, body: JSON.stringify({ token, key: md5('pw3') }) })).json();
    expect(res).toMatchObject({ token: expect.stringMatching(/^xp1_/) });
    expect((await app.request('/auth/login', { method: 'POST', headers: json, body: JSON.stringify({ token: res.token }) })).status).toBe(200);
  });

  it('treats an ended session as signed out on web pages', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const s = await attackerSession(app, headers);
    expect((await app.request('/kindle', { headers: { cookie: s.cookie } })).status).toBe(200);
    await app.request('/api/v1/account/password', { method: 'POST', headers: { ...headers, ...json }, body: JSON.stringify({ key: md5('n') }) });
    const res = await app.request('/kindle', { headers: { cookie: s.cookie } });
    expect(res.status).toBe(302);
  });

  it('refuses a password change whose session ended while its body was arriving', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    for (const path of ['/api/v1/account/password', '/account/kosync/password']) {
      // A fresh session per route: the previous pass ended the last one.
      const slow = await attackerSession(app, headers);
      let send!: () => void;
      const body = new ReadableStream({
        start(ctl) {
          send = () => {
            ctl.enqueue(new TextEncoder().encode(JSON.stringify(path.startsWith('/api') ? { key: md5('late') } : { password: 'late' })));
            ctl.close();
          };
        },
      });
      const pending = app.request(path, { method: 'POST', headers: { cookie: slow.cookie, ...json }, body, duplex: 'half' } as RequestInit);
      await new Promise((r) => setTimeout(r, 10));
      // Meanwhile the owner replaces the token from a device.
      await app.request('/api/v1/account/recovery-token', { method: 'POST', headers });
      send();
      const res = await pending;
      expect(res.status).toBe(401);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    expect((await app.request('/users/auth', { headers })).status).toBe(200); // password unchanged
  });

  it('refuses a header-key password change when the password changed while its body was arriving', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    let send!: () => void;
    const body = new ReadableStream({
      start(ctl) {
        send = () => {
          ctl.enqueue(new TextEncoder().encode(JSON.stringify({ key: md5('attacker') })));
          ctl.close();
        };
      },
    });
    // Someone with the old password starts a change and holds back the body.
    const pending = app.request('/api/v1/account/password', { method: 'POST', headers: { ...headers, ...json }, body, duplex: 'half' } as RequestInit);
    await new Promise((r) => setTimeout(r, 10));
    // Meanwhile the owner changes the password.
    const owner = await app.request('/api/v1/account/password', { method: 'POST', headers: { ...headers, ...json }, body: JSON.stringify({ key: md5('owner') }) });
    expect(owner.status).toBe(200);
    send();
    expect((await pending).status).toBe(401);
    const ownerHeaders = { ...headers, 'x-auth-key': md5('owner') };
    expect((await app.request('/users/auth', { headers: ownerHeaders })).status).toBe(200); // the owner's password stays
  });
});
