import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import type { HttpTransport } from '../src/connectors/types.js';
import { drainQueue } from '../src/connectors/runner.js';

beforeEach(() => { process.env.TOKEN_ENC_KEY = 'a'.repeat(64); resetEncryptionKeyCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); vi.restoreAllMocks(); });

/** "Another KOSync server" that is this same server: each host is one of its accounts. */
async function setup() {
  const accounts: Record<string, Record<string, string>> = {};
  let puts = 0;
  const t: HttpTransport = async (url, init) => {
    let status = 200;
    if (init.method === 'PUT') {
      puts++;
      const headers = { ...init.headers, ...accounts[new URL(url).host] };
      status = (await app.request('/syncs/progress', { method: 'PUT', headers, body: init.body })).status;
    }
    return { status, text: async () => '{}', json: async () => ({}) };
  };
  const { app, db } = makeTestApp({}, { connectorTransport: t });
  const account = async (host: string, mirrorsTo: string) => {
    const { headers } = await registerUser(app);
    accounts[host] = headers;
    await app.request('/api/v1/connectors/kosync', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { server: mirrorsTo, username: 'u', password: 'p' } }),
    });
    return (pct: number) => app.request('/syncs/progress', {
      method: 'PUT', headers, body: JSON.stringify({ document: DOC, progress: `/body/p[${pct * 100}]`, percentage: pct, device_id: 'd1' }),
    });
  };
  /** The queue gets to it a minute later each time, so an echo carries a newer time. */
  const drain = async (times = 4) => {
    for (let i = 0, at = Date.now(); i < times; i++) {
      vi.spyOn(Date, 'now').mockReturnValue((at += 60_000));
      await drainQueue(db, t);
    }
    return { puts, pending: db.prepare(`SELECT COUNT(*) AS n FROM connector_queue WHERE status = 'pending'`).get() };
  };
  const places = () => db.prepare(`SELECT device_id, percentage FROM progress ORDER BY user_id, updated_at DESC`).all();
  return { account, drain, places };
}

it('an account that mirrors to itself sends a position once, not forever', async () => {
  const s = await setup();
  const read = await s.account('self.test', 'self.test');
  await read(0.5);
  expect(await s.drain()).toEqual({ puts: 1, pending: { n: 0 } });
  expect(s.places()).toEqual([{ device_id: 'd1', percentage: 0.5 }]);
});

it('a re-read started while the finished book still waits keeps its place', async () => {
  const s = await setup();
  const read = await s.account('self.test', 'self.test');
  await read(0.99);
  await read(0.1);
  expect(await s.drain()).toEqual({ puts: 2, pending: { n: 0 } });
  expect(s.places()).toEqual([{ device_id: 'd1', percentage: 0.1 }]);
});

it('two accounts that mirror each other pass a position on once each', async () => {
  const s = await setup();
  const read = await s.account('a.test', 'b.test');
  await s.account('b.test', 'a.test');
  await read(0.5);
  expect(await s.drain()).toEqual({ puts: 2, pending: { n: 0 } });
  expect(s.places()).toEqual([{ device_id: 'd1', percentage: 0.5 }, { device_id: 'crosspoint-sync-mirror', percentage: 0.5 }]);
});
