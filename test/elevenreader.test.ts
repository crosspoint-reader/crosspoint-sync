import { afterEach, beforeEach, expect, it } from 'vitest';
import { elevenReaderConnector as connector } from '../src/connectors/elevenreader.js';
import { pollMatched } from '../src/connectors/fanin.js';
import { drainQueue } from '../src/connectors/runner.js';
import { decryptCredential, getAccount, getMatch, latestPercentage, saveMatch } from '../src/connectors/store.js';
import type { HttpTransport } from '../src/connectors/types.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { saveEpubMap } from '../src/connectors/bookfusion-epub.js';
import { buildReadingMap, wordOffset, wordPath, buildChapterMap, chapterCode } from '../src/connectors/elevenreader-map.js';
import { archive, DOC, makeTestApp, registerUser } from './helpers.js';

beforeEach(() => { process.env.TOKEN_ENC_KEY = 'c'.repeat(64); resetEncryptionKeyCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); });

const base = '/api/v1/connectors/elevenreader';
const book = { read_id: 'u:123', title: 'Dűne', author: 'Herbert, Frank' };
const match = { externalId: book.read_id, confidence: 1 };
let seq = 0;
function provider(offset: number) {
  const token = 'refresh+/' + (++seq);
  const patches: unknown[] = [];
  const calls: string[] = [];
  const state = {
    read: { ...book, char_count: 10000, last_listened_char_offset: offset } as Record<string, unknown>,
    auth: 200, get: 200, patch: 200, list: 200, rotate: false, rejectOnce: false, duplicate: false, repeat: false,
  };
  const http: HttpTransport = async (url, init) => {
    expect(init.redirect).toBe('error');
    const u = new URL(url);
    calls.push(init.method + ' ' + u.pathname);
    if (u.origin === 'https://securetoken.googleapis.com') {
      expect(init.method).toBe('POST');
      expect(new URLSearchParams(init.body).get('refresh_token')).toBe(token);
      return Response.json({ id_token: 'short-lived', refresh_token: state.rotate ? 'rotated' : token, expires_in: '3600' },
        { status: state.auth });
    }
    expect(u.origin).toBe('https://api.elevenlabs.io');
    expect(init.headers?.Authorization).toBe('Bearer short-lived');
    if (state.rejectOnce) { state.rejectOnce = false; return Response.json({}, { status: 401 }); }
    if (u.pathname === '/v1/reader/collections/books') {
      if (u.searchParams.get('page_size') === '1') return Response.json({ items: [] });
      const cursor = u.searchParams.get('next_cursor');
      if (!cursor || state.repeat) return Response.json({ items: [{ ...book, title: state.duplicate ? book.title : 'Más', read_id: 'u:1' }],
        next_cursor: 'one+two/=', has_more: true }, { status: state.list });
      expect(cursor).toBe('one+two/=');
      return Response.json({ items: [book], has_more: false });
    }
    expect(u.pathname).toBe('/v1/reader/reads/u%3A123');
    if (init.method === 'GET') return Response.json(state.read, { status: state.get });
    expect(init.method).toBe('PATCH');
    const value = JSON.parse(init.body!);
    patches.push(value);
    if (state.patch === 200) Object.assign(state.read, value);
    return Response.json({}, { status: state.patch });
  };
  return { token, patches, state, http, calls };
}

async function setup(offset: number, manual = true) {
  const api = provider(offset);
  const { app, db } = makeTestApp({}, { connectorTransport: api.http });
  const { username, headers } = await registerUser(app);
  const { id } = db.prepare('SELECT id FROM users WHERE username=?').get(username) as { id: number };
  const req = (path: string, method = 'GET', body?: unknown) => app.request('https://sync.test' + path,
    { method, headers, body: JSON.stringify(body) });
  const linked = await req(base, 'PUT', { credential: { token: api.token } });
  expect(linked.status).toBe(200);
  expect(await linked.text()).not.toContain(api.token);
  if (manual) saveMatch(db, id, 'elevenreader', DOC, match, 'manual');
  const put = async (percentage: number, progress = 'page', device_id = 'crosspoint-1') => {
    expect((await req('/syncs/progress', 'PUT', { document: DOC, device_id,
      progress, percentage, metadata: { title: 'Dune', authors: 'Frank Herbert' } })).status).toBe(200);
  };
  return { ...api, db, id, req, put, drain: () => drainQueue(db, api.http, 10) };
}

