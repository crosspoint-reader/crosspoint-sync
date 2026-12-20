import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeDeviceProgress } from '../src/routes/kosync.js';
import { bookorbitConnector } from '../src/connectors/bookorbit.js';
import { elevenReaderConnector as connector } from '../src/connectors/elevenreader.js';
import { pollMatched } from '../src/connectors/fanin.js';
import { drainQueue } from '../src/connectors/runner.js';
import { decryptCredential, getAccount, getMatch, latestProgress, latestPercentage, saveMatch } from '../src/connectors/store.js';
import type { HttpTransport } from '../src/connectors/types.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { DOC, makeTestApp, registerUser } from './helpers.js';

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

it('serves the ElevenReader icon', async () => {
  const { app } = makeTestApp();
  const res = await app.request('/icons/elevenreader.png');
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('image/png');
  const png = Buffer.from(await res.arrayBuffer());
  expect(png.subarray(1, 4).toString()).toBe('PNG');
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([128, 128]);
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
  expect(latestPercentage(f.db, f.id, DOC)).toBe(1999999 / 2000000);
  f.state.read.last_listened_char_offset = 2000000;
  await pollMatched(f.db, 'elevenreader', f.http);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(1);
});

it('shares a refresh across concurrent requests to the same account', async () => {
  const f = provider(500);
  await Promise.all([1, 2].map(() => connector.pullProgress!({ token: f.token }, match, f.http, 0)));
  expect(f.calls.filter(c => c.startsWith('POST'))).toHaveLength(1);
});

it.each([0.3, 0])('keeps the further position when the reader moves to %s', async percentage => {
  const f = await setup(6700);
  await f.put(0.67);
  await f.drain();
  await f.put(percentage);
  await f.drain();
  expect(f.patches).toEqual([]);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.67);
});

it.each([3200, 0])('ignores a lower listening offset of %s after syncing', async offset => {
  const f = await setup(0);
  await f.put(0.73);
  await f.drain();
  f.state.read.last_listened_char_offset = offset;
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.73);
});

it.each([0, 0.001])('ignores a new device at %s when the listening position borrowed a nearby reader page', async percentage => {
  const f = await setup(5018);
  const page = '/body/DocFragment[2]/body/p[1]';
  await f.put(0.5, page, 'readest-1');
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  expect((await (await f.req('/syncs/progress/' + DOC)).json()).progress).toBe(page);
  await f.put(percentage, '/body/DocFragment[2]/body', 'new-reader');
  await f.drain();
  expect(f.patches).toEqual([]);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.5018);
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

it('keeps rapid forward updates after a listening import in the same second', async () => {
  const f = await setup(5000);
  await f.put(0.4);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  await f.put(0.6);
  await f.put(0.7);
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.7);
  await f.drain();
  expect(f.state.read.last_listened_char_offset).toBe(7000);
});

it('rejects an earlier paragraph at the same listening percentage', async () => {
  const f = await setup(5018);
  const paragraph = '/body/DocFragment[2]/body/p[6]';
  await f.put(0.5, paragraph, 'readest-1');
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  await f.put(0.5018, '/body/DocFragment[2]/body/p[1]', 'readest-1');
  expect(await (await f.req('/syncs/progress/' + DOC)).json()).toMatchObject({ progress: paragraph });
});

it('keeps a later paragraph with a lower page fraction across listening polls', async () => {
  const f = await setup(5018);
  const p = '/body/DocFragment[2]/body/p';
  await f.put(0.5, p + '[6]', 'readest-1');
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
  await f.put(0.4, p + '[7]', 'readest-2');
  expect(latestPercentage(f.db, f.id, DOC)).toBe(0.4);
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  expect((await (await f.req('/syncs/progress/' + DOC)).json()).progress).toBe(p + '[7]');
  await f.drain();
  expect(f.patches).toEqual([]);
});

it.each([0, 1000, 2000])('keeps a second reader ahead of a promoted write after %i ms', async delay => {
  const f = await setup(5000);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    await f.put(0.4);
    await pollMatched(f.db, 'elevenreader', f.http);
    await f.put(0.6, 'page', 'reader-a');
    clock.mockReturnValue(now + delay);
    await f.put(0.7, 'page', 'reader-b');
    expect(latestPercentage(f.db, f.id, DOC)).toBe(0.7);
    await f.drain();
    expect(f.state.read.last_listened_char_offset).toBe(7000);
  } finally { clock.mockRestore(); }
});

