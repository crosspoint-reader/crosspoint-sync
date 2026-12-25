import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HttpTransport } from '../src/connectors/types.js';
import { getConnector } from '../src/connectors/registry.js';
import { getMatch, saveMatch, upsertAccount } from '../src/connectors/store.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { upsertProgress } from '../src/routes/kosync.js';
import { pollMatched } from '../src/connectors/fanin.js';
import { enqueue } from '../src/connectors/queue.js';
import { drainQueue } from '../src/connectors/runner.js';
import { DOC, makeTestApp, registerUser } from './helpers.js';

beforeEach(() => { process.env.TOKEN_ENC_KEY = 'c'.repeat(64); resetEncryptionKeyCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); vi.restoreAllMocks(); });
const OTHER = '1234567890abcdef1234567890abcdef';

async function fixture(id: string) {
  const http = vi.fn<HttpTransport>(async () => { throw new Error('Unexpected network request'); });
  const { app, db } = makeTestApp({}, { connectorTransport: http });
  const { username, headers } = await registerUser(app);
  const { id: userId } = db.prepare('SELECT id FROM users WHERE username=?').get(username) as { id: number };
  upsertAccount(db, userId, id, { token: 'test' }, null);
  for (const document of [DOC, OTHER]) {
    upsertProgress(db, { userId, document, deviceId: 'x4', device: 'X4', percentage: 0.1,
      progress: '/old', position: null, metadata: null, updatedAt: 100 });
    if (id !== 'kosync') saveMatch(db, userId, id, document, { externalId: document, confidence: 1 }, 'manual');
  }
  const sync = () => app.request(`/api/v1/connectors/${id}/sync/${DOC}`, { method: 'POST', headers });
  return { app, db, userId, headers, sync, http };
}

it.each(['audiobookshelf', 'bookfusion', 'readwise-reader'])('%s pulls only the selected book before queueing its new position', async (id) => {
  const f = await fixture(id);
  const pull = vi.spyOn(getConnector(id)!, 'pullProgress').mockImplementation(async (_cred, match) => {
    expect(f.db.prepare('SELECT * FROM connector_queue').all()).toHaveLength(0);
    return { externalId: match.externalId, percentage: 1, finished: true, updatedAtMs: 200000, progress: '/new' };
  });
  const res = await f.sync();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ applied: 1, queued: 1 });
  expect(pull).toHaveBeenCalledTimes(1);
  expect(pull.mock.calls[0][1].externalId).toBe(DOC);
  const rows = f.db.prepare('SELECT document, payload FROM connector_queue').all();
  expect(rows).toHaveLength(1);
  expect(rows[0].document).toBe(DOC);
  expect(JSON.parse(String(rows[0].payload)).percentage).toBe(1);
});

it.each(['hardcover', 'microblog', 'kosync'])('%s queues one book without pulling', async (id) => {
  const f = await fixture(id);
  const res = await f.sync();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ applied: 0, queued: 1 });
  expect(f.http).not.toHaveBeenCalled();
  expect(f.db.prepare('SELECT document FROM connector_queue').all()).toEqual([{ document: DOC }]);
});

it('lets a missing Reader match coexist with a Books sync', async () => {
  const f = await fixture('readwise-reader');
  f.db.prepare('DELETE FROM connector_matches WHERE document=?').run(DOC);
  vi.spyOn(getConnector('readwise-reader')!, 'match').mockResolvedValue(null);
  const res = await f.sync();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ applied: 0, queued: 0, matched: false });
  expect(f.db.prepare('SELECT * FROM connector_queue').all()).toHaveLength(0);
});

