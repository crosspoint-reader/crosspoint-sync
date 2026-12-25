import { afterEach, beforeEach, expect, it } from 'vitest';
import { readwiseReaderConnector } from '../src/connectors/readwise-reader.js';
import { epubPercentage, epubWordPercentage, epubXPathAtWords, redactEpub, saveEpubMap } from '../src/connectors/bookfusion-epub.js';
import { buildZip } from '../src/kindle-zip.js';
import { pollConnector } from '../src/connectors/fanin.js';
import { drainQueue } from '../src/connectors/runner.js';
import { getMatch, saveMatch, setMatchSnapshot, upsertAccount } from '../src/connectors/store.js';
import { nearestProgressSample, upsertProgress } from '../src/routes/kosync.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import type { HttpTransport } from '../src/connectors/types.js';
import { DOC, makeTestApp, registerUser } from './helpers.js';

beforeEach(() => { process.env.TOKEN_ENC_KEY = 'c'.repeat(64); resetEncryptionKeyCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); });

const EPUB_URL = 'https://bucket.s3.amazonaws.com/book.epub?signature=s';
// The book measured in Reader: paragraphs of 61 words, except chapter 3's, which have two.
const CHAPTERS = [40, 40, 200, 120, 20].map((count, c) => '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>T</title></head><body>'
  + `<h1>Chapter ${c + 1}</h1>\n` + Array.from({ length: count }, (_, p) =>
    `<p>C${c + 1}P${p}${(c === 1 ? ' <b class="bold"><i>heron</i></b>' : ' heron').repeat(c === 2 ? 1 : 60)}</p>`).join('\n') + '</body></html>');
const FILES: [string, string][] = [
  ['META-INF/container.xml', '<container><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>'],
  ['c.opf', `<package><manifest>${CHAPTERS.map((_, i) => `<item id="c${i}" href="c${i}.xhtml"/>`).join('')}</manifest>`
    + `<spine>${CHAPTERS.map((_, i) => `<itemref idref="c${i}"/>`).join('')}</spine></package>`],
  ...CHAPTERS.map((html, i): [string, string] => [`c${i}.xhtml`, html]),
];
const BOOK = buildZip(FILES.map(([name, data]) => ({ name, data: Buffer.from(data) })));

const MATCH = { externalId: '01reader', confidence: 1 };
let tokens = 0;

/** A Reader document whose updated_at moves on every write, as Reader's does. */
function reader(progress: number, updatedAt: string) {
  const doc = { id: MATCH.externalId, title: 'Piranesi', author: 'Susanna Clarke', category: 'epub',
    reading_progress: progress, updated_at: updatedAt, raw_source_url: null as string | null };
  const calls: { url: string; method: string; body?: string }[] = [];
  const http: HttpTransport = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    let status = 200;
    let body: unknown = {};
    if (url === EPUB_URL) return { status: 200, json: async () => null, text: async () => '', body: new Blob([new Uint8Array(BOOK)]).stream() };
    if (url.includes('/list/')) body = { results: [doc] };
    else if (url.endsWith('/save/')) { status = 201; doc.updated_at = new Date().toISOString(); }
    else if (url.endsWith('/bulk_update/')) {
      doc.reading_progress = JSON.parse(init.body!).updates[0].reading_progress;
      doc.updated_at = new Date().toISOString();
    } else throw new Error(`Unexpected request: ${init.method} ${url}`);
    return { status, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { doc, http, calls, cred: { token: `rw-${++tokens}` } };
}

async function app(http: HttpTransport, token: string) {
  const { app, db } = makeTestApp({}, { connectorTransport: http });
  const { username, headers } = await registerUser(app);
  const { id } = db.prepare('SELECT id FROM users WHERE username=?').get(username) as { id: number };
  upsertAccount(db, id, 'readwise-reader', { token }, null);
  saveMatch(db, id, 'readwise-reader', DOC, MATCH, 'manual');
  return { app, db, id, headers };
}

it('writes progress synced in the same sync as a highlight', async () => {
  const r = reader(0, '2026-11-01T00:00:00Z');
  const f = await app(r.http, r.cred.token);
  await f.app.request(`/api/v1/clippings/${DOC}`, {
    method: 'PUT', headers: f.headers,
    body: JSON.stringify({ items: [{ id: 'c0ffee0011223344', spine: 1, text: 'A clipping', created_at: 1764000000 }] }),
  });
  await f.app.request('/syncs/progress', {
    method: 'PUT', headers: f.headers,
    body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.5, device_id: 'd1' }),
  });
  await drainQueue(f.db, r.http, 10);
  expect(r.calls.some((c) => c.url.endsWith('/save/'))).toBe(true);
  expect(r.doc.reading_progress).toBe(0.5);
});

