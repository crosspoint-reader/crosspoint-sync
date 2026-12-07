import { beforeEach, describe, expect, it, vi } from 'vitest';

// background.js registers its listeners on import, so drive it through a chrome mock.
type Handler = (msg: unknown, sender: unknown, send: (r: any) => void) => boolean;
let handler: Handler;
let alarmHandler: (a: { name: string }) => void;
let data: Record<string, any>;
let alarms: { created: string[]; cleared: string[] };

function send(msg: unknown): Promise<any> {
  return new Promise((resolve) => handler(msg, {}, resolve));
}

const pending = (over = {}) => ({
  tld: 'com', serial: 'S', profile: 'audible-ios', publicCode: 'ABC', privateCode: 'P1',
  interval: 5, expiresAt: Date.now() + 60_000, ...over,
});

const registered = {
  response: { success: { tokens: { mac_dms: { adp_token: 'tok', device_private_key: 'key' } }, extensions: { device_info: { device_name: 'N' } } } },
};

beforeEach(async () => {
  vi.resetModules();
  data = {};
  alarms = { created: [], cleared: [] };
  (globalThis as any).chrome = {
    storage: { local: { get: async (k: string[]) => Object.fromEntries(k.map((x) => [x, data[x]])), set: async (o: object) => { Object.assign(data, o); } } },
    runtime: { onMessage: { addListener: (h: Handler) => { handler = h; } } },
    alarms: {
      create: async (n: string) => { alarms.created.push(n); },
      clear: async (n: string) => { alarms.cleared.push(n); },
      onAlarm: { addListener: (h: any) => { alarmHandler = h; } },
    },
  };
  await import('../extension/background.js');
});

