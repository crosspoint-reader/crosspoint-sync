import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import type { HttpTransport } from '../src/connectors/types.js';
import { drainQueue } from '../src/connectors/runner.js';

beforeEach(() => { process.env.TOKEN_ENC_KEY = 'a'.repeat(64); resetEncryptionKeyCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); });

type Reply = { status: number; body?: unknown };
function hosts(rules: Record<string, (url: string, method: string) => Reply>) {
  const calls: { host: string; url: string; method: string; body?: string }[] = [];
  const t: HttpTransport = async (url, init) => {
    const host = new URL(url).host;
    calls.push({ host, url, method: init.method, body: init.body });
    const r = rules[host]?.(url, init.method) ?? { status: 200, body: {} };
    return { status: r.status, text: async () => JSON.stringify(r.body ?? {}), json: async () => r.body ?? {} };
  };
  return { t, calls };
}

async function setup(rules: Record<string, (url: string, method: string) => Reply>) {
  const h = hosts(rules);
  const { app, db } = makeTestApp({}, { connectorTransport: h.t });
  const { headers } = await registerUser(app);
  const link = (id: string, server: string, username = 'u') => app.request(`/api/v1/connectors/${id}`, {
    method: 'PUT', headers, body: JSON.stringify({ credential: { server, username, password: 'p' } }),
  });
  const list = async () => ((await (await app.request('/api/v1/connectors', { headers })).json()) as
    { connectors: { id: string; status: string | null; queue?: { pending: number }; queue_errors?: unknown[] }[] })
    .connectors.filter((c) => c.id.startsWith('kosync'));
  const push = (pct: number) => app.request('/syncs/progress', {
    method: 'PUT', headers, body: JSON.stringify({ document: DOC, progress: `/body/p[${pct * 10}]`, percentage: pct, device_id: 'd1' }),
  });
  return { app, db, headers, link, list, push, calls: h.calls, t: h.t };
}

