import { beforeEach, describe, expect, it, vi } from 'vitest';

// background.js registers its listener on import, so drive it through a chrome mock.
type Handler = (msg: unknown, sender: unknown, send: (r: any) => void) => boolean;
let handler: Handler;
let data: Record<string, any>;

function send(msg: unknown): Promise<any> {
  return new Promise((resolve) => handler(msg, {}, resolve));
}

const pending = (over = {}) => ({
  tld: 'com', serial: 'S', publicCode: 'ABC', privateCode: 'P1', expiresAt: Date.now() + 60_000, ...over,
});

const registered = {
  response: { success: { tokens: { mac_dms: { adp_token: 'tok', device_private_key: 'key' } }, extensions: { device_info: { device_name: 'N' } } } },
};

beforeEach(async () => {
  vi.resetModules();
  data = {};
  (globalThis as any).chrome = {
    storage: { local: { get: async (k: string[]) => Object.fromEntries(k.map((x) => [x, data[x]])), set: async (o: object) => { Object.assign(data, o); } } },
    runtime: { onMessage: { addListener: (h: Handler) => { handler = h; } } },
  };
  await import('../extension/background.js');
});

describe('device-code sign-in, confirmed by the user', () => {
  it('stores the pair so the code is still there after the popup closes', async () => {
    (globalThis as any).fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ public_code: 'ABC', private_code: 'P1', expires_in: 600 }) }));
    expect(await send({ type: 'codepair-begin', marketplace: 'com' })).toEqual({ ok: true });
    expect(data.pendingCode).toMatchObject({ tld: 'com', publicCode: 'ABC', privateCode: 'P1' });
    const st = await send({ type: 'status' });
    expect(st.codePending).toEqual({ publicCode: 'ABC', confirmUrl: 'https://www.amazon.com/code' });
  });

  it('keeps the pending code while Amazon has not received the code yet', async () => {
    data.pendingCode = pending();
    (globalThis as any).fetch = vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) }));
    expect(await send({ type: 'codepair-register' })).toEqual({ ok: true, state: 'pending' });
    expect(data.pendingCode).not.toBeNull();
  });

  it('keeps the pending code on a retryable answer', async () => {
    data.pendingCode = pending();
    (globalThis as any).fetch = vi.fn(async () => ({ ok: false, status: 503, json: async () => null }));
    expect(await send({ type: 'codepair-register' })).toEqual({ ok: true, state: 'retry' });
    expect(data.pendingCode).not.toBeNull();
  });

  it('ends the attempt on a terminal Amazon error', async () => {
    data.pendingCode = pending();
    (globalThis as any).fetch = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ message: 'rejected' }) }));
    const r = await send({ type: 'codepair-register' });
    expect(r.ok).toBe(false);
    expect(data.pendingCode).toBeNull();
  });

  it('refuses and clears an expired pair without calling Amazon', async () => {
    data.pendingCode = pending({ expiresAt: Date.now() - 1 });
    (globalThis as any).fetch = vi.fn();
    const r = await send({ type: 'codepair-register' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('expired');
    expect((globalThis as any).fetch).not.toHaveBeenCalled();
    expect(data.pendingCode).toBeNull();
  });

  it('stores the device credential without a software revision, then uploads it', async () => {
    data.pendingCode = pending();
    data.server = 'https://sync.test'; data.username = 'u'; data.authKey = 'k';
    const fetchMock = vi.fn(async (url: string) =>
      url.includes('/auth/register')
        ? { ok: true, status: 200, json: async () => registered, text: async () => '' }
        : { ok: true, status: 200, json: async () => ({}), text: async () => '' });
    (globalThis as any).fetch = fetchMock;
    expect(await send({ type: 'codepair-register' })).toEqual({ ok: true, state: 'registered' });
    expect(data.credential).toEqual({ adp_token: 'tok', private_key: 'key', device_serial: 'S', device_name: 'N' });
    expect(data.pendingCode).toBeNull();
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/api/v1/connectors/kindle'))).toBe(true);
  });

  it('cancel drops the pair', async () => {
    data.pendingCode = pending();
    expect(await send({ type: 'codepair-cancel' })).toEqual({ ok: true });
    expect(data.pendingCode).toBeNull();
  });

  it('keeps the newer pair when an older begin finishes last', async () => {
    const answers = [
      { public_code: 'AAA', private_code: 'PA', expires_in: 600 },
      { public_code: 'BBB', private_code: 'PB', expires_in: 600 },
    ];
    let releaseA!: () => void;
    const heldA = new Promise<void>((r) => { releaseA = r; });
    let n = 0;
    (globalThis as any).fetch = vi.fn(async () => {
      const mine = n++;
      if (mine === 0) await heldA; // begin A is slow
      return { ok: true, status: 200, json: async () => answers[mine] };
    });
    const a = send({ type: 'codepair-begin', marketplace: 'com' });
    const b = await send({ type: 'codepair-begin', marketplace: 'com' });
    expect(b).toEqual({ ok: true });
    releaseA();
    expect(await a).toEqual({ ok: true, state: 'superseded' });
    expect(data.pendingCode).toMatchObject({ publicCode: 'BBB', privateCode: 'PB' });
  });

  it('drops a registration that finishes after cancel and leaves a newer pair alone', async () => {
    data.pendingCode = pending();
    data.server = 'https://sync.test'; data.username = 'u'; data.authKey = 'k';
    const fetchMock = vi.fn(async () => {
      data.pendingCode = pending({ privateCode: 'P2', publicCode: 'NEW' }); // cancelled, then a new pair began
      return { ok: true, status: 200, json: async () => registered, text: async () => '' };
    });
    (globalThis as any).fetch = fetchMock;
    expect(await send({ type: 'codepair-register' })).toEqual({ ok: true, state: 'cancelled' });
    expect(data.credential).toBeUndefined();
    expect(data.pendingCode).toMatchObject({ privateCode: 'P2' });
    expect(fetchMock).toHaveBeenCalledTimes(1); // no upload of the discarded result
  });

  it('does not clear a newer pair when the old one is refused late', async () => {
    data.pendingCode = pending();
    (globalThis as any).fetch = vi.fn(async () => {
      data.pendingCode = pending({ privateCode: 'P2' });
      return { ok: false, status: 400, json: async () => ({ message: 'rejected' }) };
    });
    const r = await send({ type: 'codepair-register' });
    expect(r.ok).toBe(false);
    expect(data.pendingCode).toMatchObject({ privateCode: 'P2' });
  });

  it('shares one in-flight confirmation between two popups', async () => {
    data.pendingCode = pending();
    data.server = 'https://sync.test'; data.username = 'u'; data.authKey = 'k';
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let registerCalls = 0;
    (globalThis as any).fetch = vi.fn(async (url: string) => {
      if (String(url).includes('/auth/register')) { registerCalls++; await held; return { ok: true, status: 200, json: async () => registered }; }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    });
    const first = send({ type: 'codepair-register' });
    const second = send({ type: 'codepair-register' });
    await new Promise((r) => setTimeout(r, 10));
    release();
    expect(await first).toEqual({ ok: true, state: 'registered' });
    expect(await second).toEqual({ ok: true, state: 'registered' });
    expect(registerCalls).toBe(1);
    expect(data.credential).toMatchObject({ adp_token: 'tok' });
    // after it finished, a new confirmation of a new pair is not blocked by the old entry
    data.pendingCode = pending({ privateCode: 'P9' });
    expect(await send({ type: 'codepair-register' })).toEqual({ ok: true, state: 'registered' });
    expect(registerCalls).toBe(2);
  });

  it('sends the same pair it shares under, even if another popup replaces it in between', async () => {
    data.pendingCode = pending({ privateCode: 'PA' });
    const realGet = (globalThis as any).chrome.storage.local.get;
    let reads = 0;
    (globalThis as any).chrome.storage.local.get = async (k: string[]) => {
      const out = await realGet(k);
      if (++reads === 1) data.pendingCode = pending({ privateCode: 'PB' }); // replaced right after the first read
      return out;
    };
    const sent: string[] = [];
    (globalThis as any).fetch = vi.fn(async (_u: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body).auth_data.code_pair.private_code);
      return { ok: false, status: 401, json: async () => ({}) };
    });
    await send({ type: 'codepair-register' });
    expect(sent).toEqual(['PA']); // the pair that was read, not the one that replaced it
  });

  it('does not clear a newer pair when the expiry cleanup runs late', async () => {
    data.pendingCode = pending({ privateCode: 'PA', expiresAt: Date.now() - 1 });
    const realGet = (globalThis as any).chrome.storage.local.get;
    let reads = 0;
    (globalThis as any).chrome.storage.local.get = async (k: string[]) => {
      const out = await realGet(k);
      if (++reads === 1) data.pendingCode = pending({ privateCode: 'PB' }); // a new pair is stored after the expired one was read
      return out;
    };
    (globalThis as any).fetch = vi.fn();
    const r = await send({ type: 'codepair-register' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('expired');
    expect(data.pendingCode).toMatchObject({ privateCode: 'PB' });
  });

  it('does not let a popup that shows an older pair confirm the current one', async () => {
    data.pendingCode = pending({ privateCode: 'P2', publicCode: 'NEW' }); // another window began a new pair
    (globalThis as any).fetch = vi.fn();
    expect(await send({ type: 'codepair-register', publicCode: 'ABC' })).toEqual({ ok: true, state: 'cancelled' });
    expect((globalThis as any).fetch).not.toHaveBeenCalled();
    expect(data.pendingCode).toMatchObject({ privateCode: 'P2' });
  });

  it('does not let a popup that shows an older pair cancel the current one', async () => {
    data.pendingCode = pending({ privateCode: 'P2', publicCode: 'NEW' });
    expect(await send({ type: 'codepair-cancel', publicCode: 'ABC' })).toEqual({ ok: true });
    expect(data.pendingCode).toMatchObject({ privateCode: 'P2' });
  });

  it('cancel stops a begin that is still waiting for Amazon from publishing its pair', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    (globalThis as any).fetch = vi.fn(async () => {
      await held;
      return { ok: true, status: 200, json: async () => ({ public_code: 'ABC', private_code: 'P1', expires_in: 600 }) };
    });
    const begin = send({ type: 'codepair-begin', marketplace: 'com' });
    expect(await send({ type: 'codepair-cancel' })).toEqual({ ok: true });
    release();
    expect(await begin).toEqual({ ok: true, state: 'superseded' });
    expect(data.pendingCode).toBeNull();
  });
});