it.each([false, true])('preserves an older further Reader position on a new match (retry: %s)', async (retry) => {
  const f = await fixture('readwise-reader');
  f.db.prepare('DELETE FROM connector_matches WHERE document=?').run(DOC);
  vi.spyOn(getConnector('readwise-reader')!, 'match').mockResolvedValue({ externalId: 'reader', confidence: 1 });
  const pull = vi.spyOn(getConnector('readwise-reader')!, 'pullProgress').mockImplementation(async (_cred, _match, _http, since) => {
    expect(since).toBe(0);
    expect(getMatch(f.db, f.userId, 'readwise-reader', DOC)?.first_pull_pending).toBe(1);
    return { externalId: 'reader', percentage: 0.6, updatedAtMs: 90000, progress: '/further' };
  });
  enqueue(f.db, f.userId, 'readwise-reader', { kind: 'progress', document: DOC, percentage: 0.1, progress: '/old', timestamp: 100 });
  if (retry) {
    pull.mockRejectedValueOnce(new Error('Offline'));
    expect((await f.sync()).status).toBe(502);
    expect(getMatch(f.db, f.userId, 'readwise-reader', DOC)?.first_pull_pending).toBe(1);
  }
  expect(await (await f.sync()).json()).toEqual({ applied: 1, queued: 1 });
  expect(getMatch(f.db, f.userId, 'readwise-reader', DOC)?.first_pull_pending).toBe(0);
  const row = f.db.prepare("SELECT payload FROM connector_queue WHERE document=? AND kind='progress'").get(DOC)!;
  expect(JSON.parse(String(row.payload))).toMatchObject({ percentage: 0.6, progress: '/further' });
});

it('keeps Reader first pull pending when the same book is picked during polling', async () => {
  const f = await fixture('readwise-reader');
  f.db.prepare('DELETE FROM connector_matches WHERE document=?').run(DOC);
  const match = { externalId: 'reader', confidence: 1 };
  vi.spyOn(getConnector('readwise-reader')!, 'match').mockResolvedValue(match);
  const pull = vi.spyOn(getConnector('readwise-reader')!, 'pullProgress').mockImplementation(async () => {
    saveMatch(f.db, f.userId, 'readwise-reader', DOC, match, 'manual');
    return { externalId: 'reader', percentage: 0.6, updatedAtMs: 90000, progress: '/further' };
  });
  enqueue(f.db, f.userId, 'readwise-reader', { kind: 'progress', document: DOC, percentage: 0.1, progress: '/old', timestamp: 100 });
  expect((await f.sync()).status).toBe(409);
  expect(getMatch(f.db, f.userId, 'readwise-reader', DOC)).toMatchObject({ source: 'manual', first_pull_pending: 1 });
  pull.mockResolvedValue({ externalId: 'reader', percentage: 0.6, updatedAtMs: 90000, progress: '/further' });
  expect(await (await f.sync()).json()).toEqual({ applied: 1, queued: 1 });
  expect(getMatch(f.db, f.userId, 'readwise-reader', DOC)?.first_pull_pending).toBe(0);
});

it('keeps the first pull pending if a queued Reader push races with a manual match', async () => {
  const f = await fixture('readwise-reader');
  f.db.prepare('DELETE FROM connector_matches WHERE document=?').run(DOC);
  const match = { externalId: 'reader', confidence: 1 };
  vi.spyOn(getConnector('readwise-reader')!, 'match').mockResolvedValue(match);
  const change = { externalId: 'reader', percentage: 0.6, finished: false, updatedAtMs: 90000, progress: '/further' };
  const pull = vi.spyOn(getConnector('readwise-reader')!, 'pullProgress').mockImplementationOnce(async () => {
    saveMatch(f.db, f.userId, 'readwise-reader', DOC, match, 'manual');
    return change;
  }).mockResolvedValue(change);
  const push = vi.spyOn(getConnector('readwise-reader')!, 'push').mockResolvedValue({ ok: true });
  enqueue(f.db, f.userId, 'readwise-reader', { kind: 'progress', document: DOC, percentage: 0.1, progress: '/old', timestamp: 100 });
  await drainQueue(f.db, f.http, 10);
  expect(push).not.toHaveBeenCalled();
  expect(getMatch(f.db, f.userId, 'readwise-reader', DOC)).toMatchObject({ source: 'manual', first_pull_pending: 1 });
  await drainQueue(f.db, f.http, 10);
  expect(pull).toHaveBeenCalledTimes(2);
  expect(push).not.toHaveBeenCalled();
  expect(getMatch(f.db, f.userId, 'readwise-reader', DOC)?.first_pull_pending).toBe(0);
  expect(f.db.prepare("SELECT percentage FROM progress WHERE document=? AND device_id='readwise-reader'").get(DOC)).toEqual({ percentage: 0.6 });
});

