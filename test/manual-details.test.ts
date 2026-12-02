import { beforeEach, describe, expect, it } from 'vitest';
import type { HttpTransport } from '../src/connectors/types.js';
import { documentInfo } from '../src/models/cover.js';
import { resetHardcoverThrottle } from '../src/models/hardcover-catalog.js';
import { DOC, makeTestApp, registerUser } from './helpers.js';

// Hardcover finds the book with its own details; the free cover sources find nothing.
const hardcover: HttpTransport = async (url) => {
  const hit = {
    id: '41398', slug: 'foundryside', title: 'Foundryside', author_names: ['Robert Jackson Bennett'],
    content_warnings: ['Violence'], description: 'A thief in Tevanne.', release_year: 2018,
    series_names: ['The Founders'], featured_series: { series: { id: 77 } }, featured_series_position: 1,
  };
  const body = url.includes('hardcover') ? { data: { search: { results: { hits: [{ document: hit }] } } } } : {};
  return { status: 200, text: async () => JSON.stringify(body), json: async () => body };
};

// The same, with Hardcover's page count.
const withPages: HttpTransport = async (url, init) => {
  if (!url.includes('hardcover')) return hardcover(url, init);
  const body = JSON.parse(await (await hardcover(url, init)).text());
  Object.assign(body.data.search.results.hits[0].document, { pages: 512 });
  return { status: 200, text: async () => JSON.stringify(body), json: async () => body };
};

beforeEach(() => resetHardcoverThrottle());

const progress = (document: string) => ({
  method: 'PUT',
  body: JSON.stringify({ document, progress: '/body/DocFragment[2]', percentage: 0.2, device: 'X4', device_id: 'x4',
    metadata: { title: 'Foundryside', authors: 'Robert Jackson Bennett' } }),
});
const COLUMNS = 'content_warnings, description, release_year, series, series_position, hc_series_id';