describe('several KOSync servers: edge cases', () => {
  it('a failing server does not hold up the other', async () => {
    const s = await setup({ 'two.test': (u, m) => (m === 'PUT' ? { status: 500 } : { status: 200 }) });
    await s.link('kosync', 'one.test'); await s.link('kosync-2', 'two.test');
    await s.push(0.5);
    await drainQueue(s.db, s.t, 10);
    const q = s.db.prepare('SELECT connector_id, status FROM connector_queue ORDER BY connector_id').all();
    expect(q).toEqual([{ connector_id: 'kosync', status: 'done' }, { connector_id: 'kosync-2', status: 'pending' }]);
  });

  it('a rejected password marks only that server', async () => {
    const s = await setup({ 'two.test': (u, m) => (m === 'PUT' ? { status: 401 } : { status: 200 }) });
    await s.link('kosync', 'one.test'); await s.link('kosync-2', 'two.test');
    await s.push(0.5);
    await drainQueue(s.db, s.t, 10);
    const st = Object.fromEntries((await s.list()).map((c) => [c.id, c.status]));
    expect(st).toMatchObject({ kosync: 'ok', 'kosync-2': 'needs_reauth' });
  });

  it('unlinking one server keeps the other server\'s queue', async () => {
    const s = await setup({});
    await s.link('kosync', 'one.test'); await s.link('kosync-2', 'two.test');
    await s.push(0.5);
    await s.app.request('/api/v1/connectors/kosync-2', { method: 'DELETE', headers: s.headers });
    const q = s.db.prepare('SELECT connector_id FROM connector_queue').all();
    expect(q).toEqual([{ connector_id: 'kosync' }]);
  });

  it('Sync now on one server queues only that server', async () => {
    const s = await setup({});
    await s.push(0.5);
    await s.link('kosync', 'one.test'); await s.link('kosync-2', 'two.test');
    s.db.prepare('DELETE FROM connector_queue').run();
    const r = await s.app.request('/api/v1/connectors/kosync-2/sync', { method: 'POST', headers: s.headers });
    expect(r.status).toBe(200);
    expect(s.db.prepare('SELECT DISTINCT connector_id FROM connector_queue').all()).toEqual([{ connector_id: 'kosync-2' }]);
  });

  it('the newest place across servers wins and goes to the other one', async () => {
    const now = Math.floor(Date.now() / 1000);
    const at = (pct: number, ts: number) => (u: string, m: string) => (m === 'GET' && u.includes('/syncs/progress/')
      ? { status: 200, body: { progress: `/body/p[${pct * 10}]`, percentage: pct, timestamp: ts, device_id: 'phone' } } : { status: 200 });
    const s = await setup({ 'one.test': at(0.5, now + 10), 'two.test': at(0.3, now + 20) });
    await s.push(0.2);
    await s.link('kosync', 'one.test'); await s.link('kosync-2', 'two.test');
    await drainQueue(s.db, s.t, 10);
    const got = await (await s.app.request(`/syncs/progress/${DOC}`, { headers: s.headers })).json() as { percentage: number; device_id: string };
    expect(got).toMatchObject({ percentage: 0.3, device_id: 'kosync-2' });
    s.calls.length = 0;
    await drainQueue(s.db, s.t, 10);
    const sent = s.calls.filter((c) => c.method === 'PUT').map((c) => [c.host, JSON.parse(c.body!).percentage]);
    expect(sent).toEqual([['one.test', 0.3]]); // server 2 is not moved back to the older 50%
  });

  it('after first contact the newest place wins, even when it is further back', async () => {
    const now = Math.floor(Date.now() / 1000);
    const place: Record<string, { pct: number; ts: number } | null> = { 'one.test': null, 'two.test': null };
    const rule = (host: string) => (u: string, m: string) => (m === 'GET' && u.includes('/syncs/progress/') && place[host]
      ? { status: 200, body: { progress: `/body/p[${place[host]!.pct * 10}]`, percentage: place[host]!.pct, timestamp: place[host]!.ts, device_id: 'phone' } }
      : { status: 200 });
    const s = await setup({ 'one.test': rule('one.test'), 'two.test': rule('two.test') });
    await s.push(0.2);
    await s.link('kosync', 'one.test'); await s.link('kosync-2', 'two.test');
    await s.app.request(`/syncs/progress/${DOC}`, { headers: s.headers });
    await drainQueue(s.db, s.t, 10);
    place['one.test'] = { pct: 0.3, ts: now + 40 };
    place['two.test'] = { pct: 0.5, ts: now + 30 };
    const got = await (await s.app.request(`/syncs/progress/${DOC}`, { headers: s.headers })).json() as { percentage: number };
    expect(got.percentage).toBe(0.3);
    s.calls.length = 0;
    await drainQueue(s.db, s.t, 10);
    expect(s.calls.filter((c) => c.method === 'PUT').map((c) => [c.host, JSON.parse(c.body!).percentage])).toEqual([['two.test', 0.3]]);
  });

  it('the same place on both servers does not bounce between them', async () => {
    const now = Math.floor(Date.now() / 1000);
    const same = (u: string, m: string) => (m === 'GET' && u.includes('/syncs/progress/')
      ? { status: 200, body: { progress: '/body/p[6]', percentage: 0.6, timestamp: now + 10, device_id: 'phone' } } : { status: 200 });
    const s = await setup({ 'one.test': same, 'two.test': same });
    await s.push(0.2);
    await s.link('kosync', 'one.test'); await s.link('kosync-2', 'two.test');
    await drainQueue(s.db, s.t, 10);
    for (let i = 0; i < 3; i++) {
      await s.app.request(`/syncs/progress/${DOC}`, { headers: s.headers });
      await drainQueue(s.db, s.t, 10);
    }
    s.calls.length = 0;
    await s.app.request(`/syncs/progress/${DOC}`, { headers: s.headers });
    await drainQueue(s.db, s.t, 10);
    expect(s.calls.filter((c) => c.method === 'PUT')).toEqual([]);
  });

  it('Komga: the API key is not shown, and a refused key (403) asks to link again', async () => {
    let status = 200;
    const s = await setup({ 'komga.test': () => ({ status }) });
    const linked = await s.link('kosync', 'https://komga.test/koreader', 'secret-api-key');
    expect(await linked.json()).toMatchObject({ linked: true, account: 'komga.test/koreader' });
    status = 403;
    await s.push(0.5);
    await drainQueue(s.db, s.t, 10);
    expect((await s.list())[0].status).toBe('needs_reauth');
    expect((await (await s.link('kosync', 'komga.test/koreader', 'wrong')).json()).message).toBe('invalid sync credentials');
  });

  it('KOReader server: a refused book (403) keeps the server linked', async () => {
    const s = await setup({ 'ko.test': (url) => ({ status: url.endsWith('/users/auth') ? 200 : 403 }) });
    await s.link('kosync', 'https://ko.test', 'me');
    await s.push(0.5);
    await drainQueue(s.db, s.t, 10);
    expect((await s.list())[0].status).toBe('ok');
  });

  it('a server without the book is not an error (Komga answers 404)', async () => {
    const s = await setup({ 'komga.test': (u, m) => (m === 'PUT' || u.includes('/syncs/progress/') ? { status: 404 } : { status: 200 }) });
    await s.link('kosync', 'komga.test'); await s.link('kosync-2', 'books.test');
    await s.push(0.5);
    await drainQueue(s.db, s.t, 10);
    const komga = (await s.list()).find((c) => c.id === 'kosync')!;
    expect(komga.status).toBe('ok');
    expect(komga.queue_errors).toEqual([]);
    const page = await (await s.app.request(`/api/v1/documents/${DOC}/matches`, { headers: s.headers })).json() as
      { services: { id: string; name: string; push_note: string | null }[] };
    expect(page.services.map((x) => [x.id, x.name, x.push_note])).toEqual([
      ['kosync', 'Another KOSync server', 'This server does not have this book.'],
      ['kosync-2', 'KOSync server 2', null],
    ]);
    // The reader still gets its place; Komga's 404 on the pull is ignored.
    const got = await (await s.app.request(`/syncs/progress/${DOC}`, { headers: s.headers })).json() as { percentage: number };
    expect(got.percentage).toBe(0.5);
  });

  it('a finished book and a per-book sync reach every server', async () => {
    const s = await setup({});
    await s.link('kosync', 'one.test'); await s.link('kosync-2', 'two.test');
    await s.push(1);
    await drainQueue(s.db, s.t, 10);
    const hostsHit = s.calls.filter((c) => c.method === 'PUT').map((c) => c.host).sort();
    expect(hostsHit).toEqual(['one.test', 'two.test']);
    const r = await s.app.request(`/api/v1/connectors/kosync-2/sync/${DOC}`, { method: 'POST', headers: s.headers });
    expect(r.status).toBe(200);
  });

  it('a later slot can be linked first; the free slot is the earliest', async () => {
    const s = await setup({});
    expect((await s.link('kosync-3', 'three.test')).status).toBe(200);
    expect((await s.list()).map((c) => c.id)).toEqual(['kosync', 'kosync-3']);
    await s.link('kosync', 'one.test');
    expect((await s.list()).map((c) => c.id)).toEqual(['kosync', 'kosync-2', 'kosync-3']);
    await s.link('kosync-2', 'two.test');
    expect((await s.list()).map((c) => c.id)).toEqual(['kosync', 'kosync-2', 'kosync-3']);
  });

  it('duplicate check: case, spaces, other username, unreadable stored credential', async () => {
    const s = await setup({});
    await s.link('kosync', 'https://One.test/kosync/');
    expect((await s.link('kosync-2', 'HTTPS://one.TEST/kosync')).status).toBe(400);
    expect((await s.link('kosync-2', 'one.test/kosync', ' u ')).status).toBe(400);
    expect((await s.link('kosync-2', 'one.test/kosync', 'someone-else')).status).toBe(200);
    s.db.prepare("UPDATE connector_accounts SET cred_enc = 'broken' WHERE connector_id = 'kosync'").run();
    expect((await s.link('kosync-3', 'three.test')).status).toBe(200);
  });

  it('refuses a credential that is not an object of strings without crashing', async () => {
    const s = await setup({});
    await s.link('kosync', 'one.test');
    const r = await s.app.request('/api/v1/connectors/kosync-2', {
      method: 'PUT', headers: s.headers, body: JSON.stringify({ credential: { server: 5, username: null } }),
    });
    expect(r.status).toBe(400);
  });

  it('a refused API key shows up when asking for a position, a refused book does not', async () => {
    for (const [auth, status] of [[403, 'needs_reauth'], [200, 'ok']] as const) {
      let refuse = false;
      const s = await setup({ 'komga.test': (u) => ({ status: !refuse ? 200 : u.endsWith('/users/auth') ? auth : 403 }) });
      await s.link('kosync', 'komga.test'); await s.push(0.5); await drainQueue(s.db, s.t, 10);
      refuse = true;
      await s.app.request(`/syncs/progress/${DOC}`, { headers: s.headers });
      expect((await s.list())[0].status).toBe(status);
    }
  });

  it('tells servers apart by path, but not by default port or host case', async () => {
    const s = await setup({});
    expect((await s.link('kosync', 'https://one.test/Library')).status).toBe(200);
    expect((await s.link('kosync-2', 'https://ONE.test:443/Library/')).status).toBe(400);
    expect((await s.link('kosync-2', 'https://one.test/library')).status).toBe(200);
  });

  it('first sync with two servers: the newest place wins, whichever answers first', async () => {
    const at = (pct: number, ago: number) => (_u: string, m: string): Reply => (m !== 'GET' ? { status: 200 } : { status: 200, body: {
      document: DOC, progress: `/body/p[${pct * 10}]`, percentage: pct, device_id: 'x', timestamp: Math.floor(Date.now() / 1000) - ago } });
    for (const [first, second] of [['new.test', 'old.test'], ['old.test', 'new.test']]) {
      const s = await setup({ 'new.test': at(0.3, 100), 'old.test': at(0.5, 200) });
      await s.push(0.2);
      s.db.prepare('UPDATE progress SET updated_at = updated_at - 300').run();
      await s.link('kosync', first); await s.link('kosync-2', second);
      s.db.prepare('DELETE FROM connector_queue').run(); s.db.prepare('DELETE FROM connector_matches').run();
      const r = await (await s.app.request(`/syncs/progress/${DOC}`, { headers: s.headers })).json() as { percentage: number };
      expect(r.percentage).toBe(0.3);
    }
  });
});
