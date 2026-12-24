import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HttpTransport } from '../src/connectors/types.js';
import { enqueue } from '../src/connectors/queue.js';
import { drainQueue } from '../src/connectors/runner.js';
import { pollMatched } from '../src/connectors/fanin.js';
import { getMatch, saveMatch, setMatchSnapshot, upsertAccount } from '../src/connectors/store.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { upsertProgress } from '../src/routes/kosync.js';
import { DOC, makeTestApp, registerUser } from './helpers.js';

beforeEach(() => { process.env.TOKEN_ENC_KEY = 'c'.repeat(64); resetEncryptionKeyCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); });

const COVER = '/body/DocFragment[1]/body/div[1]/svg[1]/image[1]';
const READ_AT = 2_000_000_000;

/** A book the reader has at `ours`, and the same one on Audiobookshelf at `listened`. */
async function fixture(ours: number, listened: number, absTime: number | undefined, finished = false) {
  const patches: any[] = [];
  const http = vi.fn<HttpTransport>(async (url, init) => {
    const ok = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body), json: async () => body });
    if (init.method === 'PATCH') { patches.push(JSON.parse(init.body!)); return ok({}); }
    if (url.includes('/api/me/progress/li_1')) {
      return ok({ duration: 1000, currentTime: listened * 1000, progress: listened, isFinished: finished, lastUpdate: absTime });
    }
    if (url.endsWith('/ebook')) return { status: 404, text: async () => '', json: async () => null };
    return ok({ media: { duration: 1000 } });
  });
  const { app, db } = makeTestApp({}, { connectorTransport: http });
  const { username, headers } = await registerUser(app);
  const { id: userId } = db.prepare('SELECT id FROM users WHERE username=?').get(username) as { id: number };
  upsertAccount(db, userId, 'audiobookshelf', { server: 'https://abs.test', token: 't' }, null);
  upsertProgress(db, { userId, document: DOC, deviceId: 'phone', device: 'Phone', percentage: ours,
    progress: COVER, position: null, metadata: null, updatedAt: READ_AT });
  const push = () => enqueue(db, userId, 'audiobookshelf',
    { kind: 'progress', document: DOC, percentage: ours, progress: COVER, timestamp: READ_AT });
  const place = () => (db.prepare('SELECT percentage FROM progress WHERE document = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1')
    .get(DOC) as { percentage: number }).percentage;
  // fan-in stamps with the clock, so it has to run after the reader's write.
  vi.useFakeTimers({ now: (READ_AT + 60) * 1000, toFake: ['Date'] });
  const match = () => saveMatch(db, userId, 'audiobookshelf', DOC, { externalId: 'li_1', externalEdition: '1000', confidence: 1 }, 'manual');
  return { app, db, userId, headers, http, patches, push, place, match };
}
afterEach(() => vi.useRealTimers());

it.each([['older', 1000], ['the same age', READ_AT * 1000], ['undated', undefined]])(
  'a book picked by hand takes a further, %s listening place instead of pushing page 1 over it', async (_when, time) => {
    const f = await fixture(0, 0.4, time);
    f.push(); // waiting since before the match
    const res = await f.app.request(`/api/v1/connectors/audiobookshelf/matches/${DOC}`, { method: 'PUT',
      headers: { ...f.headers, 'content-type': 'application/json' }, body: JSON.stringify({ external_id: 'li_1' }) });
    expect(res.status).toBe(200);
    await drainQueue(f.db, f.http);
    expect(f.place()).toBeCloseTo(0.4);
    expect(f.patches).toEqual([]);
  });

it('the regular pull takes an older place that is further', async () => {
  const f = await fixture(0, 0.4, 1000);
  f.match();
  await pollMatched(f.db, 'audiobookshelf', f.http);
  expect(f.place()).toBeCloseTo(0.4);
});

it('listening further before a push wins over the push', async () => {
  const f = await fixture(0.3, 0.4, 1000);
  f.match();
  setMatchSnapshot(f.db, f.userId, 'audiobookshelf', 'li_1', { listen: 0.2, ebook: 0.2 });
  f.push();
  await drainQueue(f.db, f.http);
  expect(f.place()).toBeCloseTo(0.4);
  expect(f.patches).toEqual([]);
});

it('a newer place that is behind changes nothing here, and ours is pushed', async () => {
  const f = await fixture(0.6, 0.4, (READ_AT + 30) * 1000);
  f.match();
  await pollMatched(f.db, 'audiobookshelf', f.http);
  expect(f.place()).toBeCloseTo(0.6);
  f.push();
  await drainQueue(f.db, f.http);
  expect(f.patches).toMatchObject([{ currentTime: 600 }]);
});

it.each([false, true])('moving a book back on purpose is not undone by the place Audiobookshelf still has (finished: %s)', async (finished) => {
  const f = await fixture(0, 0.4, 1000, finished);
  f.match();
  setMatchSnapshot(f.db, f.userId, 'audiobookshelf', 'li_1', { listen: 0.4, ebook: null }); // seen before the reset
  await pollMatched(f.db, 'audiobookshelf', f.http);
  expect(f.place()).toBe(0);
  f.push();
  await drainQueue(f.db, f.http);
  expect(f.place()).toBe(0);
  expect(f.patches).toMatchObject([{ currentTime: 0 }]);
});

it('a failed look before a push does not make an old match new again', async () => {
  const f = await fixture(0.6, 0.4, 1000);
  f.match();
  f.push();
  const down = vi.fn<HttpTransport>(async () => ({ status: 503, text: async () => '', json: async () => null }));
  await drainQueue(f.db, down);
  expect(down).toHaveBeenCalled();
  expect(f.patches).toEqual([]);
  expect(getMatch(f.db, f.userId, 'audiobookshelf', DOC)?.first_pull_pending).toBe(0);
});