const start = '/body/DocFragment[2]/body/p[1]';
// Synthetic nine-codepoint words keep the XPointer positions deterministic.
const story = Array.from({ length: 40 }, (_, i) => 'testÁ' + String(i).padStart(4, '0')).join(' ');
const makeBook = (front: string) => archive({
  'META-INF/container.xml': '<container><rootfiles><rootfile full-path="package.opf"/></rootfiles></container>',
  'package.opf': '<package><manifest><item id="a" href="first.xhtml"/><item id="b" href="last.xhtml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
  'first.xhtml': '<html><body><p>' + front + '</p></body></html>',
  'last.xhtml': '<html><body><p>😀 ' + story + '</p></body></html>',
});
const localBook = makeBook('Cover');
const html = '<div><p>' + story.split(' ').map((w, i) => `<span c="${5000 + i * 18}">${w}</span>`).join('') + '</p></div>';

async function mapped(offset: number) {
  const f = await setup(offset);
  const map = await buildReadingMap(localBook, html, 10000, DOC);
  expect(JSON.stringify(map)).not.toContain(story.split(' ')[1]);
  saveEpubMap({ db: f.db, userId: f.id }, 'elevenreader', book.read_id,
    new Map([['words-v1', Buffer.from(JSON.stringify(map))]]));
  return { ...f, map };
}

it('resolves the opening paragraph instead of the end-of-page percentage and avoids echoes', async () => {
  const f = await mapped(4600);
  expect(wordOffset(f.map, start)).toBe(5000);
  expect(wordOffset(f.map, '/body/DocFragment[2]/body')).toBeUndefined();
  expect(wordOffset(f.map, start + '/text()[1].12')).toBe(5018);
  expect(wordPath(f.map, 5018)).toBe('/body/DocFragment[2]/body/p/text().12');
  await f.put(0.502, start);
  await f.drain();
  expect(f.patches).toEqual([{ last_listened_char_offset: 5000, marked_as_unread: false }]);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  await f.req(base + '/sync', 'POST');
  await f.drain();
  expect(f.patches).toHaveLength(1);
});

it('does not pull an alternate spelling of the same word over a page fraction', async () => {
  const f = await mapped(5020);
  await f.put(0.51, start + '/text()[1].12');
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
});

it('pulls a later word despite the page fraction and follows a subsequent listening rewind', async () => {
  const f = await mapped(5020);
  await f.put(0.51, start);
  await f.drain();
  expect(f.patches).toEqual([]);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  expect(await (await f.req('/syncs/progress/' + DOC)).json()).toMatchObject({
    progress: '/body/DocFragment[2]/body/p/text().12', percentage: 0.502,
  });
  f.state.read.last_listened_char_offset = 5000;
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  expect(await (await f.req('/syncs/progress/' + DOC)).json()).toMatchObject({
    progress: '/body/DocFragment[2]/body/p/text().2', percentage: 0.5,
  });
  await f.req(base + '/sync/' + DOC, 'POST');
  await f.drain();
  expect(f.patches).toEqual([]);
});

it('does not pull an earlier mapped word over a later one or lose completion', async () => {
  const f = await mapped(5000);
  await f.put(0.49, start + '/text().12');
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  await f.drain();
  expect(f.patches).toEqual([{ last_listened_char_offset: 5018, marked_as_unread: false }]);
  await f.put(1, start + '/text().130');
  await f.drain();
  expect(f.state.read.last_listened_char_offset).toBe(10000);
});

it('skips repeated local excerpts that occur only once in the service text', async () => {
  const map = await buildReadingMap(makeBook(story.slice(0, 49)), html, 10000, DOC);
  expect(wordOffset(map, '/body/DocFragment[1]/body/p')).toBeUndefined();
  expect(wordOffset(map, start)).toBeUndefined();
  expect(wordPath(map, 5180)).toContain('DocFragment[2]');
});

