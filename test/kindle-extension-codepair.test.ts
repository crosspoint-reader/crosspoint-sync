import { beforeEach, expect, it, vi } from 'vitest';

// background.js registers its listener on import, so drive it through a chrome mock.
let handler: (msg: unknown, sender: unknown, send: (r: any) => void) => boolean;
let data: Record<string, any>;
let answer: { status: number; body?: unknown };
const calls: string[] = [];

const send = (msg: unknown) => new Promise<any>((resolve) => handler(msg, {}, resolve));
const pair = { public_code: 'ABCDE', private_code: 'P' };
const registered = { response: { success: { tokens: { mac_dms: { adp_token: 'tok', device_private_key: 'key' } } } } };

beforeEach(async () => {
  vi.resetModules();
  calls.length = 0;
  data = {
    server: 'https://sync.test', username: 'u', authKey: 'k',
    pendingCode: { tld: 'de', serial: 'S', pair, expiresAt: Date.now() + 60_000 },
  };
  vi.stubGlobal('chrome', {
    storage: { local: { get: async () => ({ ...data }), set: async (o: object) => { Object.assign(data, o); } } },
    runtime: { onMessage: { addListener: (h: typeof handler) => { handler = h; } } },
  });
  vi.stubGlobal('fetch', async (url: string) => {
    calls.push(url);
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status });
  });
  await import('../extension/background.js');
});

it('keeps the code for when the popup opens again', async () => {
  data.pendingCode = null;
  answer = { status: 200, body: pair };
  expect(await send({ type: 'code-begin', tld: 'de' })).toEqual({ ok: true });
  expect(calls).toEqual(['https://api.amazon.de/auth/create/codepair']);
  expect((await send({ type: 'status' })).code).toEqual({ tld: 'de', value: 'ABCDE' });
});

it.each([401, 400, 503])('keeps the code when Amazon answers %i', async (status) => {
  answer = { status };
  expect((await send({ type: 'code-check' })).ok).toBe(false);
  expect(data.pendingCode.serial).toBe('S');
  expect(data.credential).toBeUndefined();
});

it('links the Kindle and uploads the key once the code is confirmed', async () => {
  answer = { status: 200, body: registered };
  expect(await send({ type: 'code-check' })).toEqual({ ok: true });
  expect(data.credential).toMatchObject({ adp_token: 'tok', private_key: 'key', device_serial: 'S', device_name: 'CrossPoint Sync (Kindle) S' });
  expect(data.pendingCode).toBeNull();
  expect(calls).toEqual(['https://api.amazon.de/auth/register', 'https://sync.test/api/v1/connectors/kindle']);
});

it('does not ask Amazon about an expired code', async () => {
  data.pendingCode.expiresAt = Date.now() - 1;
  expect((await send({ type: 'code-check' })).error).toContain('expired');
  expect((await send({ type: 'status' })).code).toBeNull();
  expect(calls).toEqual([]);
});

it('stores nothing when cancelled while Amazon answers', async () => {
  answer = { status: 200, body: registered };
  const check = send({ type: 'code-check' });
  await send({ type: 'cancel' });
  expect(await check).toEqual({ ok: true });
  expect(data.credential).toBeUndefined();
});

it('asks Amazon once when the popup is reopened during a check', async () => {
  answer = { status: 200, body: registered };
  const both = await Promise.all([send({ type: 'code-check' }), send({ type: 'code-check' })]);
  expect(both).toEqual([{ ok: true }, { ok: true }]);
  expect(calls.filter((url) => url.endsWith('/auth/register'))).toHaveLength(1);
});