it.each(['matched before', 'newly matched'])('writes progress to a book not started in Reader but edited later (%s)', async (state) => {
  const r = reader(0, new Date(Date.now() + 60_000).toISOString());
  const f = await app(r.http, r.cred.token);
  if (state === 'newly matched') f.db.prepare('DELETE FROM connector_matches').run();
  await f.app.request('/syncs/progress', {
    method: 'PUT', headers: f.headers,
    body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.5, device_id: 'd1', metadata: { title: r.doc.title, author: r.doc.author } }),
  });
  await drainQueue(f.db, r.http, 10);
  expect(r.doc.reading_progress).toBe(0.5);
  expect(await (await f.app.request(`/syncs/progress/${DOC}`, { headers: f.headers })).json()).toMatchObject({ percentage: 0.5, device_id: 'd1' });
  expect(f.db.prepare('SELECT percentage FROM progress_log').all()).toEqual([{ percentage: 0.5 }]);
});

it('does not take a highlight write in Reader for newer reading there', async () => {
  const r = reader(0.3, new Date(Date.now() + 60_000).toISOString());
  const f = await app(r.http, r.cred.token);
  setMatchSnapshot(f.db, f.id, 'readwise-reader', MATCH.externalId, { progress: 0.3 });
  const ctx = { db: f.db, userId: f.id, document: DOC };
  const ev = { kind: 'progress' as const, document: DOC, percentage: 0.5, timestamp: Math.floor(Date.now() / 1000) };
  expect(await readwiseReaderConnector.push(r.cred, MATCH, ev, r.http, ctx)).toEqual({ ok: true });
  expect(r.doc.reading_progress).toBe(0.5);
  // Nor does a pull bring the old position back after the edit.
  expect(await readwiseReaderConnector.pullProgress!(r.cred, MATCH, r.http, 0, ctx)).toBeNull();
});

it('keeps a position read further in Reader', async () => {
  const r = reader(0.6, new Date(Date.now() + 60_000).toISOString());
  const f = await app(r.http, r.cred.token);
  setMatchSnapshot(f.db, f.id, 'readwise-reader', MATCH.externalId, { progress: 0.3 });
  const ctx = { db: f.db, userId: f.id, document: DOC };
  const ev = { kind: 'progress' as const, document: DOC, percentage: 0.5, timestamp: Math.floor(Date.now() / 1000) };
  expect(await readwiseReaderConnector.push(r.cred, MATCH, ev, r.http, ctx)).toMatchObject({ ok: true, note: expect.stringMatching(/Newer Reader/) });
  expect(r.doc.reading_progress).toBe(0.6);
  // The next pull still brings Reader's position down to the device.
  expect(await readwiseReaderConnector.pullProgress!(r.cred, MATCH, r.http, 0, ctx)).toMatchObject({ percentage: 0.6 });
});