it('retries only clippings when Reader has no matching document', async () => {
  const f = await fixture('readwise-reader');
  await f.app.request('/api/v1/documents', { method: 'PUT', headers: f.headers,
    body: JSON.stringify({ items: [{ document: DOC, title: 'Book', author: 'Writer' }] }) });
  await f.app.request(`/api/v1/clippings/${DOC}`, { method: 'PUT', headers: f.headers,
    body: JSON.stringify({ items: [{ id: 'c0ffee0011223344', spine: 1, text: 'A clipping', created_at: 1752300000 }] }) });
  f.db.prepare('DELETE FROM connector_matches WHERE document=?').run(DOC);
  f.db.prepare("UPDATE connector_queue SET status='dead'").run();
  vi.spyOn(getConnector('readwise-reader')!, 'listCurrentlyReading').mockResolvedValue([]);
  vi.spyOn(getConnector('readwise-reader')!, 'match').mockResolvedValue(null);
  expect(await (await f.sync()).json()).toEqual({ applied: 0, queued: 1, matched: false });
  expect(f.db.prepare('SELECT kind, status FROM connector_queue').all()).toEqual([{ kind: 'highlight:c0ffee0011223344', status: 'pending' }]);
  saveMatch(f.db, f.userId, 'readwise-reader', DOC, null, 'manual');
  f.db.prepare("UPDATE connector_queue SET status='dead'").run();
  expect(await (await f.sync()).json()).toEqual({ applied: 0, queued: 0, matched: false });
  expect(f.db.prepare('SELECT status FROM connector_queue').all()).toEqual([{ status: 'dead' }]);
});

it('syncs a book again after "never sync this document" is undone, and keeps a match to a book', async () => {
  const f = await fixture('readwise-reader');
  const undo = (document: string) => f.app.request(`/api/v1/connectors/readwise-reader/matches/${document}`, { method: 'DELETE', headers: f.headers });
  await f.app.request('/api/v1/documents', { method: 'PUT', headers: f.headers,
    body: JSON.stringify({ items: [{ document: DOC, title: 'Book', author: 'Writer' }] }) });
  await f.app.request(`/api/v1/clippings/${DOC}`, { method: 'PUT', headers: f.headers,
    body: JSON.stringify({ items: [{ id: 'c0ffee0011223344', spine: 1, text: 'A clipping', created_at: 1752300000 }] }) });
  f.db.prepare("UPDATE connector_queue SET status='dead', last_error='no book match'").run();
  saveMatch(f.db, f.userId, 'readwise-reader', DOC, null, 'manual');
  vi.spyOn(getConnector('readwise-reader')!, 'listCurrentlyReading').mockResolvedValue([]);
  vi.spyOn(getConnector('readwise-reader')!, 'match').mockResolvedValue(null);
  expect(await (await f.sync()).json()).toEqual({ applied: 0, queued: 0, matched: false });
  expect((await undo(DOC)).status).toBe(200);
  expect(await (await f.sync()).json()).toEqual({ applied: 0, queued: 1, matched: false });
  expect(f.db.prepare('SELECT kind, status FROM connector_queue').all()).toEqual([{ kind: 'highlight:c0ffee0011223344', status: 'pending' }]);
  await undo(OTHER);
  expect(getMatch(f.db, f.userId, 'readwise-reader', OTHER)?.external_id).toBe(OTHER);
});