describe('book details set by hand', () => {
  it('stick over Hardcover lookups and clear back to them', async () => {
    const { app, db } = makeTestApp();
    const { username, headers } = await registerUser(app);
    await app.request('/syncs/progress', { ...progress(DOC), headers });
    const { id } = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
    const put = (body: unknown) => app.request(`/api/v1/documents/${DOC}/info`, { method: 'PUT', headers, body: JSON.stringify(body) });
    const row = () => db.prepare(`SELECT ${COLUMNS} FROM documents WHERE document = ?`).get(DOC);
    const enrich = () => documentInfo(db, id, DOC, hardcover, { HARDCOVER_API_KEY: 'k' }, { hardcover: true });

    await enrich();
    expect(row()).toEqual({ content_warnings: '["Violence"]', description: 'A thief in Tevanne.', release_year: 2018,
      series: 'The Founders', series_position: 1, hc_series_id: 77 });

    expect((await put({ release_year: 0 })).status).toBe(403);
    expect((await put({ release_year: '2018' })).status).toBe(403);
    expect((await put({ description: 'x'.repeat(6001) })).status).toBe(403);
    expect((await put({ series: '' })).status).toBe(403);
    expect((await put({ series_position: 2 })).status).toBe(403);  // a number needs its series
    expect((await put({ series: 'Tevanne', series_position: -1 })).status).toBe(403);

    const res = await put({ content_warnings: ['violence', 'Death'], description: ' Another one. ', release_year: 2020,
      series: 'Tevanne', series_position: 2.5 });
    expect(await res.json()).toMatchObject({ content_warnings: ['Violence', 'Death'], description: 'Another one.',
      release_year: 2020, series: 'Tevanne', series_position: 2.5 });
    // Hardcover's series id goes with the series it named.
    const set = { content_warnings: '["Violence","Death"]', description: 'Another one.', release_year: 2020,
      series: 'Tevanne', series_position: 2.5, hc_series_id: null };
    expect(row()).toEqual(set);

    // A lookup leaves them all alone.
    db.prepare('UPDATE documents SET hc_checked_at = NULL WHERE document = ?').run(DOC);
    await enrich();
    expect(row()).toEqual(set);

    // null hands one back; the others stay.
    await put({ series: null, description: null });
    await enrich();
    expect(row()).toEqual({ ...set, description: 'A thief in Tevanne.', series: 'The Founders', series_position: 1, hc_series_id: 77 });
  });

  it('keep a series set by hand together through a merge', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const OTHER = 'ffffffffffffffffffffffffffffffff';
    for (const document of [DOC, OTHER]) await app.request('/syncs/progress', { ...progress(document), headers });
    db.prepare('UPDATE documents SET series = ?, series_position = 1, hc_series_id = 77 WHERE document = ?').run('The Founders', DOC);
    await app.request(`/api/v1/documents/${OTHER}/info`, { method: 'PUT', headers, body: JSON.stringify({ series: 'Tevanne', series_position: 3 }) });

    const merge = await app.request('/api/v1/documents/merge', { method: 'POST', headers, body: JSON.stringify({ document: OTHER, into: DOC }) });
    expect(merge.status).toBe(200);
    expect(db.prepare('SELECT series, series_position, hc_series_id, series_manual FROM documents WHERE document = ?').get(DOC))
      .toEqual({ series: 'Tevanne', series_position: 3, hc_series_id: null, series_manual: 1 });
  });

  it('keep a detail cleared by hand cleared through a merge', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const OTHER = 'ffffffffffffffffffffffffffffffff';
    for (const document of [DOC, OTHER]) await app.request('/syncs/progress', { ...progress(document), headers });
    // No moods on purpose on the kept copy; Hardcover's on the other.
    await app.request(`/api/v1/documents/${DOC}/info`, { method: 'PUT', headers, body: JSON.stringify({ moods: [] }) });
    db.prepare('UPDATE documents SET moods = ? WHERE document = ?').run('["Funny"]', OTHER);

    await app.request('/api/v1/documents/merge', { method: 'POST', headers, body: JSON.stringify({ document: OTHER, into: DOC }) });
    expect(db.prepare('SELECT moods, moods_manual FROM documents WHERE document = ?').get(DOC)).toEqual({ moods: null, moods_manual: 1 });
  });

  it('keep a Hardcover match set by hand over lookups that find nothing or another book', async () => {
    const { app, db } = makeTestApp();
    const { username, headers } = await registerUser(app);
    await app.request('/syncs/progress', { ...progress(DOC), headers });
    const { id } = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
    const put = (body: unknown) => app.request(`/api/v1/documents/${DOC}/info`, { method: 'PUT', headers, body: JSON.stringify(body) });
    const row = () => db.prepare(`SELECT hc_id, hc_slug, hc_manual, ${COLUMNS} FROM documents WHERE document = ?`).get(DOC);
    const enrich = (http: HttpTransport) => documentInfo(db, id, DOC, http, { HARDCOVER_API_KEY: 'k' }, { hardcover: true });
    const again = () => db.prepare('UPDATE documents SET hc_checked_at = NULL WHERE document = ?').run(DOC);
    const nothing: HttpTransport = async () => ({ status: 200, text: async () => '{}', json: async () => ({}) });
    const none = { content_warnings: null, description: null, release_year: null, series: null, series_position: null, hc_series_id: null };

    expect((await put({ hardcover_slug: 'shift' })).status).toBe(403); // a slug needs its id
    expect((await put({ hardcover_id: 'abc' })).status).toBe(403);
    expect((await put({ hardcover_id: 12, hardcover_slug: 'Not A Slug' })).status).toBe(403);

    // The title search finds nothing (a translated edition): the match set by hand stays.
    expect((await put({ hardcover_id: 12345, hardcover_slug: 'shift' })).status).toBe(200);
    await enrich(nothing);
    expect(row()).toEqual({ hc_id: '12345', hc_slug: 'shift', hc_manual: 1, ...none });
    again();
    await enrich(nothing);
    expect(row()).toEqual({ hc_id: '12345', hc_slug: 'shift', hc_manual: 1, ...none });

    // The title search finds another book: the match stays and that book's details stay out.
    db.prepare('DELETE FROM catalog_cache').run(); // the miss above is cached
    again();
    await enrich(hardcover);
    expect(row()).toEqual({ hc_id: '12345', hc_slug: 'shift', hc_manual: 1, ...none });

    // The same book: its details go in.
    const found = { content_warnings: '["Violence"]', description: 'A thief in Tevanne.', release_year: 2018,
      series: 'The Founders', series_position: 1, hc_series_id: 77 };
    await put({ hardcover_id: '41398' });
    await enrich(hardcover);
    expect(row()).toEqual({ hc_id: '41398', hc_slug: null, hc_manual: 1, ...found });

    // null hands the match back to the lookup.
    await put({ hardcover_id: 12345 });
    await put({ hardcover_id: null });
    await enrich(hardcover);
    expect(row()).toEqual({ hc_id: '41398', hc_slug: 'foundryside', hc_manual: 0, ...found });
  });

  it('keep a Hardcover match set in the database when the lookup runs again', async () => {
    const { app, db } = makeTestApp();
    const { username, headers } = await registerUser(app);
    await app.request('/syncs/progress', { ...progress(DOC), headers });
    const { id } = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
    const nothing: HttpTransport = async () => ({ status: 200, text: async () => '{}', json: async () => ({}) });
    db.prepare("UPDATE documents SET hc_id = '12345', hc_slug = 'shift', hc_manual = 1, hc_checked_at = NULL WHERE document = ?").run(DOC);

    await documentInfo(db, id, DOC, nothing, { HARDCOVER_API_KEY: 'k' }, { hardcover: true });
    expect(db.prepare('SELECT hc_id, hc_slug FROM documents WHERE document = ?').get(DOC)).toEqual({ hc_id: '12345', hc_slug: 'shift' });
  });

  it('leave a Hardcover match set by hand while a lookup ran to the next lookup', async () => {
    const { app, db } = makeTestApp();
    const { username, headers } = await registerUser(app);
    await app.request('/syncs/progress', { ...progress(DOC), headers });
    const { id } = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
    // The match is set while Hardcover is answering.
    const racing: HttpTransport = async (url, init) => {
      if (url.includes('hardcover')) {
        await app.request(`/api/v1/documents/${DOC}/info`, { method: 'PUT', headers, body: JSON.stringify({ hardcover_id: 12345 }) });
      }
      return withPages(url, init);
    };

    await documentInfo(db, id, DOC, racing, { HARDCOVER_API_KEY: 'k' }, { hardcover: true });
    // The other book's page count stays out too.
    expect(db.prepare('SELECT hc_id, hc_manual, content_warnings, hc_checked_at, page_count, cover_url FROM documents WHERE document = ?').get(DOC))
      .toEqual({ hc_id: '12345', hc_manual: 1, content_warnings: null, hc_checked_at: null, page_count: null, cover_url: null });
  });

  it("keep another document's Hardcover page count from a book matched by hand", async () => {
    const { app, db } = makeTestApp();
    const { username, headers } = await registerUser(app);
    const OTHER = 'ffffffffffffffffffffffffffffffff';
    for (const document of [DOC, OTHER]) await app.request('/syncs/progress', { ...progress(document), headers });
    const { id } = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
    await app.request(`/api/v1/documents/${OTHER}/info`, { method: 'PUT', headers, body: JSON.stringify({ hardcover_id: 12345 }) });
    const enrich = (document: string) => documentInfo(db, id, document, withPages, { HARDCOVER_API_KEY: 'k' }, { hardcover: true });

    await enrich(DOC); // matched by the title search, with Hardcover's page count (and no cover, so the free sources are asked)
    await enrich(OTHER); // same title, matched by hand to another book
    expect(db.prepare('SELECT document, hc_id, page_count, cover_url FROM documents ORDER BY document').all()).toEqual([
      { document: DOC, hc_id: '41398', page_count: 512, cover_url: null },
      { document: OTHER, hc_id: '12345', page_count: null, cover_url: null },
    ]);
  });

  it('look a book up again when a merge brings a Hardcover match set by hand', async () => {
    const { app, db } = makeTestApp();
    const { username, headers } = await registerUser(app);
    const OTHER = 'ffffffffffffffffffffffffffffffff';
    for (const document of [DOC, OTHER]) await app.request('/syncs/progress', { ...progress(document), headers });
    const { id } = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
    await documentInfo(db, id, DOC, hardcover, { HARDCOVER_API_KEY: 'k' }, { hardcover: true });
    await app.request(`/api/v1/documents/${OTHER}/info`, { method: 'PUT', headers, body: JSON.stringify({ hardcover_id: 12345, hardcover_slug: 'shift' }) });

    await app.request('/api/v1/documents/merge', { method: 'POST', headers, body: JSON.stringify({ document: OTHER, into: DOC }) });
    expect(db.prepare('SELECT hc_id, hc_slug, hc_manual, hc_checked_at FROM documents WHERE document = ?').get(DOC))
      .toEqual({ hc_id: '12345', hc_slug: 'shift', hc_manual: 1, hc_checked_at: null });
  });
});