it('returns a position read further in Reader when a device asks for progress', async () => {
  const r = reader(0.6, new Date().toISOString());
  const f = await app(r.http, r.cred.token);
  setMatchSnapshot(f.db, f.id, 'readwise-reader', MATCH.externalId, { progress: 0.52 });
  upsertProgress(f.db, { userId: f.id, document: DOC, deviceId: 'd1', device: 'X4', percentage: 0.52, progress: 'p',
    position: null, metadata: null, updatedAt: Math.floor(Date.now() / 1000) - 3600 });
  const got = await (await f.app.request(`/syncs/progress/${DOC}`, { headers: f.headers })).json();
  expect(got).toMatchObject({ percentage: 0.6, device_id: 'readwise-reader' });
  // Asking again doesn't echo the pulled position back to Reader.
  await f.app.request(`/syncs/progress/${DOC}`, { headers: f.headers });
  await drainQueue(f.db, r.http, 10);
  expect(r.calls.filter((c) => c.url.endsWith('/bulk_update/'))).toEqual([]);
  // Once pulled, a later edit that only moves updated_at (say, a highlight) doesn't bring 0.6 back.
  r.doc.updated_at = new Date(Date.now() + 120_000).toISOString();
  const ctx = { db: f.db, userId: f.id, document: DOC };
  expect(await readwiseReaderConnector.pullProgress!(r.cred, MATCH, r.http, 0, ctx)).toBeNull();
});

it('does not write a retried older position over a newer one it already wrote', async () => {
  const r = reader(0.2, '2026-11-01T00:00:00Z');
  const f = await app(r.http, r.cred.token);
  const ctx = { db: f.db, userId: f.id, document: DOC };
  const now = Math.floor(Date.now() / 1000);
  const finished = { kind: 'finished' as const, document: DOC, percentage: 1, timestamp: now };
  expect(await readwiseReaderConnector.push(r.cred, MATCH, finished, r.http, ctx)).toEqual({ ok: true });
  // A progress event from before the finish, retried after it.
  const older = { kind: 'progress' as const, document: DOC, percentage: 0.5, timestamp: now - 600 };
  expect(await readwiseReaderConnector.push(r.cred, MATCH, older, r.http, ctx)).toMatchObject({ ok: true, note: expect.stringMatching(/Newer Reader/) });
  expect(r.doc.reading_progress).toBe(1);
});

it('counts a position as Reader does, by the words of each chapter', async () => {
  const map = redactEpub(new Map(FILES.map(([name, data]) => [name, Buffer.from(data)])));
  // Chapter starts Reader showed for this book; by file size chapter 3 would start far later.
  const starts = [0, 0.17912, 0.35824, 0.37330, 0.91037];
  for (const [i, start] of starts.entries()) {
    expect(await epubWordPercentage(map, `/body/DocFragment[${i + 1}]/body/h1`)).toBeCloseTo(start, 4);
    expect(await epubXPathAtWords(map, start + 0.00001)).toMatch(`/body/DocFragment[${i + 1}]/body/h1[1]/text()[1].`);
  }
  const place = '/body/DocFragment[4]/body/p[60]/text()[1].100';
  expect(await epubXPathAtWords(map, await epubWordPercentage(map, place))).toBe(place);
});

it('ignores text a chapter does not show', async () => {
  const hidden = `<body><style>${'x'.repeat(5000)}</style><p>A picture.</p>`;
  const map = (body: string) => redactEpub(new Map(FILES.map(([name, data]) =>
    [name, Buffer.from(name === 'c3.xhtml' ? data.replace('<body>', body) : data)])));
  const place = '/body/DocFragment[4]/body/p[60]/text()[1].100';
  const at = await epubWordPercentage(map(hidden), place);
  expect(at).toBeCloseTo(await epubWordPercentage(map('<body><p>A picture.</p>'), place), 10);
  expect(await epubXPathAtWords(map(hidden), at)).toBe(place);
});

