import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { clearBookFusionEpubCache } from '../src/connectors/bookfusion-epub.js';
import { pollConnector } from '../src/connectors/fanin.js';
import { drainQueue } from '../src/connectors/runner.js';
import { saveMatch, upsertAccount } from '../src/connectors/store.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import type { HttpTransport } from '../src/connectors/types.js';
import { archive, DOC, makeTestApp, registerUser } from './helpers.js';

beforeEach(() => { process.env.TOKEN_ENC_KEY = 'c'.repeat(64); resetEncryptionKeyCache(); clearBookFusionEpubCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); });

const EPUB = archive({
  'META-INF/container.xml': '<container><rootfiles><rootfile full-path="p.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
  'p.opf': '<package><manifest><item id="a" href="1.xhtml"/><item id="b" href="2.xhtml"/><item id="c" href="%zz.xhtml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/><itemref idref="c"/></spine></package>',
  '1.xhtml': `<html><head/><body><p>${'x'.repeat(5000)}</p></body></html>`,
  '2.xhtml': '<html><head/><body><p>First para</p><p id="two">Second para</p><p>Third para</p></body></html>',
});
const SECOND = '/body/DocFragment[2]/body/p[2]/text()[1].0';
const THIRD = '/body/DocFragment[2]/body/p[3]/text()[1].0';
const CFI_SECOND = 'epubcfi(/4/4!/4/4[two]/1:0)'; // as a web reader writes it, with an id
const CFI_THIRD = 'epubcfi(/4/4!/4/6/1:0)';
const idOf = (xpath: string) => createHash('sha256').update(xpath).digest('hex').slice(0, 16);

interface Remote { id: number; cfi: string; title: string; bookFileId: number | null; updatedAt: string; deleted?: boolean }

/** BookOrbit's rules: deletes are soft, and adding a place again restores the deleted row with a new date. */
const LATER = '2099-01-01T00:00:00Z';
async function fixture() {
  const remote: Remote[] = [];
  const calls: string[] = [];
  const state = { fail: null as null | ((method: string, url: string) => number | undefined), before: null as null | (() => Promise<unknown>), serve: 200 };
  const http: HttpTransport = async (url, init) => {
    const path = url.split('/api/v1')[1];
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const reply = (status: number, value: unknown = null) => ({ status, json: async () => value, text: async () => JSON.stringify(value) });
    if (path.includes('/bookmarks')) {
      calls.push(`${init.method} ${path}`);
      const failed = state.fail?.(init.method!, path);
      if (failed) return reply(failed);
    }
    if (path === '/books/files/71/progress') return reply(200, { percentage: 0, updatedAt: null });
    if (path === '/books/files/71/serve') return { ...reply(state.serve), body: new Response(new Uint8Array(EPUB)).body } as never;
    if (path.endsWith('/annotations')) return reply(200, []);
    if (path === '/books/12/bookmarks' && init.method === 'GET') {
      const rows = remote.filter((b) => !b.deleted).map((b) => ({ ...b }));
      await state.before?.();
      return reply(200, rows);
    }
    if (path === '/books/12/bookmarks') {
      let row = remote.find((b) => b.cfi === body.cfi);
      if (row?.deleted) Object.assign(row, { deleted: false, title: body.title, updatedAt: LATER });
      if (!row) { row = add(body.cfi, body.title); }
      return reply(201, row);
    }
    const row = remote.find((b) => path === `/books/12/bookmarks/${b.id}` && !b.deleted);
    if (!row) return reply(404);
    if (init.method === 'DELETE') { row.deleted = true; return reply(204); }
    Object.assign(row, body);
    return reply(200, row);
  };
  function add(cfi: string, title: string, updatedAt = '2020-01-01T00:00:00Z'): Remote {
    const row = { id: remote.length + 1, cfi, title, bookFileId: 71, updatedAt };
    remote.push(row);
    return row;
  }
  const { app, db } = makeTestApp({}, { connectorTransport: http });
  const { username, headers } = await registerUser(app);
  const { id: user } = db.prepare('SELECT id FROM users WHERE username=?').get(username) as { id: number };
  upsertAccount(db, user, 'bookorbit', { server: 'bookmarks.test', apiKey: `key-${user}` }, null);
  saveMatch(db, user, 'bookorbit', DOC, { externalId: '12', externalEdition: '71', confidence: 1 }, 'manual');
  const put = (...items: object[]) => app.request(`/api/v1/bookmarks/${DOC}`, { method: 'PUT', headers, body: JSON.stringify({ items }) });
  return {
    db, user, http, remote, calls, state, add, put,
    pull: async () => {
      await pollConnector(db, user, 'bookorbit', http, { document: DOC, throwOnError: true });
      await drainQueue(db, http);
    },
    drain: () => drainQueue(db, http),
    error: () => (db.prepare("SELECT last_error FROM connector_queue WHERE kind = 'bookmark'").get() as any)?.last_error,
    list: async () => (await (await app.request(`/api/v1/bookmarks/${DOC}?cursor=0`, { headers })).json()).items as any[],
    live: () => remote.filter((b) => !b.deleted).map((b) => [b.cfi, b.title]),
  };
}
const mark = (xpath: string, extra: object = {}) => ({ id: idOf(xpath), xpath, percentage: 0.5, summary: 'Page text', ...extra });