it('Kindle pulls without queueing a write back', async () => {
  const f = await fixture('kindle');
  vi.spyOn(getConnector('kindle')!, 'pullProgress').mockResolvedValue({
    externalId: DOC, percentage: 0.6, finished: false, updatedAtMs: 200000, furthestReadOnly: true,
  });
  expect(await (await f.sync()).json()).toEqual({ applied: 1, queued: 0 });
  expect(f.db.prepare('SELECT * FROM connector_queue').all()).toHaveLength(0);
});

it('does not queue writes on failed pulls or disabled accounts', async () => {
  const f = await fixture('audiobookshelf');
  const pull = vi.spyOn(getConnector('audiobookshelf')!, 'pullProgress').mockRejectedValue(new Error('Offline'));
  expect((await f.sync()).status).toBe(502);
  expect(f.db.prepare('SELECT * FROM connector_queue').all()).toHaveLength(0);
  f.db.prepare('UPDATE connector_accounts SET enabled=0').run();
  expect((await f.sync()).status).toBe(400);
  expect(pull).toHaveBeenCalledTimes(1);
});

it('exposes sync directions and document matching in book services', async () => {
  const f = await fixture('kosync');
  const res = await f.app.request(`/api/v1/documents/${DOC}/matches`, { headers: f.headers });
  expect((await res.json()).services).toEqual([expect.objectContaining({
    id: 'kosync', matched: true, match_by: 'document', sync: { read: true, write: true, enabled: true },
  })]);
});

it.each(['audiobookshelf', 'readwise-reader'])('%s HTTP failures cannot be mistaken for an empty pull', async (id) => {
  const f = await fixture(id);
  upsertAccount(f.db, f.userId, id, { token: 'failure-test', server: 'https://abs.test' }, null);
  f.http.mockImplementation(async () => ({ status: 503, json: async () => ({}), text: async () => 'Unavailable' }));
  expect((await f.sync()).status).toBe(502);
  expect(f.db.prepare('SELECT * FROM connector_queue').all()).toHaveLength(0);
});

it('Audiobookshelf "Sync now" pulls every matched book before queueing, and so does the background poll', async () => {
  const f = await fixture('audiobookshelf');
  const pull = vi.spyOn(getConnector('audiobookshelf')!, 'pullProgress').mockImplementation(async (_cred, match) => {
    expect(f.db.prepare('SELECT * FROM connector_queue').all()).toHaveLength(0);
    return match.externalId === DOC ? { externalId: DOC, percentage: 0.5, finished: false, updatedAtMs: 200000 } : null;
  });
  const res = await f.app.request('/api/v1/connectors/audiobookshelf/sync', { method: 'POST', headers: f.headers });
  expect(await res.json()).toEqual({ pulled: 1, queued: 2 });
  expect(pull).toHaveBeenCalledTimes(2);
  const pct = () => f.db.prepare("SELECT percentage FROM progress WHERE document = ? AND device_id = 'audiobookshelf'").get(DOC);
  expect(pct()).toEqual({ percentage: 0.5 });

  pull.mockImplementation(async (_cred, match) =>
    match.externalId === DOC ? { externalId: DOC, percentage: 0.6, finished: false, updatedAtMs: 300000 } : null);
  expect(await pollMatched(f.db, 'audiobookshelf')).toBe(1);
  expect(pct()).toEqual({ percentage: 0.6 });
});

it('Reader Sync now pulls matched books and queues unfinished progress', async () => {
  const f = await fixture('readwise-reader');
  vi.spyOn(getConnector('readwise-reader')!, 'pullProgress').mockImplementation(async (_cred, match) => ({
    externalId: match.externalId, percentage: 0.6, updatedAtMs: 200000,
  }));
  const response = await f.app.request('/api/v1/connectors/readwise-reader/sync', { method: 'POST', headers: f.headers });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ pulled: 2, queued: 2 });
  const rows = f.db.prepare('SELECT kind, payload FROM connector_queue').all();
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.kind).toBe('progress');
    expect(JSON.parse(String(row.payload)).percentage).toBe(0.6);
  }
});
