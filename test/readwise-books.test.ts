import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { backfillConnector } from '../src/connectors/fanout.js';
import { drainQueue } from '../src/connectors/runner.js';
import { decryptCredential, getAccount, getMatch, saveMatch, setAccountStatus, setConnectorOptions, upsertAccount } from '../src/connectors/store.js';
import { buildZip } from '../src/kindle-zip.js';
import { READWISE_IDS } from '../src/connectors/registry.js';
import { readwiseBooksConnector } from '../src/connectors/readwise-books.js';
import type { HttpTransport } from '../src/connectors/types.js';

const LINKED = 1_790_000_000;
const MIN = 60;
const iso = (s: number) => new Date(s * 1000).toISOString();
const setNow = (s: number) => vi.setSystemTime(s * 1000);

beforeEach(() => {
  process.env.TOKEN_ENC_KEY = 'c'.repeat(64);
  resetEncryptionKeyCache();
  vi.useFakeTimers({ toFake: ['Date'] });
  setNow(LINKED);
});
afterEach(() => {
  delete process.env.TOKEN_ENC_KEY;
  resetEncryptionKeyCache();
  vi.useRealTimers();
});

// Chapter 1 has 100 words and chapter 2 has 300, so Readwise has chapter 2 start at 25%.
const EPUB = buildZip(([
  ['META-INF/container.xml', '<container><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>'],
  ['c.opf', '<package><manifest><item id="a" href="a.xhtml"/><item id="b" href="b.xhtml"/></manifest>'
    + '<spine><itemref idref="a"/><itemref idref="b"/></spine></package>'],
  ...[['a.xhtml', 100], ['b.xhtml', 300]].map(([name, words]) => [name, '<html xmlns="http://www.w3.org/1999/xhtml"><body>'
    + ['ab ', 'cd '].map((w) => `<p>${w.repeat(Number(words) / 2)}</p>`).join('') + '</body></html>']),
] as [string, string][]).map(([name, data]) => ({ name, data: Buffer.from(data) })));
let tokens = 0;