describe('device-code polling', () => {
  it('registers an alarm so polling survives the popup closing', async () => {
    (globalThis as any).fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ public_code: 'ABC', private_code: 'P1', polling_interval_in_seconds: 5, expires_in: 600 }) }));
    await send({ type: 'codepair-begin', marketplace: 'com', profile: 'audible-ios' });
    expect(alarms.created).toContain('codepair-poll');
    expect(alarmHandler).toBeTypeOf('function');
  });

  it('clears the pending code on a terminal Amazon error instead of retrying', async () => {
    data.pendingCode = pending();
    (globalThis as any).fetch = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ message: 'bad profile' }) }));
    const r = await send({ type: 'codepair-poll' });
    expect(r.ok).toBe(false);
    expect(data.pendingCode).toBeNull();
    expect(alarms.cleared).toContain('codepair-poll');
  });

  it('keeps the pending code on a retryable answer', async () => {
    data.pendingCode = pending();
    (globalThis as any).fetch = vi.fn(async () => ({ ok: false, status: 503, json: async () => null }));
    const r = await send({ type: 'codepair-poll' });
    expect(r).toEqual({ ok: true, state: 'retry' });
    expect(data.pendingCode).not.toBeNull();
  });

  it('does not store a credential when the pair was cancelled while the request was in flight', async () => {
    data.pendingCode = pending();
    (globalThis as any).fetch = vi.fn(async () => {
      data.pendingCode = null; // user pressed Cancel meanwhile
      return { ok: true, status: 200, json: async () => registered };
    });
    const r = await send({ type: 'codepair-poll' });
    expect(r).toEqual({ ok: true, state: 'cancelled' });
    expect(data.credential).toBeUndefined();
  });

  it('does not clobber a newer pair that began while the request was in flight', async () => {
    data.pendingCode = pending();
    (globalThis as any).fetch = vi.fn(async () => {
      data.pendingCode = pending({ privateCode: 'P2' });
      return { ok: true, status: 200, json: async () => registered };
    });
    const r = await send({ type: 'codepair-poll' });
    expect(r.state).toBe('cancelled');
    expect(data.pendingCode.privateCode).toBe('P2');
    expect(data.credential).toBeUndefined();
  });

  it('keeps the alarm of a newer pair when an older pair hits a terminal error', async () => {
    data.pendingCode = pending();
    (globalThis as any).fetch = vi.fn(async () => {
      data.pendingCode = pending({ privateCode: 'P2' }); // new pair began meanwhile
      return { ok: false, status: 400, json: async () => ({ message: 'rejected' }) };
    });
    const r = await send({ type: 'codepair-poll' });
    expect(r.ok).toBe(false);
    expect(data.pendingCode.privateCode).toBe('P2');
    expect(alarms.cleared).not.toContain('codepair-poll');
  });

  const pairJson = { public_code: 'XYZ', private_code: 'P2', polling_interval_in_seconds: 5, expires_in: 600 };
  const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

  it('clears the previous attempt\'s error when a new pair begins', async () => {
    data.lastError = 'the sign-in code expired \u2014 start again';
    (globalThis as any).fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => pairJson }));
    await send({ type: 'codepair-begin', marketplace: 'com', profile: 'audible-ios' });
    expect(data.lastError).toBeNull();
    expect(data.pendingCode.privateCode).toBe('P2');
  });

  it('treats a poll for an attempt that already ended as a quiet no-op, not an expiry error', async () => {
    data.pendingCode = null;
    (globalThis as any).fetch = vi.fn();
    const r = await send({ type: 'codepair-poll' });
    expect(r).toEqual({ ok: true, state: 'cancelled' });
    expect((globalThis as any).fetch).not.toHaveBeenCalled();
  });

  it('still reports expiry for a pending code that really expired', async () => {
    data.pendingCode = pending({ expiresAt: Date.now() - 1000 });
    const r = await send({ type: 'codepair-poll' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/expired/);
    expect(data.pendingCode).toBeNull();
  });

  it('keeps a late failure of a replaced pair out of lastError', async () => {
    data.pendingCode = pending();
    (globalThis as any).fetch = vi.fn(async () => {
      data.pendingCode = pending({ privateCode: 'P2' }); // a newer attempt began meanwhile
      return { ok: false, status: 400, json: async () => ({ message: 'rejected' }) };
    });
    alarmHandler({ name: 'codepair-poll' });
    await tick();
    expect(data.lastError).toBeUndefined();
    expect(data.pendingCode.privateCode).toBe('P2');
  });

  it('records a terminal failure of the current pair from the alarm', async () => {
    data.pendingCode = pending();
    (globalThis as any).fetch = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ message: 'rejected' }) }));
    alarmHandler({ name: 'codepair-poll' });
    await tick();
    expect(data.lastError).toMatch(/rejected/);
    expect(data.pendingCode).toBeNull();
  });

  it('serializes the commit with a new pair: a pair begun during the commit survives', async () => {
    data.pendingCode = pending();
    const realSet = (globalThis as any).chrome.storage.local.set;
    (globalThis as any).fetch = vi.fn(async (url: string) =>
      String(url).includes('auth/register')
        ? { ok: true, status: 200, json: async () => registered }
        : { ok: true, status: 200, json: async () => pairJson });
    (globalThis as any).chrome.storage.local.set = async (o: any) => {
      if (o.credential) await tick(30); // slow write of the commit
      return realSet(o);
    };
    const polled = send({ type: 'codepair-poll' });
    await tick(10);
    await send({ type: 'codepair-begin', marketplace: 'com', profile: 'audible-ios' });
    await polled;
    expect(data.pendingCode?.privateCode).toBe('P2');
  });

  it('lets only the latest begin install its pair: a slow older response is discarded', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    let n = 0;
    (globalThis as any).fetch = vi.fn(async () => {
      const mine = ++n;
      if (mine === 1) await firstGate; // the first begin is slow
      return { ok: true, status: 200, json: async () => ({ ...pairJson, private_code: `P${mine}`, public_code: `C${mine}` }) };
    });
    const first = send({ type: 'codepair-begin', marketplace: 'com', profile: 'audible-ios' });
    await tick(5);
    const second = await send({ type: 'codepair-begin', marketplace: 'com', profile: 'audible-ios' });
    expect(second.publicCode).toBe('C2');
    releaseFirst();
    const late = await first;
    expect(late).toEqual({ ok: true, state: 'superseded' });
    expect(data.pendingCode.privateCode).toBe('P2');
    expect(alarms.created.filter((a) => a === 'codepair-poll')).toHaveLength(1);
  });
});