it('opens Reader and the device at the same place in the book', async () => {
  const r = reader(0, '2026-11-01T00:00:00Z');
  r.doc.raw_source_url = EPUB_URL;
  const f = await app(r.http, r.cred.token);
  const sync = (progress: string, percentage: number) => f.app.request('/syncs/progress', {
    method: 'PUT', headers: f.headers, body: JSON.stringify({ document: DOC, progress, percentage, device_id: 'd1' }),
  });
  await sync('/body/DocFragment[3]/body/h1[1]/text()[1].0', 0.77);
  await drainQueue(f.db, r.http, 10);
  expect(r.doc.reading_progress).toBeCloseTo(0.35824, 4);

  f.db.prepare('UPDATE progress SET updated_at = updated_at - 3600').run();
  Object.assign(r.doc, { reading_progress: 0.92, updated_at: new Date().toISOString() });
  const got = await (await f.app.request(`/syncs/progress/${DOC}`, { headers: f.headers })).json() as { progress: string };
  expect(got).toMatchObject({ device_id: 'readwise-reader' });
  expect(got.progress).toMatch(/^\/body\/DocFragment\[5\]\/body\/p\[\d\]/);
  // One download serves both directions, and the signed link never gets the token.
  expect(r.calls.filter((c) => c.url === EPUB_URL)).toHaveLength(1);
});

it.each([
  ['a place missing from its copy', EPUB_URL, '/body/DocFragment[9]/body/p[1]'],
  ['a link to another host', 'https://example.com/book.epub', '/body/DocFragment[3]/body/h1'],
  ['no copy to read', null, '/body/DocFragment[3]/body/h1'],
])('sends the plain percentage with %s', async (_name, link, progress) => {
  const r = reader(0, '2026-11-01T00:00:00Z');
  r.doc.raw_source_url = link;
  const f = await app(r.http, r.cred.token);
  const ev = { kind: 'progress' as const, document: DOC, percentage: 0.5, progress, timestamp: Math.floor(Date.now() / 1000) };
  expect(await readwiseReaderConnector.push(r.cred, MATCH, ev, r.http, { db: f.db, userId: f.id, document: DOC })).toEqual({ ok: true });
  expect(r.doc.reading_progress).toBe(0.5);
});

it('leaves the device where it is when Reader only opened the book, or was read less far before', async () => {
  const r = reader(0.36, new Date().toISOString()); // chapter 3 starts at 0.358
  r.doc.raw_source_url = EPUB_URL;
  const f = await app(r.http, r.cred.token);
  const ctx = { db: f.db, userId: f.id, document: DOC };
  const at = (updatedAt: number) => upsertProgress(f.db, { userId: f.id, document: DOC, deviceId: 'd1', device: 'X4', percentage: 0.1,
    progress: '/body/DocFragment[3]/body/h1[1]/text()[1].0', position: null, metadata: null, updatedAt });
  const now = Math.floor(Date.now() / 1000);
  at(now - 3600);
  expect(await readwiseReaderConnector.pullProgress!(r.cred, MATCH, r.http, 0, ctx)).toBeNull();
  r.doc.reading_progress = 0.2; // someone went back in Reader since
  expect(await readwiseReaderConnector.pullProgress!(r.cred, MATCH, r.http, 0, ctx)).toMatchObject({ servicePercentage: 0.2 });
  at(now + 60); // the device read on after that
  expect(await readwiseReaderConnector.pullProgress!(r.cred, MATCH, r.http, 0, ctx)).toBeNull();
});

it('keeps a place read in Reader while its book was downloading', async () => {
  const r = reader(0.1, '2026-11-01T00:00:00Z');
  r.doc.raw_source_url = EPUB_URL;
  const f = await app(r.http, r.cred.token);
  const http: HttpTransport = async (url, init) => {
    if (url === EPUB_URL) Object.assign(r.doc, { reading_progress: 0.9, updated_at: new Date().toISOString() });
    return r.http(url, init);
  };
  const ev = { kind: 'progress' as const, document: DOC, percentage: 0.5, progress: '/body/DocFragment[3]/body/h1', timestamp: Math.floor(Date.now() / 1000) - 60 };
  expect(await readwiseReaderConnector.push(r.cred, MATCH, ev, http, { db: f.db, userId: f.id, document: DOC })).toMatchObject({ note: expect.stringMatching(/Newer Reader/) });
  expect(r.doc.reading_progress).toBe(0.9);
});