/** A Readwise Books account in memory. Like the real one, it stores whatever it is sent. */
async function fixture(books: any[] = [{ id: 7, title: 'Dawn', author: 'Octavia E. Butler', status: 'currently_reading' }]) {
  const sessions: any[] = [];
  const calls: string[] = [];
  const state = { status: 200, loseReply: false, reader: 0, picked: false, page: 1000 };
  const http: HttpTransport = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace('/books/api/v1', '');
    calls.push(`${init.method} ${path}`);
    const reply = (body: unknown, status = 200) => ({ status, json: async () => structuredClone(body), text: async () => JSON.stringify(body) });
    if (u.hostname.endsWith('.amazonaws.com')) {
      return { status: 200, json: async () => null, text: async () => '', body: new Blob([new Uint8Array(EPUB)]).stream() };
    }
    if (path.startsWith('/api/v3/')) { // Readwise Reader; 0: it doesn't have the book
      const doc = { id: 'r1', title: 'Dawn', author: 'Octavia E. Butler', category: 'epub', raw_source_url: 'https://b.s3.amazonaws.com/d.epub' };
      // 'r2': an edition the user picked, with another title
      const id = u.searchParams.get('id');
      return reply({ results: !state.reader ? [] : id === 'r2' ? [{ ...doc, id }] : state.picked ? [{ ...doc, title: 'Lilith' }] : [doc] }, state.reader || 200);
    }
    if (state.status !== 200) return reply({}, state.status);
    const items = init.body ? JSON.parse(init.body).items : [];
    if (path === '/books' && init.method === 'GET') return reply({ results: books, next: null });
    if (path === '/books') {
      books.push({ id: 100 + books.length, ...items[0].product, status: 'want_to_read' });
      return reply({ results: [{ status: 'created', book_id: books.at(-1).id, error: null }] });
    }
    if (init.method === 'GET') {
      const id = Number(u.searchParams.get('book_ids'));
      const from = Number(u.searchParams.get('from'));
      u.searchParams.set('from', String(from + state.page));
      const all = sessions.filter((s) => s.book_id === id).reverse();
      return reply({ results: all.slice(from, from + state.page), next: from + state.page < all.length ? u.href : null });
    }
    for (const s of items) {
      const span = (Date.parse(s.ended_at) - Date.parse(s.started_at)) / 1000;
      sessions.push({ ...s, total_time_seconds: span - s.paused_seconds });
    }
    if (state.loseReply) { state.loseReply = false; throw new Error('timeout'); }
    return reply({ results: items.map(() => ({ status: 'created', session_id: 1, error: null })) });
  };
  const { app, db } = makeTestApp({}, { connectorTransport: http });
  const user = await registerUser(app);
  const id = (db.prepare('SELECT id FROM users WHERE username = ?').get(user.username) as { id: number }).id;
  upsertAccount(db, id, 'readwise-books', { token: `t${++tokens}` }, null, LINKED);
  db.prepare('INSERT INTO documents (user_id, document, title, author, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, DOC, 'Dawn', 'Octavia E. Butler', LINKED);
  const at = (percentage: number, time: number) => db.prepare(
    "INSERT INTO progress_log (user_id, document, device_id, percentage, at) VALUES (?, ?, 'r', ?, ?)").run(id, DOC, percentage, time);
  /** The reader syncs a place in the book, with its own percentage for it. */
  const place = async (progress: string, percentage: number, minute: number) => {
    setNow(LINKED + minute * MIN);
    const res = await app.request('/syncs/progress', { method: 'PUT', headers: user.headers,
      body: JSON.stringify({ document: DOC, progress, percentage, device: 'X4', device_id: 'r' }) });
    expect(res.status).toBe(200);
  };
  /** Upload sessions as [start, end, seconds read], minutes after linking. */
  const upload = async (...items: [number, number, number?][]) => {
    const res = await app.request('/api/v1/stats/sessions', {
      method: 'PUT', headers: user.headers,
      body: JSON.stringify({ device_id: 'r', items: items.map(([from, to, read = to - from]) => ({
        session_id: `s${from}`.replace('-', 'm').replace('.', '_'), document: DOC, started_at: LINKED + from * MIN,
        ended_at: LINKED + to * MIN, seconds: read * MIN, utc_offset_minutes: 0 })) }),
    });
    expect(res.status).toBe(200);
  };
  /** Let the worker run at a time, in minutes after linking. */
  const drain = async (minute: number) => {
    setNow(LINKED + minute * MIN);
    await drainQueue(db, http, 50, LINKED + minute * MIN);
  };
  const koreader = async (...timers: [number, number, number][]) => {
    const pages = timers.map(([minute, duration, page]) => ({
      start_time: LINKED + minute * MIN, duration, page, total_pages: 100,
    }));
    const res = await app.request('/api/v1/stats/koreader', {
      method: 'POST', headers: user.headers,
      body: JSON.stringify({ version: 1, timezone: 'UTC', book: { md5: DOC, title: 'Dawn', authors: 'Octavia E. Butler' }, pages }),
    });
    expect(res.status).toBe(200);
  };
  const queue = () => db.prepare("SELECT status, last_error FROM connector_queue WHERE connector_id = 'readwise-books'").get() as
    { status: string; last_error: string | null } | undefined;
  return { app, db, id, headers: user.headers, books, sessions, calls, state, http, at, place, upload, koreader, drain, queue };
}