it('refuses unrelated text and ambiguous or broken offsets', async () => {
  await expect(buildReadingMap(localBook, html.replaceAll(/>[^<>]+<\/span>/g, '>unrelated</span>'), 10000, DOC)).rejects.toThrow();
  await expect(buildReadingMap(localBook, html.replace('c="5018"', 'c="10"'), 10000, DOC)).rejects.toThrow();
  await expect(buildReadingMap(localBook, html + html.replaceAll('c="5', 'c="6'), 10000, DOC)).rejects.toThrow();
});

it('matches numbered chapter openings past images, empty paragraphs, inline tags and soft hyphens', async () => {
  const chapters = ['Alpha', 'Delta', 'Gamma', 'Theta'];
  const epub = archive({
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="package.opf"/></rootfiles></container>',
    'package.opf': '<package><manifest>' + chapters.map(id => `<item id="${id}" href="${id}.xhtml"/>`).join('')
      + '</manifest><spine>' + chapters.map(id => `<itemref idref="${id}"/>`).join('') + '</spine></package>',
    ...Object.fromEntries(chapters.map((id, i) => [id + '.xhtml',
      `<html><body><p>${i+1}</p><p><img src="a.png"/></p><p/><p><i>${id}</i> ${story.replace(/(\p{L})(?=\p{L})/gu, '$1\u00ad')}</p></body></html>`])),
  });
  const source = chapters.map((id, i) => ('— ' + id + ' ' + story).split(' ')
    .map((w, j) => `<span c="${i * 1000 + j * 20}">${w}</span>`).join('')).join('');
  const code = await chapterCode(epub);
  expect(code).not.toContain('Alpha');
  const map = buildChapterMap(code, source, 5000, DOC);
  expect(wordOffset(map, start)).toBe(1020);
  expect(wordOffset(map, '/body/DocFragment[2]/body/p[4]')).toBe(1020);
  expect(wordOffset(map, '/body/DocFragment[2]/body/p[5]')).toBeUndefined();
  expect(wordPath(map, 1020)).toBe('/body/DocFragment[2]/body/p[4]');
  expect(wordPath(map, 1019)).toBeUndefined();
  expect(wordPath(map, 1054)).toBe('/body/DocFragment[2]/body/p[4]');
  expect(wordPath(map, 1080)).toBe('/body/DocFragment[2]/body/p[4]');
  expect(wordPath(map, 1081)).toBeUndefined();
  expect(() => buildChapterMap(code, html, 10000, DOC)).toThrow();
});

it.each(['fresh', 'percentage', 'previous page'])('resumes at the opening without rewinding audio (%s)', async cached => {
  const f = await setup(4034);
  const body = '/body/DocFragment[2]/body/p';
  const map = { document: DOC, length: 10000, rows: [[body, [0, 4000]], [body + '[6]', [0, 4000]]] };
  const previous = '/body/DocFragment[1]/body/p[1]';
  if (cached !== 'percentage') await f.put(cached === 'fresh' ? 0.1 : 0.4, previous, 'readest-1');
  if (cached !== 'fresh') {
    expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
    expect((await (await f.req('/syncs/progress/' + DOC)).json()).progress)
      .toBe(cached === 'percentage' ? 'elevenreader:403400' : previous);
  }
  saveEpubMap({ db: f.db, userId: f.id }, 'elevenreader', book.read_id,
    new Map([['words-v1', Buffer.from(JSON.stringify(map))]]));
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  expect(await (await f.req('/syncs/progress/' + DOC)).json()).toMatchObject({
    progress: body + '[6]', percentage: 0.4034,
  });
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  await f.put(0.41, body + '[1]', 'readest-1');
  await f.drain();
  expect(f.patches).toEqual([]);
  expect(f.state.read.last_listened_char_offset).toBe(4034);
});

it('falls back to percentages on missing paths or changed uploads', async () => {
  const f = await mapped(300);
  await f.put(0.4, '/body/DocFragment[1]/body/p');
  await f.drain();
  expect(f.state.read.last_listened_char_offset).toBe(4000);
  f.state.read.char_count = 20000;
  await f.put(0.5, start);
  await f.drain();
  expect(f.state.read.last_listened_char_offset).toBe(10000);
});