it('uses metadata.elevenreader_id to disambiguate duplicate titles', async () => {
  const f = await setup(0, false);
  f.state.duplicate = true;
  await f.req('/syncs/progress', 'PUT', { document: DOC, device_id: 'readest-1',
    progress: 'page', percentage: 0.65, metadata: { title: book.title, authors: book.author, elevenreader_id: book.read_id } });
  await f.drain();
  expect(getMatch(f.db, f.id, 'elevenreader', DOC)).toMatchObject({ source: 'sidecar', external_id: book.read_id });
  expect(f.state.read.last_listened_char_offset).toBe(6500);
});

it('does not let a slightly higher listening offset restore an earlier paragraph', async () => {
  const f = await setup(5018);
  const p = '/body/DocFragment[2]/body/p';
  await f.put(0.5, p + '[6]', 'readest-1');
  await pollMatched(f.db, 'elevenreader', f.http);
  await f.put(0.4, p + '[7]', 'readest-2');
  f.state.read.last_listened_char_offset = 5019;
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(0);
  expect((await (await f.req('/syncs/progress/' + DOC)).json()).progress).toBe(p + '[7]');
  f.state.read.last_listened_char_offset = 6500;
  expect(await pollMatched(f.db, 'elevenreader', f.http)).toBe(1);
});

it('keeps actual event times for echoes and a later BookOrbit edit', async () => {
  const f = await setup(5000);
  const t = Math.floor(Date.now() / 1000);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(t * 1000);
  try {
    await f.put(0.4);
    await pollMatched(f.db, 'elevenreader', f.http);
    const latest = () => latestProgress(f.db, f.id, DOC)!;
    const path = latest().progress;
    for (const id of ['a','b','a']) await f.put(0.5, path, id);
    expect(latest().updated_at).toBe(t);
    await f.put(0.6, 'page', 'reader-z');
    expect(latest()).toMatchObject({ percentage: 0.6, updated_at: t });
    expect((await (await f.req('/api/v1/progress')).json()).items[0].percentage).toBe(0.6);
    expect((await (await f.req('/api/v1/progress/' + DOC)).json()).devices[0].percentage).toBe(0.6);
    const cred = { server: 'progress.test', username: 'clock', password: 'pw' };
    const match = { externalId: '12', externalEdition: '71', confidence: 1 };
    const http: HttpTransport = async (url, init) => {
      if (url.endsWith('/auth/login')) return Response.json({ accessToken: 'token' });
      if (url.endsWith('/books/12')) return Response.json({ files: [{ id: 71, format: 'epub', role: 'primary' }] });
      if (url.endsWith('/books/files/71/progress') && init.method === 'GET') return Response.json({
        percentage: 70, koreaderProgress: '/body/DocFragment[7]/body/p', textUpdatedAt: new Date((t+1)*1000).toISOString(),
      });
      throw Error('Unexpected BookOrbit request: ' + init.method + ' ' + url);
    };
    expect(await bookorbitConnector.pullProgress!(cred, match, http, latest().updated_at * 1000))
      .toMatchObject({ percentage: 0.7 });
    expect(await bookorbitConnector.push(cred, match, { kind: 'progress', document: DOC,
      percentage: 0.6, timestamp: latest().updated_at }, http)).toEqual({ ok: true });
  } finally { clock.mockRestore(); }
});

it.each([0, 50])('does not promote an incomparable XPath delayed by %i seconds', async delay => {
  const f = await setup(5000);
  await pollMatched(f.db, 'elevenreader', f.http);
  const imported = latestProgress(f.db, f.id, DOC)!;
  writeDeviceProgress(f.db, { userId: f.id, document: DOC, deviceId: 'reader-a', device: 'reader-a',
    progress: '/body/DocFragment[2]/body/p[6]', percentage: 0.6, position: null,
    metadata: null, updatedAt: imported.updated_at });
  const current = latestProgress(f.db, f.id, DOC)!;
  writeDeviceProgress(f.db, { userId: f.id, document: DOC, deviceId: 'older', device: 'old',
    progress: '/body/DocFragment[2]/body/div[2]', percentage: 0.31, position: null,
    metadata: null, updatedAt: current.updated_at - delay });
  expect(latestProgress(f.db, f.id, DOC)).toEqual(current);
});