describe('Readwise Books sessions', () => {
  it('sends KOReader through the same queue and counts overlapping page timers once', async () => {
    const f = await fixture();
    setNow(LINKED + 40 * MIN);
    await f.koreader([10, 120, 10], [11, 120, 11], [15, 60, 12]);
    expect(f.queue()?.status).toBe('pending');
    expect(f.calls).toEqual([]);
    await f.drain(50);
    expect(f.sessions).toEqual([]);
    f.state.loseReply = true;
    await f.drain(56);
    expect(f.sessions).toEqual([expect.objectContaining({
      book_id: 7, started_at: iso(LINKED + 10 * MIN), ended_at: iso(LINKED + 16 * MIN),
      paused_seconds: 120, percent_at_start: 0.1, percent_at_end: 0.12, publish_to_feed: false,
    })]);
    await f.drain(90);
    await f.koreader([10, 120, 10], [11, 120, 11], [15, 60, 12]);
    await f.drain(110);
    expect(backfillConnector(f.db, f.id, 'readwise-books')).toBe(1);
    await f.drain(120);
    expect(f.calls.filter(c => c === 'POST /sessions')).toHaveLength(1);
  });

  it('excludes KOReader groups starting before or at opt-in, including a group spanning it', async () => {
    const f = await fixture([]);
    setNow(LINKED + 60 * MIN);
    await f.koreader([-30, 180, 1], [-1, 120, 2], [2, 60, 3], [30, 30, 4]);
    await f.drain(90);
    expect(f.calls).toEqual([]);
    expect(backfillConnector(f.db, f.id, 'readwise-books')).toBe(0);
    const g = await fixture();
    setNow(LINKED + 30 * MIN);
    await g.koreader([0, 120, 1]);
    expect(g.queue()).toBeUndefined();
  });

  it('shares one book and one delivery for overlapping firmware and KOReader reading', async () => {
    const f = await fixture([]);
    setNow(LINKED + 60 * MIN);
    setConnectorOptions(f.db, f.id, 'readwise-books', { feed: true });
    await f.upload([10, 15]);
    await f.koreader([10, 300, 10], [18, 60, 11], [40, 120, 15]);
    await f.drain(80);
    expect(f.calls.filter(c => c === 'POST /books')).toHaveLength(1);
    expect(f.sessions.map(s => s.publish_to_feed)).toEqual([true, true]);
    expect(f.sessions.map(s => [s.book_id, s.total_time_seconds, s.paused_seconds])).toEqual([
      [100, 360, 180], [100, 120, 0],
    ]);
  });

  it('orders remaining spans after trimming against Books', async () => {
    const f = await fixture();
    f.sessions.push({ book_id: 7, started_at: iso(LINKED + 20 * MIN), ended_at: iso(LINKED + 25 * MIN), total_time_seconds: 300 });
    setNow(LINKED + 40 * MIN);
    await f.upload([10, 30]);
    await f.koreader([15, 300, 1]);
    await f.drain(60);
    expect(f.sessions.slice(1)).toMatchObject([{ started_at: iso(LINKED + 15 * MIN), paused_seconds: 300, total_time_seconds: 600 }]);
  });

  it('counts measured pages inside a paused firmware span', async () => {
    const f = await fixture();
    setNow(LINKED + 40 * MIN);
    await f.upload([9, 20, 2]);
    await f.koreader([10, 120, 1], [17, 120, 2]);
    await f.drain(60);
    expect(f.sessions).toMatchObject([{ total_time_seconds: 240, paused_seconds: 420 }]);
  });

  it('keeps disjoint page and firmware time inside a longer paused span', async () => {
    const f = await fixture();
    setNow(LINKED + 50 * MIN);
    await f.upload([9, 40, 2], [30, 40, 2]);
    await f.koreader([10, 120, 1]);
    await f.drain(70);
    expect(f.sessions).toMatchObject([{ total_time_seconds: 240 }]);
  });

  it('weights overlapping reading only once when estimating progress', async () => {
    const f = await fixture();
    setNow(LINKED + 60 * MIN);
    await f.upload([1, 11], [41, 51]);
    await f.koreader([1, 120, 1]);
    f.db.exec('DELETE FROM progress_log');
    f.at(0, LINKED);
    f.at(1, LINKED + 60 * MIN);
    await f.drain(80);
    expect(f.sessions).toMatchObject([{ percent_at_end: 0.5 }, { percent_at_start: 0.5 }]);
  });

  it('keeps KOReader reading on both sides of a session already in Books', async () => {
    const f = await fixture();
    f.sessions.push({ book_id: 7, started_at: iso(LINKED + 14 * MIN), ended_at: iso(LINKED + 16 * MIN), total_time_seconds: 120 });
    setNow(LINKED + 30 * MIN);
    await f.koreader([10, 120, 1], [18, 120, 2]);
    await f.drain(50);
    expect(f.sessions.slice(1)).toMatchObject([{ started_at: iso(LINKED + 10 * MIN), total_time_seconds: 240 }]);
  });

  it('respects the Books switch and manual match on KOReader uploads', async () => {
    const f = await fixture();
    setNow(LINKED + 20 * MIN);
    f.db.exec("UPDATE connector_accounts SET enabled=0");
    await f.koreader([1, 120, 1]);
    expect(f.queue()).toBeUndefined();
    f.db.exec("UPDATE connector_accounts SET enabled=1");
    saveMatch(f.db, f.id, 'readwise-books', DOC, { externalId: '9', confidence: 1 }, 'manual');
    await f.koreader([1, 120, 1], [16, 120, 2]);
    await f.drain(40);
    expect(f.sessions.map(s => s.book_id)).toEqual([9, 9]);
  });

  it('records a session with its places in the book, off the feed', async () => {
    const f = await fixture();
    f.at(0.2, LINKED);
    f.at(0.3, LINKED + 41 * MIN);
    setNow(LINKED + 41 * MIN);
    await f.upload([10, 40, 25]);
    await f.drain(50);
    expect(f.calls).toEqual([]); // the reader may still go on
    await f.drain(57);
    expect(f.sessions).toEqual([expect.objectContaining({
      book_id: 7, format: 'ebook', started_at: iso(LINKED + 10 * MIN), ended_at: iso(LINKED + 40 * MIN),
      paused_seconds: 5 * MIN, percent_at_start: 0.2, percent_at_end: 0.3, publish_to_feed: false })]);
    expect(f.queue()).toMatchObject({ status: 'done', last_error: null });
  });

  it('closes short breaks and leaves out reading under a minute', async () => {
    const f = await fixture();
    f.at(0.2, LINKED);
    setNow(LINKED + 100 * MIN);
    await f.upload([10, 20], [25, 35], [60, 60.5], [80, 90]);
    await f.drain(120);
    expect(f.sessions.map((s) => [s.started_at, s.ended_at, s.paused_seconds])).toEqual([
      [iso(LINKED + 10 * MIN), iso(LINKED + 35 * MIN), 5 * MIN],
      [iso(LINKED + 80 * MIN), iso(LINKED + 90 * MIN), 0],
    ]);
  });

  it('shares out the progress of sessions read offline', async () => {
    const f = await fixture();
    f.at(0.1, LINKED);
    f.at(0.5, LINKED + 300 * MIN);
    setNow(LINKED + 300 * MIN);
    await f.upload([10, 40], [100, 110]);
    await f.drain(320);
    expect(f.sessions.map((s) => [s.percent_at_start, s.percent_at_end].map((p) => Math.round(p * 100)))).toEqual([[10, 40], [40, 50]]);
  });

  it('shares out progress by the time read, without pauses', async () => {
    const f = await fixture();
    f.at(0.1, LINKED);
    f.at(0.5, LINKED + 100 * MIN);
    setNow(LINKED + 100 * MIN);
    await f.upload([0, 40, 10], [60, 90, 30]);
    await f.drain(116);
    expect(f.sessions.map((s) => s.percent_at_end)).toEqual([expect.closeTo(0.2, 5), expect.closeTo(0.5, 5)]);
  });

  it('ignores an empty session from the Readwise app', async () => {
    const f = await fixture();
    f.sessions.push({ book_id: 7, started_at: iso(LINKED + 10 * MIN), ended_at: iso(LINKED + 19 * MIN), total_time_seconds: 0 });
    f.at(0.2, LINKED);
    setNow(LINKED + 40 * MIN);
    await f.upload([5, 35]);
    await f.drain(56);
    expect(f.sessions.slice(1)).toEqual([expect.objectContaining({ started_at: iso(LINKED + 5 * MIN), total_time_seconds: 30 * MIN })]);
  });

  it('keeps the device percentages when only the end has a known place', async () => {
    const f = await fixture();
    f.state.reader = 200;
    await f.place('/body/DocFragment[2]/body/p[1]/text().0', 0.8, 15);
    await f.koreader([10, 120, 50], [12, 120, 80]);
    await f.drain(40);
    expect(f.sessions).toMatchObject([{ percent_at_start: 0.5, percent_at_end: 0.8 }]);
  });

  it('never records a session twice, also after a lost reply', async () => {
    const f = await fixture();
    f.at(0.2, LINKED);
    setNow(LINKED + 40 * MIN);
    await f.upload([10, 40]);
    f.state.loseReply = true;
    await f.drain(60);
    expect(f.queue()).toMatchObject({ status: 'pending' });
    await f.drain(70);
    expect(f.queue()).toMatchObject({ status: 'done' });
    await f.upload([10, 40]);
    await f.drain(90);
    expect(backfillConnector(f.db, f.id, 'readwise-books')).toBe(1);
    await f.drain(90); // Sync now does not wait for reading long over
    expect(f.queue()).toMatchObject({ status: 'done' });
    expect(f.sessions).toHaveLength(1);
  });

  it('records only the rest of a session that went on after it was sent', async () => {
    const f = await fixture();
    f.at(0.2, LINKED);
    setNow(LINKED + 20 * MIN);
    await f.upload([10, 20]);
    await f.drain(40);
    setNow(LINKED + 100 * MIN);
    await f.upload([10, 100]);
    await f.drain(120);
    expect(f.sessions.map((s) => [s.started_at, s.ended_at])).toEqual([
      [iso(LINKED + 10 * MIN), iso(LINKED + 20 * MIN)],
      [iso(LINKED + 20 * MIN), iso(LINKED + 100 * MIN)],
    ]);
  });

  it('credits shared KOReader time once when a delivered firmware session grows', async () => {
    const f = await fixture();
    setNow(LINKED + 40 * MIN);
    await f.upload([10, 40, 10]);
    await f.koreader([9, 600, 1]);
    await f.drain(60);
    expect(f.sessions.map(s => s.total_time_seconds / MIN)).toEqual([11]);

    await f.upload([10, 50, 15]);
    await f.drain(80);
    expect(f.sessions.map(s => s.total_time_seconds / MIN)).toEqual([11, 5]);
    expect(f.sessions[1].started_at).toBe(iso(LINKED + 40 * MIN));
    backfillConnector(f.db, f.id, 'readwise-books');
    await f.drain(100);
    expect(f.sessions).toHaveLength(2);
  });

  it('counts the rest exactly when the sent part was merged with an earlier session', async () => {
    const f = await fixture();
    f.at(0.2, LINKED);
    setNow(LINKED + 35 * MIN);
    await f.upload([10, 20], [25, 35]);
    await f.drain(55);
    setNow(LINKED + 65 * MIN);
    await f.upload([25, 65, 30]);
    await f.drain(90);
    expect(f.sessions.map((s) => s.total_time_seconds / MIN)).toEqual([20, 20]);
  });

  it('uses an exact-start Reader position despite older percentage-only progress', async () => {
    const f = await fixture();
    f.state.reader = 200;
    f.at(0.3, LINKED);
    await f.place('/body/DocFragment[2]/body/p[1]/text().0', 0.8, 10);
    setNow(LINKED + 40 * MIN);
    await f.upload([10, 40]);
    await f.drain(60);
    expect(f.sessions).toMatchObject([{ percent_at_start: expect.closeTo(0.25, 2), percent_at_end: expect.closeTo(0.25, 2) }]);
  });

  it('uses Reader positions around KOReader page turns without an XPath', async () => {
    const f = await fixture();
    f.state.reader = 200;
    await f.place('/body/DocFragment[2]/body/p[1]/text().0', 0.8, 5);
    await f.place('/body/DocFragment[2]/body/p[2]/text().0', 0.9, 41);
    await f.koreader([10, 600, 81], [20, 600, 85], [30, 600, 89]);
    await f.drain(60);
    expect(f.sessions).toMatchObject([{ percent_at_start: expect.closeTo(0.25, 2), percent_at_end: expect.closeTo(0.625, 2) }]);
  });

  it.each([
    ['in Reader', 200, [0.25, 0.625]],
    ['Reader refuses to show', 403, [0.8, 0.9]],
  ])("uses Readwise's percentages for a book %s", async (_name, status, percentages) => {
    const f = await fixture();
    f.state.reader = status;
    await f.place('/body/DocFragment[2]/body/p[1]/text().0', 0.8, 5);
    await f.place('/body/DocFragment[2]/body/p[2]/text().0', 0.9, 41);
    await f.upload([10, 40]);
    await f.drain(57);
    expect([f.sessions[0].percent_at_start, f.sessions[0].percent_at_end]).toEqual(percentages.map((p) => expect.closeTo(p, 2)));
  });

  it("links the next Readwise service with the saved token, and keeps the matches of one switched off", async () => {
    const f = await fixture();
    const call = (method: string, path: string, body?: unknown) => f.app.request(`/api/v1/connectors${path && `/${path}`}`,
      { method, headers: f.headers, body: body ? JSON.stringify(body) : undefined });
    const { connectors } = await (await call('GET', '')).json() as { connectors: { id: string }[] };
    expect(connectors.map((c) => c.id).filter((id) => id.startsWith('readwise'))).toEqual(READWISE_IDS);
    f.state.reader = 200;
    expect((await call('PUT', 'hardcover', {})).status).toBe(403);
    expect((await call('PUT', 'readwise-reader', {})).status).toBe(200);
    expect(decryptCredential(getAccount(f.db, f.id, 'readwise-reader')!)).toEqual(decryptCredential(getAccount(f.db, f.id, 'readwise-books')!));

    const books = () => getMatch(f.db, f.id, 'readwise-books', DOC)?.external_id;
    saveMatch(f.db, f.id, 'readwise-books', DOC, { externalId: '9', confidence: 1 }, 'manual');
    await call('DELETE', 'readwise-books?keep_matches=1');
    expect(getAccount(f.db, f.id, 'readwise-books')).toBeNull();
    expect(books()).toBe('9');
    await call('DELETE', 'readwise-books');
    expect(books()).toBeUndefined();
    setAccountStatus(f.db, f.id, 'readwise-reader', 'needs_reauth', null);
    expect((await call('PUT', 'readwise-books', {})).status).toBe(403); // a refused token isn't passed on
  });

  it('waits while Reader is unavailable', async () => {
    const f = await fixture();
    f.state.reader = 503;
    await f.place('/body/DocFragment[2]/body/p[1]/text().0', 0.8, 5);
    await f.upload([1, 4]);
    await f.drain(21);
    expect(f.sessions).toEqual([]);
    f.state.reader = 200;
    await f.drain(90);
    expect(f.sessions[0].percent_at_end).toBeCloseTo(0.25, 2);
  });

  it('uses the book the user picked in Reader', async () => {
    const f = await fixture();
    Object.assign(f.state, { reader: 200, picked: true });
    saveMatch(f.db, f.id, 'readwise-reader', DOC, { externalId: 'r2', confidence: 1, queryUsed: 'manual' }, 'manual');
    await f.place('/body/DocFragment[2]/body/p[1]/text().0', 0.8, 5);
    await f.upload([1, 4]);
    await f.drain(21);
    expect(f.sessions[0].percent_at_end).toBeCloseTo(0.25, 2);
  });

  it('posts to the feed when the setting is on', async () => {
    const f = await fixture();
    setConnectorOptions(f.db, f.id, 'readwise-books', { feed: true });
    f.at(0.1, LINKED);
    setNow(LINKED + 5 * MIN);
    await f.upload([1, 4]);
    await f.drain(21);
    expect(f.sessions[0].publish_to_feed).toBe(true);
  });

  it('waits for the first reading position', async () => {
    const f = await fixture();
    setNow(LINKED + 5 * MIN);
    await f.upload([1, 4]);
    await f.drain(21);
    expect(f.queue()?.status).toBe('pending');
    await f.place('/body/DocFragment[2]/body/p[1]/text().0', 0.8, 22);
    await f.drain(30);
    expect(f.sessions).toHaveLength(1);
  });

  it('leaves Reader alone while it is rate limited', async () => {
    const f = await fixture();
    f.state.reader = 429;
    saveMatch(f.db, f.id, 'readwise-reader', DOC, { externalId: 'r1', confidence: 1 }, 'auto');
    await f.place('/body/DocFragment[2]/body/p[1]/text().0', 0.8, 5);
    await f.upload([1, 4]);
    await f.drain(21);
    const asked = () => f.calls.filter((c) => c.includes('/api/v3/')).length;
    expect(asked()).toBe(1);
    await f.drain(21.6);
    expect(asked()).toBe(1);
  });

  it('checks every page of sessions Readwise has', async () => {
    const f = await fixture();
    f.state.page = 1;
    f.at(0.1, LINKED);
    f.at(0.5, LINKED + 60 * MIN);
    setNow(LINKED + 60 * MIN);
    await f.upload([1, 5], [30, 35]);
    await f.drain(80);
    await f.upload([50, 55]);
    await f.drain(110);
    expect(f.sessions).toHaveLength(3);
  });

  it('gives a new token to every linked Readwise service', async () => {
    const f = await fixture();
    f.state.reader = 200;
    const link = (body: unknown) => f.app.request('/api/v1/connectors/readwise-reader', { method: 'PUT', headers: f.headers, body: JSON.stringify(body) });
    const books = () => getAccount(f.db, f.id, 'readwise-books')!;
    setNow(LINKED + 60);
    await link({});
    setAccountStatus(f.db, f.id, 'readwise-books', 'needs_reauth', null);
    expect((await link({ credential: { token: 'new' } })).status).toBe(200);
    expect(decryptCredential(books())).toEqual({ token: 'new' });
    expect(books()).toMatchObject({ status: 'ok', created_at: LINKED });
  });

  it('keeps reading from before a session Readwise already has', async () => {
    const f = await fixture();
    f.at(0.2, LINKED);
    f.sessions.push({ book_id: 7, started_at: iso(LINKED + 42 * MIN), ended_at: iso(LINKED + 47 * MIN), total_time_seconds: 5 * MIN });
    setNow(LINKED + 70 * MIN);
    await f.upload([10, 40], [48, 70]); // read on in the Readwise app in between
    await f.drain(90);
    expect(f.sessions.slice(1).map((s) => [s.started_at, s.ended_at, s.paused_seconds])).toEqual([
      [iso(LINKED + 10 * MIN), iso(LINKED + 70 * MIN), 8 * MIN]]);
    await f.upload([0, 5]); // a second reader, uploading late
    await f.drain(110);
    expect(f.sessions.slice(2).map((s) => [s.started_at, s.ended_at])).toEqual([[iso(LINKED), iso(LINKED + 5 * MIN)]]);
  });

  it('leaves history from before the link alone, and does not add its book', async () => {
    const f = await fixture([]);
    f.at(0.2, LINKED);
    setNow(LINKED + 5 * MIN);
    await f.upload([-60, -30]);
    await f.drain(60);
    expect(f.queue()).toBeUndefined();
    expect(backfillConnector(f.db, f.id, 'readwise-books')).toBe(0);
    expect(f.calls).toEqual([]);
  });

  it('automatically matches an existing Books entry from per-book sync', async () => {
    const f = await fixture();
    f.at(0.2, LINKED);
    setNow(LINKED + 40 * MIN);
    await f.upload([10, 40]);
    const res = await f.app.request(`/api/v1/connectors/readwise-books/sync/${DOC}`, { method: 'POST', headers: f.headers });
    expect(await res.json()).toEqual({ applied: 0, queued: 1 });
    expect(getMatch(f.db, f.id, 'readwise-books', DOC)?.external_id).toBe('7');
  });

  it('queues sessions for a missing Books match from per-book sync', async () => {
    const f = await fixture([]);
    f.at(0.2, LINKED);
    setNow(LINKED + 40 * MIN);
    await f.upload([10, 40]);
    const res = await f.app.request(`/api/v1/connectors/readwise-books/sync/${DOC}`, { method: 'POST', headers: f.headers });
    expect(await res.json()).toEqual({ applied: 0, queued: 1, matched: false });
    await f.drain(60);
    expect(f.sessions.map(s => s.book_id)).toEqual([100]);
  });

  it('adds a book Readwise Books does not have, once', async () => {
    const f = await fixture([{ id: 1, title: 'Another Book', author: 'Someone', status: 'finished' }]);
    f.at(0.2, LINKED);
    setNow(LINKED + 40 * MIN);
    await f.upload([10, 40]);
    await f.drain(60);
    setNow(LINKED + 100 * MIN);
    await f.upload([80, 100]);
    await f.drain(120);
    expect(f.calls.filter((c) => c === 'POST /books')).toHaveLength(1);
    expect(getMatch(f.db, f.id, 'readwise-books', DOC)?.external_id).toBe('101');
    expect(f.sessions.map((s) => s.book_id)).toEqual([101, 101]);
  });

  it('does not take another volume of the series for the book', async () => {
    const f = await fixture([{ id: 1, title: 'The Expanse Short Novel 1', author: 'Octavia E. Butler', status: 'finished' }]);
    f.db.prepare("UPDATE documents SET title = 'The Expanse Short Novel 2'").run();
    f.at(0.2, LINKED);
    setNow(LINKED + 40 * MIN);
    await f.upload([10, 40]);
    await f.drain(60);
    expect(f.sessions.map((s) => s.book_id)).toEqual([101]);
  });

  it('sends everything after an outage, ten at a time', async () => {
    const f = await fixture();
    f.at(0.2, LINKED);
    f.state.status = 503;
    setNow(LINKED + 500 * MIN);
    await f.upload(...Array.from({ length: 12 }, (_, i) => [i * 30 + 1, i * 30 + 11] as [number, number]));
    await f.drain(520);
    expect(f.queue()).toMatchObject({ status: 'pending', last_error: expect.stringContaining('server 503') });
    f.state.status = 200;
    await f.drain(530);
    expect(f.sessions).toHaveLength(12);
    expect(f.calls.filter((c) => c === 'POST /sessions')).toHaveLength(2);
  });

  it('checks the token and the access to Readwise Books when linking', async () => {
    const f = await fixture();
    expect(await readwiseBooksConnector.validate({ token: 't' }, f.http)).toEqual({ ok: true });
    f.state.status = 401;
    expect(await readwiseBooksConnector.validate({ token: 't' }, f.http)).toEqual({ ok: false, error: 'invalid token' });
    f.state.status = 403;
    expect(await readwiseBooksConnector.validate({ token: 't' }, f.http)).toMatchObject({ ok: false, error: expect.stringContaining('no access') });
  });
});