it('links encrypted, rotates the token after a 401 and never returns either secret', async () => {
  const f = await setup(4200);
  f.state.rejectOnce = f.state.rotate = true;
  const response = await f.req('/syncs/progress/' + DOC);
  expect(await response.json()).toMatchObject({ percentage: 0.42, device_id: 'elevenreader' });
  const account = getAccount(f.db, f.id, 'elevenreader')!;
  expect(account.cred_enc).not.toContain('rotated');
  expect(decryptCredential(account)).toEqual({ token: 'rotated' });
  expect(await (await f.req('/api/v1/connectors')).text()).not.toMatch(/rotated|short-lived|refresh\+\//);
  expect(f.calls.filter(c => c.startsWith('POST'))).toHaveLength(2);
});

it('matches a later page, protects listening progress from page one and does not echo it', async () => {
  const f = await setup(6123, false);
  await f.put(0.001);
  await f.drain();
  expect(getMatch(f.db, f.id, 'elevenreader', DOC)?.external_id).toBe(book.read_id);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.6123);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  expect(f.patches).toEqual([]);
});

it('pulls ahead while a push is waiting, even within the same second', async () => {
  const f = await setup(5000);
  await f.put(0.45);
  expect(await (await f.req('/syncs/progress/' + DOC)).json()).toMatchObject({ percentage: 0.5 });
  await f.drain();
  expect(f.patches).toEqual([]);
});

it('pushes forward, preserves the last pages and does not overwrite later listening on retry', async () => {
  const f = await setup(200);
  await f.put(0.9832);
  await f.drain();
  expect(f.patches).toEqual([{ last_listened_char_offset: 9832, marked_as_unread: false }]);
  f.state.read.last_listened_char_offset = 9995;
  await f.req(base + '/sync', 'POST');
  await f.drain();
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.9995);
  expect(f.patches).toHaveLength(1);
  f.state.read.completed_at_unix = 123;
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(1);
});

it.each([0, 0.3, 0.9999, 1])('does not rewrite an equal position at %s', async pct => {
  const f = await setup(Math.round(pct * 10000));
  await f.put(pct);
  await f.drain();
  expect(f.patches).toEqual([]);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
});

it('supports a manual match and a per-book sync for an ambiguous upload', async () => {
  const f = await setup(0, false);
  f.state.duplicate = true;
  await f.put(0.33);
  await f.drain();
  expect(f.patches).toEqual([]);
  const results = await (await f.req(base + '/search?q=dune')).json();
  expect(results.books.map((b: { externalId: string }) => b.externalId)).toEqual(['u:1', 'u:123']);
  await f.req(base + '/matches/' + DOC, 'PUT', { external_id: book.read_id });
  expect((await f.req(base + '/sync/' + DOC, 'POST')).status).toBe(200);
  await f.drain();
  expect(f.state.read.last_listened_char_offset).toBe(3300);
});

it('does not save a miss after temporary errors or repeated pagination cursors', async () => {
  const f = await setup(0, false);
  f.state.list = 429;
  await f.put(0.2);
  await f.drain();
  expect(getMatch(f.db, f.id, 'elevenreader', DOC)).toBeFalsy();
  expect(f.db.prepare('SELECT status FROM connector_queue').get()?.status).toBe('pending');
  f.state.list = 200;
  f.state.repeat = true;
  await expect(connector.search!({ token: f.token }, 'dune', f.http)).rejects.toMatchObject({ retryable: true });
});

it.each([{ char_count: 0 }, { last_listened_char_offset: null }, { read_id: 'wrong' },
  { last_listened_char_offset: -1 }, { last_listened_char_offset: 10001 }])('refuses to write on bad data %j', async bad => {
  const f = provider(0);
  Object.assign(f.state.read, bad);
  await expect(connector.push({ token: f.token }, match, { kind: 'finished', document: DOC, timestamp: 1 }, f.http))
    .rejects.toMatchObject({ retryable: true });
  expect(f.patches).toEqual([]);
});

it('keeps book progress available during outages and marks a revoked account for relinking', async () => {
  const f = await setup(100);
  await f.put(0.8);
  f.state.get = 503;
  expect(await (await f.req('/syncs/progress/' + DOC)).json()).toMatchObject({ percentage: 0.8 });
  f.state.get = 401;
  f.state.auth = 400;
  await f.drain();
  expect(getAccount(f.db, f.id, 'elevenreader')?.status).toBe('needs_reauth');
  expect(f.patches).toEqual([]);
});