it('sends a reader bookmark once, and its label and deletion later', async () => {
  const f = await fixture();
  await f.put(mark(SECOND));
  await f.drain();
  expect(f.live()).toEqual([['epubcfi(/4/4!/4/4/1:0)', 'Page text']]);
  await f.pull();
  expect(f.remote).toHaveLength(1);
  await f.put(mark(SECOND, { name: 'Good bit' }));
  await f.drain();
  expect(f.live()).toEqual([['epubcfi(/4/4!/4/4/1:0)', 'Good bit']]);
  await f.put({ id: idOf(SECOND), deleted: 1 });
  await f.drain();
  expect(f.live()).toEqual([]);
  await f.pull();
  expect(await f.list()).toMatchObject([{ deleted: 1 }]);
});

it('imports a BookOrbit bookmark so a CrossPoint reader accepts it and opens the exact place', async () => {
  const f = await fixture();
  f.add(CFI_SECOND, 'Chapter 2');
  await f.pull();
  const [item] = await f.list();
  expect(item).toMatchObject({ id: idOf(item.xpath), xpath: SECOND, summary: 'Chapter 2', name: '', si: 1, vo: 10, deleted: 0 });
  // Chapter 1 is nearly the whole book by size, as the reader counts it.
  expect(item.percentage).toBeGreaterThan(0.95);
  await f.pull();
  await f.drain();
  expect(f.remote).toHaveLength(1);
  expect(f.calls.every((c) => c.startsWith('GET'))).toBe(true);
});

it('keeps a bookmark deleted in BookOrbit deleted on both sides', async () => {
  const f = await fixture();
  await f.put(mark(SECOND));
  await f.drain();
  f.remote[0].deleted = true;
  await f.pull();
  expect(await f.list()).toMatchObject([{ deleted: 1 }]);
  await f.pull();
  await f.drain();
  expect(f.live()).toEqual([]);
});

it('brings a bookmark back when either side adds it again, even though it was deleted', async () => {
  const f = await fixture();
  const row = f.add(CFI_SECOND, 'Mine');
  await f.pull();
  row.deleted = true;
  await f.pull();
  Object.assign(row, { deleted: false, updatedAt: LATER });
  await f.pull();
  expect(await f.list()).toMatchObject([{ deleted: 0 }]);
  await f.put({ id: idOf(SECOND), deleted: 1 });
  await f.drain();
  expect(f.live()).toEqual([]);
  await f.put(mark(SECOND));
  await f.drain();
  expect(f.live()).toHaveLength(1);
  expect(await f.list()).toMatchObject([{ deleted: 0 }]);
});

it('links the same place on both sides instead of adding it twice, KOReader ids included', async () => {
  const f = await fixture();
  f.add(CFI_SECOND, 'Theirs');
  await f.put({ ...mark('/body/DocFragment[2]/body/p[2]'), id: 'ko-1234' });
  await f.drain();
  expect(f.live()).toEqual([[CFI_SECOND, 'Theirs']]);
  expect(await f.list()).toHaveLength(1);
});

it('does not import what was deleted here before the first sync, unless BookOrbit has a newer one', async () => {
  const f = await fixture();
  await f.put(mark(SECOND), mark(THIRD));
  await f.put({ id: idOf(SECOND), deleted: 1 }, { id: idOf(THIRD), deleted: 1 });
  f.add(CFI_SECOND, 'Old');
  f.add(CFI_THIRD, 'New', LATER);
  await f.pull();
  expect((await f.list()).map((b) => [b.xpath, b.deleted])).toEqual([[SECOND, 1], [THIRD, 0]]);
  expect(f.live()).toHaveLength(2);
});

it('takes over a title changed in BookOrbit, cut to what readers accept', async () => {
  const f = await fixture();
  await f.put(mark(SECOND));
  await f.drain();
  f.remote[0].title = 'ä'.repeat(63) + '😀😀';
  await f.pull();
  expect(await f.list()).toMatchObject([{ name: 'ä'.repeat(63) }]);
  f.calls.length = 0;
  await f.pull();
  expect(f.calls).toEqual(['GET /books/12/bookmarks']);
});