it('keeps a further place in Reader when a book is first synced', async () => {
  const r = reader(0.5, '2026-11-01T00:00:00Z'); // in chapter 4
  r.doc.raw_source_url = EPUB_URL;
  const f = await app(r.http, r.cred.token);
  await f.app.request('/syncs/progress', { method: 'PUT', headers: f.headers,
    body: JSON.stringify({ document: DOC, progress: '/body/DocFragment[3]/body/h1[1]/text()[1].0', percentage: 0.77, device_id: 'd1' }) });
  await pollConnector(f.db, f.id, 'readwise-reader', r.http, { document: DOC, firstContact: true });
  await drainQueue(f.db, r.http, 10);
  expect(r.doc.reading_progress).toBe(0.5);
  const got = await (await f.app.request(`/syncs/progress/${DOC}`, { headers: f.headers })).json() as { progress: string };
  expect(got.progress).toMatch('/body/DocFragment[4]/');
});

it.each(['sync', 'worker'] as const)('keeps a further percent-only Reader position on first contact via %s', async (entry) => {
  for (const [percentage, offset] of [[1, -60], [0.6, -60], [0.6, 0], [0.6, 60], [0.6, null]] as const) {
    const r = reader(percentage, '');
    const f = await app(r.http, r.cred.token);
    f.db.prepare('DELETE FROM connector_matches WHERE document=?').run(DOC);
    await f.app.request('/syncs/progress', { method: 'PUT', headers: f.headers,
      body: JSON.stringify({ document: DOC, progress: '/body/DocFragment[1]/body/h1', percentage: 0.1, device_id: 'd1',
        metadata: { title: 'Piranesi', authors: 'Susanna Clarke' } }) });
    const local = f.db.prepare('SELECT updated_at FROM progress WHERE document=?').get(DOC) as { updated_at: number };
    if (offset !== null) r.doc.updated_at = new Date((local.updated_at + offset) * 1000).toISOString();
    if (entry === 'sync') {
      const response = await f.app.request(`/api/v1/connectors/readwise-reader/sync/${DOC}`, { method: 'POST', headers: f.headers });
      expect(await response.json()).toMatchObject({ applied: 1 });
    }
    await drainQueue(f.db, r.http, 10);
    expect(r.doc.reading_progress).toBe(percentage);
    expect(f.db.prepare('SELECT percentage, device_id FROM progress WHERE document=? ORDER BY updated_at DESC LIMIT 1').get(DOC))
      .toEqual({ percentage, device_id: 'readwise-reader' });
  }
});

it.each(['sync', 'worker'] as const)('protects the position of a newly picked Reader copy via %s', async (entry) => {
  const r = reader(0.6, new Date(Date.now() - 3_600_000).toISOString());
  const f = await app(r.http, r.cred.token);
  await f.app.request('/syncs/progress', { method: 'PUT', headers: f.headers,
    body: JSON.stringify({ document: DOC, progress: '/body/DocFragment[1]/body/h1', percentage: 0.1, device_id: 'd1' }) });
  const pick = (external_id: string) => f.app.request(`/api/v1/connectors/readwise-reader/matches/${DOC}`, {
    method: 'PUT', headers: f.headers, body: JSON.stringify({ external_id }),
  });
  expect((await pick(MATCH.externalId)).status).toBe(200);
  expect(getMatch(f.db, f.id, 'readwise-reader', DOC)?.first_pull_pending).toBe(1);
  r.doc.id = 'replacement';
  expect((await pick(r.doc.id)).status).toBe(200);
  expect(getMatch(f.db, f.id, 'readwise-reader', DOC)?.first_pull_pending).toBe(1);
  expect((await pick(r.doc.id)).status).toBe(200);
  expect(getMatch(f.db, f.id, 'readwise-reader', DOC)?.first_pull_pending).toBe(1);
  if (entry === 'sync') {
    const response = await f.app.request(`/api/v1/connectors/readwise-reader/sync/${DOC}`, { method: 'POST', headers: f.headers });
    expect(await response.json()).toMatchObject({ applied: 1 });
  }
  await drainQueue(f.db, r.http, 10);
  expect(r.doc.reading_progress).toBe(0.6);
  expect(getMatch(f.db, f.id, 'readwise-reader', DOC)?.first_pull_pending).toBe(0);
  expect(f.db.prepare('SELECT percentage, device_id FROM progress WHERE document=? ORDER BY updated_at DESC LIMIT 1').get(DOC))
    .toEqual({ percentage: 0.6, device_id: 'readwise-reader' });
});