it('retries failed writes, handles an unread book, and sends the exact end only at 100%', async () => {
  const f = provider(0);
  f.state.read.last_listened_char_offset = null;
  f.state.read.marked_as_unread = true;
  f.state.patch = 503;
  const finish = { kind: 'finished' as const, percentage: 1, document: DOC, timestamp: 1 };
  await expect(connector.push({ token: f.token }, match, finish, f.http)).rejects.toMatchObject({ retryable: true });
  f.state.patch = 200;
  await connector.push({ token: f.token }, match, finish, f.http);
  expect(f.state.read.last_listened_char_offset).toBe(10000);
  await connector.push({ token: f.token }, match, { ...finish, percentage: 0.3 }, f.http);
  expect(f.patches).toHaveLength(2);
});

it('does not send credentials or positions to a user-supplied path', async () => {
  const f = provider(0);
  await expect(connector.pullProgress!({ token: f.token }, { ...match, externalId: '../other' }, f.http, 0))
    .rejects.toMatchObject({ retryable: false });
  expect(f.calls).toEqual([]);
});

it('does not link a rejected refresh token or trust a client-supplied access token', async () => {
  const f = provider(0);
  f.state.auth = 400;
  const result = await connector.validate({ token: f.token, id_token: 'forged' }, f.http);
  expect(result.ok).toBe(false);
  expect(result.error).not.toContain(f.token);
  expect(f.calls).toEqual(['POST /v1/token']);
});

it('cancels a write if the user unlinks during the preflight read', async () => {
  const f = await setup(120);
  await f.put(0.7);
  await drainQueue(f.db, async (url, init) => {
    const reply = await f.http(url, init);
    if (init.method === 'GET') await f.req(base, 'DELETE');
    return reply;
  }, 10);
  expect(f.patches).toEqual([]);
});

it('does not echo a fractional character back over a more precise reader position', async () => {
  const f = await setup(100);
  await f.put(0.42189);
  await f.drain();
  expect(f.state.read.last_listened_char_offset).toBe(4218);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.42189);
});

it('rechecks the offset before retrying an unauthorized PATCH', async () => {
  const f = await setup(100);
  await f.put(0.5);
  f.state.patch = 401;
  await drainQueue(f.db, async (url, init) => {
    const reply = await f.http(url, init);
    if (init.method === 'PATCH' && reply.status === 401) {
      f.state.read.last_listened_char_offset = 7500;
      f.state.patch = 200;
    }
    return reply;
  }, 10);
  expect(f.state.read.last_listened_char_offset).toBe(7500);
  expect(f.db.prepare('SELECT status FROM connector_queue').get()?.status).toBe('pending');
  await drainQueue(f.db, f.http, 10, Math.floor(Date.now() / 1000) + 60);
  expect(f.patches).toHaveLength(1);
});

it('imports the last character of a long book', async () => {
  const f = await setup(1999999);
  f.state.read.char_count = 2000000;
  await pollMatched(f.db, 'elevenreader', f.http);
  f.state.read.last_listened_char_offset = 2000000;
  await pollMatched(f.db, 'elevenreader', f.http);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(1);
});

it('shares a refresh across concurrent requests to the same account', async () => {
  const f = provider(500);
  await Promise.all([1, 2].map(() => connector.pullProgress!({ token: f.token }, match, f.http, 0)));
  expect(f.calls.filter(c => c.startsWith('POST'))).toHaveLength(1);
});
it('sends a Readest rewind even if the old listening position is polled before delivery', async () => {
  const f = await mapped(4600);
  await f.put(0.55, start + '/text().12', 'readest-1');
  await f.drain();
  expect(f.state.read.last_listened_char_offset).toBe(5018);
  await f.put(0.51, start, 'readest-1');
  expect(await (await f.req('/syncs/progress/' + DOC)).json()).toMatchObject({ percentage: 0.51, progress: start });
  await f.drain();
  expect(f.state.read.last_listened_char_offset).toBe(5000);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
});

it.each([0.3, 0])('sends a reader rewind to %s after establishing equal positions', async percentage => {
  const f = await setup(6700);
  await f.put(0.67);
  await f.drain();
  await f.put(percentage);
  expect((await f.req(base + '/sync/' + DOC, 'POST')).status).toBe(200);
  await f.drain();
  expect(f.state.read.last_listened_char_offset).toBe(percentage * 10000);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(percentage);
});