it('deletes nothing when the list fails or is not a list', async () => {
  const f = await fixture();
  await f.put(mark(SECOND));
  await f.drain();
  for (const status of [500, 404, 200]) {
    f.state.fail = (method) => (method === 'GET' ? status : undefined);
    await f.pull();
    expect(f.error()).toMatch(/BookOrbit/);
  }
  expect(await f.list()).toMatchObject([{ deleted: 0 }]);
});

it('keeps what it finished when a later request fails, and retries the rest', async () => {
  const f = await fixture();
  let posts = 0;
  f.state.fail = (method) => (method === 'POST' && ++posts === 2 ? 503 : undefined);
  await f.put(mark(SECOND), mark(THIRD));
  await f.drain();
  expect(f.live()).toHaveLength(1);
  f.remote[0].deleted = true;
  await f.pull();
  expect(f.live()).toHaveLength(1);
  expect((await f.list()).filter((b) => b.deleted)).toHaveLength(1);
});

it('retries a deletion BookOrbit refused, and never imports it in between', async () => {
  const f = await fixture();
  await f.put(mark(SECOND));
  await f.drain();
  f.state.fail = (method) => (method === 'DELETE' ? 503 : undefined);
  await f.put({ id: idOf(SECOND), deleted: 1 });
  await f.drain();
  await f.pull();
  expect(f.error()).toContain('503');
  expect(await f.list()).toMatchObject([{ deleted: 1 }]);
  f.state.fail = null;
  await f.pull();
  expect(f.live()).toEqual([]);
});

it('does not bring a deleted bookmark back through a second one at the same place', async () => {
  const f = await fixture();
  await f.put(mark(SECOND));
  await f.drain();
  f.add(CFI_SECOND, 'Same place, other spelling');
  await f.pull();
  await f.put({ id: idOf(SECOND), deleted: 1 });
  await f.drain();
  await f.pull();
  expect(await f.list()).toMatchObject([{ deleted: 1 }]);
});

it('keeps two reader bookmarks at one place', async () => {
  const f = await fixture();
  await f.put(mark(SECOND), { ...mark('/body/DocFragment[2]/body/p[2]/text().0'), id: 'ko-1234' });
  await f.drain();
  await f.pull();
  expect((await f.list()).map((b) => b.deleted)).toEqual([0, 0]);
  // BookOrbit has one for both: it stays until the second one is deleted too.
  const deleted = async () => Object.fromEntries((await f.list()).map((b) => [b.id, b.deleted]));
  await f.put({ id: idOf(SECOND), deleted: 1 });
  await f.drain();
  await f.pull();
  expect(await deleted()).toEqual({ [idOf(SECOND)]: 1, 'ko-1234': 0 });
  expect(f.live()).toHaveLength(1);
  await f.put({ id: 'ko-1234', deleted: 1 });
  await f.drain();
  expect(f.live()).toEqual([]);
});

it('still pulls the position when the bookmarks fail', async () => {
  const f = await fixture();
  f.state.serve = 500;
  f.add(CFI_SECOND, 'Theirs');
  await f.pull();
  expect(f.error()).toContain('download failed');
  f.state.serve = 200;
  await f.pull();
  expect(await f.list()).toHaveLength(1);
});

it('drops the result when the book is unlinked during the request', async () => {
  const f = await fixture();
  f.add(CFI_SECOND, 'Theirs');
  f.state.before = async () => { f.db.prepare('DELETE FROM connector_matches').run(); };
  await f.pull();
  expect(await f.list()).toEqual([]);
});

it('skips places it cannot resolve without blocking the others', async () => {
  const f = await fixture();
  f.add('epubcfi(/4/4!/4/40/1:0)', 'Gone');
  f.add(CFI_THIRD, 'Other edition').bookFileId = 99;
  f.add(CFI_SECOND, 'Fine');
  await f.put(mark('/body/DocFragment[9]/body/p[1]'));
  await f.drain();
  expect((await f.list()).filter((b) => b.summary === 'Fine')).toHaveLength(1);
  expect(await f.list()).toHaveLength(2);
  expect(f.calls.some((c) => c.startsWith('POST'))).toBe(false);
});

it('sends bookmarks again to a different book, and keeps links when the same one is confirmed', async () => {
  const f = await fixture();
  await f.put(mark(SECOND));
  await f.drain();
  const snapshot = () => (f.db.prepare('SELECT snapshot FROM connector_matches').get() as { snapshot: string | null }).snapshot;
  saveMatch(f.db, f.user, 'bookorbit', DOC, { externalId: '12', externalEdition: '71', confidence: 1 }, 'manual');
  expect(snapshot()).toContain(idOf(SECOND));
  saveMatch(f.db, f.user, 'bookorbit', DOC, { externalId: '13', externalEdition: '72', confidence: 1 }, 'manual');
  expect(snapshot()).toBeNull();
});
