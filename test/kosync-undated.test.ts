import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import type { HttpTransport } from '../src/connectors/types.js';
import { drainQueue } from '../src/connectors/runner.js';
import { fanOutProgress } from '../src/connectors/fanout.js';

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
  const push = (pct: number) => app.request('/syncs/progress', {
    method: 'PUT', headers, body: JSON.stringify({ document: DOC, progress: `/body/p[${pct * 10}]`, percentage: pct, device_id: 'd1' }),
  });
  return { app, db, headers, link, push, calls: h.calls, t: h.t };
}

describe('KOSync server that sends no time', () => {
  /** Keeps one position per book without a time, like Komga; `fail` refuses pushes. */
  const undatedServer = async () => {
    const k = { at: null as Record<string, unknown> | null, fail: false, onGet: () => {} };
    const s = await setup({ 'ko.test': (u, m) => {
      if (m === 'PUT') return { status: k.fail ? 500 : 200 };
      if (!u.includes('/syncs/progress/')) return { status: 200 };
      k.onGet();
      return { status: 200, body: k.at ?? { status: 200, message: 'No progress found for this book' } };
    } });
    const read = (pct: number, device_id = 'web') => { k.at = { document: DOC, progress: `/body/DocFragment[${pct * 10}].0`, percentage: pct, device: 'x', device_id }; };
    const reader = async () => (await (await s.app.request(`/syncs/progress/${DOC}`, { headers: s.headers })).json() as { percentage: number }).percentage;
    const drain = () => drainQueue(s.db, s.t, 10);
    const puts = () => s.calls.filter((c) => c.method === 'PUT').length;
    /** A minute passes. */
    const later = () => s.db.prepare('UPDATE progress SET updated_at = updated_at - 60').run();
    return { ...s, k, read, reader, drain, puts, later };
  };

  it('takes a position further ahead, without sending it back', async () => {
    const s = await undatedServer();
    await s.link('kosync', 'ko.test'); await s.push(0.5); await s.drain(); s.later();
    s.read(0.7);
    expect(await s.reader()).toBe(0.7);
    const n = s.puts();
    expect(await s.reader()).toBe(0.7);
    await s.drain();
    expect(s.puts()).toBe(n);
  });

  it('a position further back does not move the reader (opened at the chapter start, say)', async () => {
    const s = await undatedServer();
    await s.link('kosync', 'ko.test'); await s.push(0.5); await s.drain(); s.later();
    s.read(0.4);
    expect(await s.reader()).toBe(0.5);
  });

  it('moving the book back here wins over the server, before and after it is sent', async () => {
    const s = await undatedServer();
    await s.link('kosync', 'ko.test'); await s.push(0.5); await s.drain(); s.later();
    s.read(0.7);
    expect(await s.reader()).toBe(0.7);
    s.later();
    const r = await s.app.request('/api/v1/progress', {
      method: 'PUT', headers: s.headers, body: JSON.stringify({ document: DOC, progress: '/body/p[2]', percentage: 0.2, device: 'app', device_id: 'app' }),
    });
    expect(r.status).toBe(200);
    s.later();
    expect(await s.reader()).toBe(0.2);
    await s.drain();
    expect(s.calls.filter((c) => c.method === 'PUT').map((c) => JSON.parse(c.body!).percentage).at(-1)).toBe(0.2);
    s.read(0.2, 'crosspoint-sync-mirror');
    expect(await s.reader()).toBe(0.2);
  });

  it('ignores our own push', async () => {
    const s = await undatedServer();
    await s.link('kosync', 'ko.test'); await s.push(0.5); await s.drain(); s.later();
    s.read(0.6, 'crosspoint-sync-mirror');
    expect(await s.reader()).toBe(0.5);
  });

  it('a book marked finished is sent, even when the server changed before or during the pull', async () => {
    for (const during of [false, true]) {
      const s = await undatedServer();
      await s.link('kosync', 'ko.test'); await s.push(0.3); await s.drain(); s.later();
      s.read(0.4);
      expect(await s.reader()).toBe(0.4);
      // Imported a minute ago, finished half a minute ago, pulled again now.
      s.later();
      const finish = () => fanOutProgress(s.db, 1, DOC, 1, Math.floor(Date.now() / 1000) - 30);
      if (during) s.k.onGet = finish; else finish();
      s.read(0.5);
      await s.reader();
      s.k.onGet = () => {};
      await s.drain();
      const sent = s.calls.filter((c) => c.method === 'PUT').map((c) => JSON.parse(c.body!).percentage);
      expect(sent.at(-1)).toBe(1);
    }
  });

  it('on first contact the server only wins when it is further ahead', async () => {
    for (const [there, want] of [[0.3, 0.5], [0.7, 0.7]]) {
      const s = await undatedServer();
      await s.push(0.5); s.read(there);
      await s.link('kosync', 'ko.test');
      expect(await s.reader()).toBe(want);
      expect(await s.reader()).toBe(want);
    }
  });

  it('a book only read there so far gets a real time', async () => {
    const s = await undatedServer();
    await s.link('kosync', 'ko.test'); s.read(0.4);
    expect(await s.reader()).toBe(0.4);
    const row = s.db.prepare('SELECT updated_at FROM progress WHERE document = ?').get(DOC) as { updated_at: number };
    expect(row.updated_at).toBeGreaterThan(1_700_000_000);
  });
});