it.each([3200, 0])('accepts a listening rewind to %s once and ignores a stale reader replay', async offset => {
  const f = await setup(0);
  await f.put(0.73);
  await f.drain();
  f.state.read.last_listened_char_offset = offset;
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  await f.put(0.73);
  await f.req(base + '/sync', 'POST');
  await f.drain();
  expect(latestPercentage(f.db, f.id, DOC)).toBe(offset / 10000);
  expect(f.patches).toHaveLength(1);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  await f.put(0.25);
  await f.drain();
  expect(f.state.read.last_listened_char_offset).toBe(2500);
});

it('ignores a new device on the cover and unrelated books', async () => {
  const f = await setup(0);
  await f.put(0.75);
  await f.drain();
  const send = (device_id: string, document: string, percentage: number) =>
    f.req('/syncs/progress', 'PUT', { device_id, document, percentage, progress: 'page' });
  await send('new-reader', DOC, 0);
  await send('crosspoint-1', 'unrelated', 0.6);
  await send('crosspoint-1', 'unrelated', 0.1);
  await f.drain();
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.75);
  expect(latestPercentage(f.db, f.id, 'unrelated')).toBe(0.6);
  expect(f.state.read.last_listened_char_offset).toBe(7500);
});

it('preserves new listening when both sides moved during a failed rewind', async () => {
  const f = await setup(6500);
  await f.put(0.65);
  await f.drain();
  f.state.patch = 503;
  await f.put(0.32);
  await f.drain();
  expect(f.patches).toHaveLength(1);
  f.state.patch = 200;
  f.state.read.last_listened_char_offset = 7100;
  await drainQueue(f.db, f.http, 10, Math.floor(Date.now() / 1000) + 60);
  expect(f.patches).toHaveLength(1);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.71);
});

it('does not infer a rewind from a missing offset, a rematch or a changed book length', async () => {
  const f = await setup(6000);
  await f.put(0.6);
  await f.drain();
  f.state.read.last_listened_char_offset = null;
  f.state.read.marked_as_unread = true;
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  f.state.read.last_listened_char_offset = 200;
  f.state.read.char_count = 15000;
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  saveMatch(f.db, f.id, 'elevenreader', DOC, null, 'none');
  saveMatch(f.db, f.id, 'elevenreader', DOC, match, 'manual');
  f.state.read.char_count = 10000;
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
});

it('drops an older pending finish when the reader rewinds before delivery', async () => {
  const f = await setup(0);
  await f.put(0.7);
  await f.drain();
  await f.put(1);
  await f.put(0.3);
  await f.drain();
  expect(f.patches).toEqual([7000, 3000].map(last_listened_char_offset => ({ last_listened_char_offset, marked_as_unread: false })));
});

it('ignores a stale listening GET that completes after a successful reader rewind', async () => {
  const f = await setup(7200);
  await f.put(0.72);
  await f.drain();
  await f.put(0.41);
  const applied = await pollMatched(f.db, 'elevenreader', async (url, init) => {
    const reply = await f.http(url, init);
    if (init.method === 'GET') await f.drain();
    return reply;
  });
  expect(applied).toBe(0);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.41);
  expect(f.state.read.last_listened_char_offset).toBe(4100);
});

it('keeps the last reader rewind across rapid writes after a listening move', async () => {
  const f = await setup(0);
  await f.put(0.52);
  await f.drain();
  f.state.read.last_listened_char_offset = 7100;
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  // Model a pull stamped just ahead of the server clock even on a slow CI host.
  f.db.prepare("UPDATE progress SET updated_at = unixepoch()+2 WHERE device_id = 'elevenreader'").run();
  await f.put(0.48);
  await f.put(0.35);
  await f.drain();
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.35);
  expect(f.state.read.last_listened_char_offset).toBe(3500);
});

it('allows a reread without requiring the service to clear an old completion timestamp', async () => {
  const f = await setup(9950);
  f.state.read.completed_at_unix = 123;
  await f.put(0.9);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(1);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  await f.put(0.4);
  await f.drain();
  expect(f.state.read.last_listened_char_offset).toBe(4000);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  f.state.read.last_listened_char_offset = 2000;
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.2);
  f.state.read.completed_at_unix = 456;
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(1);
});