it.each([
  [-60, 0.8, 0.8],
  [0, 0.8, 0.8],
  [null, 0.8, 0.3],
  [60, 0.3, 0.3],
] as const)('settles a less-read percentage-only Reader copy (time offset %s)', async (offset, localExpected, readerExpected) => {
  const r = reader(0.3, '');
  const f = await app(r.http, r.cred.token);
  f.db.prepare('DELETE FROM connector_matches WHERE document=?').run(DOC);
  await f.app.request('/syncs/progress', { method: 'PUT', headers: f.headers,
    body: JSON.stringify({ document: DOC, progress: '/body/DocFragment[4]/body/h1', percentage: 0.8, device_id: 'd1',
      metadata: { title: 'Piranesi', authors: 'Susanna Clarke' } }) });
  const local = f.db.prepare('SELECT updated_at FROM progress WHERE document=?').get(DOC) as { updated_at: number };
  if (offset !== null) r.doc.updated_at = new Date((local.updated_at + offset) * 1000).toISOString();
  await drainQueue(f.db, r.http, 10);
  expect(r.doc.reading_progress).toBe(readerExpected);
  expect(f.db.prepare('SELECT percentage FROM progress WHERE document=? ORDER BY updated_at DESC LIMIT 1').get(DOC))
    .toEqual({ percentage: localExpected });
});

it.each([true, false])('keeps a place the device sent while a download failed (synced before: %s)', async (before) => {
  const now = Math.floor(Date.now() / 1000);
  const r = reader(0.36, new Date((now - 600) * 1000).toISOString());
  r.doc.raw_source_url = EPUB_URL;
  const f = await app(r.http, r.cred.token);
  const device = (percentage: number, updatedAt: number) => upsertProgress(f.db, { userId: f.id, document: DOC, deviceId: 'd1', device: 'X4',
    percentage, progress: '/body/DocFragment[5]/body/h1', position: null, metadata: null, updatedAt });
  if (before) device(0.05, now - 3600);
  await pollConnector(f.db, f.id, 'readwise-reader', async (url, init) => {
    if (url !== EPUB_URL) return r.http(url, init);
    device(0.95, now - 5);
    return { status: 404, json: async () => null, text: async () => '' };
  }, { document: DOC });
  expect(f.db.prepare('SELECT device_id FROM progress WHERE user_id = ? ORDER BY updated_at DESC').get(f.id)).toEqual({ device_id: 'd1' });
});

