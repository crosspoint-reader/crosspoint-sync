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
});