it.each([false, true])("stores Reader's place with the percentage readers use for it (a map without sizes: %s)", async (old) => {
  const r = reader(0, '2026-11-01T00:00:00Z');
  r.doc.raw_source_url = EPUB_URL;
  const f = await app(r.http, r.cred.token);
  const book = new Map(FILES.map(([name, data]) => [name, Buffer.from(data)]));
  if (old) {
    const map = redactEpub(book);
    map.delete('sizes');
    saveEpubMap({ db: f.db, userId: f.id }, 'readwise-reader', MATCH.externalId, map);
  }
  const place = '/body/DocFragment[2]/body/p[30]/text()[1].0';
  const now = Math.floor(Date.now() / 1000);
  await f.app.request('/syncs/progress', { method: 'PUT', headers: f.headers, body: JSON.stringify({ document: DOC, progress: place, percentage: 0.6, device_id: 'd1' }) });
  f.db.prepare('UPDATE progress SET updated_at = ?').run(now - 3600);
  Object.assign(r.doc, { reading_progress: 0.6, updated_at: new Date().toISOString() });
  await pollConnector(f.db, f.id, 'readwise-reader', r.http, { document: DOC });
  const got = f.db.prepare("SELECT percentage, progress FROM progress WHERE device_id = 'readwise-reader'").get() as { percentage: number; progress: string };
  expect(got.percentage).toBe(await epubPercentage(book, got.progress));
  expect(nearestProgressSample(f.db, f.id, DOC, 0.6)?.progress).toBe(place);
  // Reader still holding that place is not news.
  f.db.prepare('UPDATE progress SET updated_at = ?').run(now - 3600);
  r.doc.updated_at = new Date(Date.now() + 5000).toISOString();
  expect(await pollConnector(f.db, f.id, 'readwise-reader', r.http, { document: DOC })).toBe(0);
});

it('waits for the book instead of keeping a plain percentage when its download fails for now', async () => {
  const r = reader(0.1, '2026-11-01T00:00:00Z');
  r.doc.raw_source_url = EPUB_URL;
  const f = await app(r.http, r.cred.token);
  const ctx = { db: f.db, userId: f.id, document: DOC };
  let down = true;
  const http: HttpTransport = async (url, init) => down && url === EPUB_URL ? { status: 503, json: async () => null, text: async () => '' } : r.http(url, init);
  const ev = { kind: 'progress' as const, document: DOC, percentage: 0.77, progress: '/body/DocFragment[3]/body/h1', timestamp: Math.floor(Date.now() / 1000) };
  await expect(readwiseReaderConnector.push(r.cred, MATCH, ev, http, ctx)).rejects.toMatchObject({ retryable: true });
  await expect(readwiseReaderConnector.pullProgress!(r.cred, MATCH, http, 0, ctx)).rejects.toMatchObject({ retryable: true });
  expect(r.doc.reading_progress).toBe(0.1);
  down = false;
  await readwiseReaderConnector.push(r.cred, MATCH, ev, http, ctx);
  expect(r.doc.reading_progress).toBeCloseTo(0.35824, 4);
});

it.each(['reader', 'device'])('uses the newest place when the %s moved on during the download of a pull', async (who) => {
  const now = Math.floor(Date.now() / 1000);
  const r = reader(0.5, '2026-11-01T00:00:00Z'); // in chapter 4
  r.doc.raw_source_url = EPUB_URL;
  const f = await app(r.http, r.cred.token);
  const device = (chapter: number, percentage: number, updatedAt: number) => upsertProgress(f.db, { userId: f.id, document: DOC, deviceId: 'd1',
    device: 'X4', percentage, progress: `/body/DocFragment[${chapter}]/body/p[9]`, position: null, metadata: null, updatedAt });
  device(3, 0.37, now - 3600);
  await pollConnector(f.db, f.id, 'readwise-reader', async (url, init) => {
    if (url === EPUB_URL && who === 'device') device(5, 0.95, now - 5);
    else if (url === EPUB_URL) Object.assign(r.doc, { reading_progress: 0.95, updated_at: new Date().toISOString() });
    return r.http(url, init);
  }, { document: DOC, firstContact: true });
  const latest = f.db.prepare('SELECT progress FROM progress WHERE user_id = ? ORDER BY updated_at DESC').get(f.id) as { progress: string };
  expect(latest.progress).toMatch('/body/DocFragment[5]/');
});
