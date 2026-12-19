import { afterEach, beforeEach, expect, it } from 'vitest';
import { exportReadwiseBooksSessions } from '../src/connectors/readwise-books-session-export.js';
import { pollAll, pollReadwiseBooks } from '../src/connectors/fanin.js';
import { readwiseReaderConnector } from '../src/connectors/readwise-reader.js';
import { connectorOptions, deleteAccount, getAccount, saveMatch, upsertAccount } from '../src/connectors/store.js';
import type { HttpTransport } from '../src/connectors/types.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { deleteDocumentData } from '../src/models/document.js';
import { exportAccountData, importAccountData } from '../src/models/account-data.js';
import { mergeDocuments, unmergeDocument } from '../src/models/merge.js';
import { DOC, makeTestApp, registerUser } from './helpers.js';

beforeEach(() => { process.env.TOKEN_ENC_KEY = 'b'.repeat(64); resetEncryptionKeyCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); });

const reader = 'readwise-reader';
const t = 1700000000;
const iso = (offset: number) => new Date((t + offset) * 1000).toISOString();
const local = { id: 1, title: 'Local', author: 'Writer' };
const linked = { id: 2, title: 'Reader', author: 'Writer' };

async function fixture() {
  const mock = {
    books: [local, linked, { ...local, id: 3, status: 'deleted' }],
    remote: [] as Record<string, unknown>[], posts: [] as Record<string, unknown>[],
    bookPage: () => {}, probe: async () => {}, verifyBook: () => {}, malformed: false,
    probeStatus: 200, postStatus: 200, lost: false, denied: false, next: null as string | null, before: () => {},
    auth: new Set<string | undefined>(), calls: [] as string[],
  };
  const http: HttpTransport = async (url, init) => {
    mock.auth.add(init.headers?.authorization);
    mock.calls.push(url);
    const path = new URL(url).pathname;
    if (path.endsWith('/list/')) return Response.json({ results: [{ ...linked, id: 'reader-id' }] });
    if (mock.denied) return Response.json({}, { status: 403 });
    if (url.endsWith('/books?limit=1')) {
      await mock.probe();
      if (mock.probeStatus !== 200) return Response.json({}, { status: mock.probeStatus });
    }
    if (path.endsWith('/books')) {
      if (url.endsWith('books?limit=1000')) mock.bookPage();
      if (new URL(url).searchParams.has('ids')) mock.verifyBook();
      if (new URL(url).searchParams.has('cursor')) return Response.json({ results: [local, linked], next: null });
      return Response.json({ results: mock.books, next: mock.next });
    }
    if (init.method === 'GET') {
      mock.before();
      return Response.json({ results: mock.remote, next: mock.next });
    }
    const p = JSON.parse(init.body!).items[0];
    mock.posts.push(p);
    if (mock.postStatus !== 200) return Response.json({}, { status: mock.postStatus });
    mock.remote.push({ ...p, id: mock.posts.length });
    if (mock.malformed) return Response.json({ results: [{ status: 'error', session_id: null }] });
    if (mock.lost) throw new Error('lost');
    return Response.json({ results: [{ status: 'created', session_id: mock.posts.length, error: null }] });
  };
  const { app, db } = makeTestApp({}, { connectorTransport: http });
  const { headers } = await registerUser(app);
  const user = Number(db.prepare('SELECT id FROM users').get()!.id);
  const link = () => upsertAccount(db, user, reader, { token: 'same-token' }, null);
  link();
  db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,?)')
    .run(user, DOC, local.title, local.author, t);
  const page = (offset: number, duration = 10, page = 1, doc = DOC) =>
    db.prepare('INSERT OR REPLACE INTO reader_history_pages VALUES(?,?,?,?,?,?)').run(user, doc, page, 100, t + offset, duration);
  const put = (path: string, body: unknown) => app.request('/api/v1/connectors/readwise-reader/' + path,
    { method: 'PUT', headers, body: JSON.stringify(body) });
  const enable = (enabled = true, cutoff: string | null = iso(0)) => put('options', { books_sessions_enabled: enabled, books_sessions_cutover: cutoff });
  const manual = (book_id: number | null) => put('books-matches/' + DOC, { book_id });
  const run = () => exportReadwiseBooksSessions(db, user, http);
  const ledger = () => db.prepare('SELECT * FROM readwise_books_session_exports').all();
  const options = () => connectorOptions(db, user, readwiseReaderConnector);
  const card = async () => {
    const res = await app.request('/api/v1/connectors', { headers });
    return (await res.json()).connectors.find((c: { id: string }) => c.id === reader);
  };
  return { db, user, mock, card, page, enable, manual, run, ledger, options, link, poll: () => pollAll(db, http), booksPoll: () => pollReadwiseBooks(db, http) };
}

it('groups before cutover, unions timers and exports closed sessions once', async () => {
  const f = await fixture();
  expect(f.options()).toMatchObject({ books_sessions_enabled: false, books_sessions_cutover: '' });
  expect((await f.enable(true, '2023-02-30T12:00Z')).status).toBe(400);
  expect((await f.enable(true, iso(0).slice(0, -1))).status).toBe(400);
  expect((await f.enable(true, '2023-11-14T23:13:20+01:00')).status).toBe(200);
  expect(f.options().books_sessions_cutover).toBe(iso(0));
  f.page(-2000); f.page(0); f.page(100);
  f.page(500, 60, 2); f.page(510, 5, 3); f.page(580, 10, 4);
  f.page(Math.floor(Date.now() / 1000) - t - 10);
  await Promise.all([f.booksPoll(), f.run()]);
  await f.run();
  expect(f.mock.auth).toEqual(new Set(['Token same-token']));
  expect(f.mock.posts).toEqual([{ book_id: 1, started_at: iso(500), ended_at: iso(590), paused_seconds: 20,
    format: 'ebook', percent_at_start: 0.02, percent_at_end: 0.04, publish_to_feed: false }]);
  expect(f.ledger()[0].remote_id).toBe(1);
});

it('skips a spanning group and holds late changes across aliases', async () => {
  const f = await fixture();
  await f.enable();
  f.page(-20); f.page(10); f.page(500);
  await f.run();
  const alias = '1234567890abcdef1234567890abcdef';
  mergeDocuments(f.db, f.user, DOC, alias, t);
  f.page(500, 5, 1, alias);
  await f.run();
  expect(f.ledger()[0].changed_span).toBeNull();
  f.page(520, 20, 2, alias);
  f.page(1000, 20, 3, alias);
  await f.run();
  expect(f.ledger()[0].changed_span).toContain('held');
  expect(f.mock.posts.map(p => p.started_at)).toEqual([iso(500), iso(1000)]);
});

it.each([0, 1, 2])('reconciles lost responses with %i matches without reposting', async n => {
  const f = await fixture();
  await f.enable(); f.page(1); f.mock.lost = true;
  await f.run();
  if (!n) f.mock.remote = [];
  if (n === 2) f.mock.remote.push({ ...f.mock.remote[0], id: 2 });
  await f.run(); await f.run();
  expect(f.mock.posts).toHaveLength(1);
  expect(f.ledger()[0].state).toBe(n === 1 ? 'sent' : 'held');
});

it.each(['reader', 'fallback', 'manual', 'ambiguous', 'incomplete'])('matches %s', async mode => {
  const f = await fixture();
  await f.enable(); f.page(1);
  saveMatch(f.db, f.user, reader, DOC, { externalId: 'reader-id', confidence: 1, title: linked.title, author: linked.author }, 'manual');
  if (mode === 'fallback' || mode === 'ambiguous') f.mock.books.push({ ...linked, id: 4 });
  if (mode === 'ambiguous') f.mock.books.push({ ...local, id: 5 });
  if (mode === 'incomplete') f.mock.next = 'https://other.invalid/books';
  if (mode === 'manual') {
    expect((await f.manual(3)).status).toBe(400);
    expect((await f.manual(1)).status).toBe(200);
  }
  await f.run();
  expect(f.mock.posts.map(p => p.book_id)).toEqual(mode === 'reader' ? [2] : ['manual','fallback'].includes(mode) ? [1] : []);
  expect(f.mock.calls.every(url => url.startsWith('https://readwise.io/'))).toBe(true);
});

it('isolates Books denial from Reader and pauses on revocation', async () => {
  const f = await fixture();
  f.mock.denied = true;
  expect((await f.enable()).status).toBe(400);
  expect(f.options().books_sessions_enabled).toBe(false);
  f.mock.denied = false;
  await f.enable(); f.page(1);
  f.mock.denied = true;
  await f.run();
  expect(f.options().books_sessions_enabled).toBe(false);
  expect(getAccount(f.db, f.user, reader)?.status).toBe('ok');
  expect((await f.card()).queue_errors[0].message).toContain('Books access denied');
});

it('disables previously enabled uploads on confirmed probe denial', async () => {
  const f = await fixture();
  expect((await f.enable()).status).toBe(200);
  f.mock.denied = true;
  expect((await f.enable()).status).toBe(400);
  expect(f.options().books_sessions_enabled).toBe(false);
});

it.each([429, 500, 'timeout'] as const)('preserves enabled uploads after a temporary probe failure (%s)', async failure => {
  const f = await fixture();
  expect((await f.enable()).status).toBe(200);
  if (failure === 'timeout') f.mock.probe = async () => { throw new Error('timeout'); };
  else f.mock.probeStatus = failure;
  expect((await f.enable()).status).toBe(400);
  expect(f.options()).toMatchObject({ books_sessions_enabled: true, books_sessions_cutover: iso(0) });
  f.mock.probe = async () => {};
  f.mock.probeStatus = 200;
  f.page(500);
  await f.run();
  expect(f.mock.posts).toHaveLength(1);
});

it('rechecks credentials before POST and preserves frozen destination and cutover', async () => {
  const f = await fixture();
  f.page(1); await f.run();
  expect(f.mock.calls).toHaveLength(0);
  await f.enable();
  f.mock.before = f.link;
  await f.run();
  expect(f.options().books_sessions_enabled).toBe(false);
  deleteAccount(f.db, f.user, reader); f.link();
  expect(f.options().books_sessions_cutover).toBe(iso(0));
  expect((await f.enable(true, iso(2))).status).toBe(409);
  await f.enable(false); await f.run();
  expect(f.mock.posts).toHaveLength(0);
  f.mock.before = () => {};
  await f.manual(2); await f.enable(); await f.run();
  expect(f.mock.posts[0].book_id).toBe(1);
});

it.each([429, 500, 400])('retries only definite transient rejections (%i)', async status => {
  const f = await fixture();
  await f.enable(); f.page(1);
  f.mock.postStatus = status;
  await f.run();
  f.mock.postStatus = 200;
  await f.run(); await f.run();
  expect(f.mock.posts).toHaveLength(status === 429 ? 2 : 1);
  expect(f.ledger()[0].state).toBe(status === 429 ? 'sent' : status === 500 ? 'held' : 'rejected');
});

it('blocks incomplete preflight and holds an earlier overlapping session', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  await f.manual(1);
  f.mock.next = 'https://readwise.io/books/api/v1/books?cursor=unexpected';
  await f.run();
  expect(f.ledger()[0].last_error).toContain('Incomplete');
  f.mock.next = null;
  f.mock.remote.push({ id: 8, book_id: 1, started_at: iso(-500), ended_at: iso(2) });
  await f.run();
  expect(f.ledger()[0].state).toBe('held');
  expect(f.mock.posts).toHaveLength(0);
});

it('skips disabled accounts and allows clearing a manual match', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  await f.manual(2); await f.manual(null);
  f.db.exec('UPDATE connector_accounts SET enabled=0');
  await f.run();
  expect(f.mock.posts).toHaveLength(0);
  f.db.exec('UPDATE connector_accounts SET enabled=1');
  await f.run();
  expect(f.mock.posts[0].book_id).toBe(1);
});

it('uses the complete library, deduplicates IDs and fetches legacy Reader metadata', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  saveMatch(f.db, f.user, reader, DOC, { externalId: 'reader-id', confidence: 1 }, 'manual');
  f.mock.books = [local];
  f.mock.next = 'https://readwise.io/books/api/v1/books?cursor=more';
  f.mock.before = () => { f.mock.next = null; };
  await f.run();
  expect(f.mock.posts[0].book_id).toBe(2);
  expect((await f.card()).books_cutover_locked).toBe(true);
});

it('acknowledges an existing exact session before sending', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  f.mock.remote.push({ id: 8, book_id: 1, started_at: iso(1), ended_at: iso(11),
    format: 'ebook', paused_seconds: 0, percent_at_start: 0.01, percent_at_end: 0.01 });
  await f.run();
  expect(f.ledger()[0].remote_id).toBe(8);
  expect(f.mock.posts).toHaveLength(0);
});

it('rechecks the whole group if history arrives during preflight', async () => {
  const f = await fixture();
  await f.enable(); f.page(100);
  f.mock.before = () => f.page(-10);
  await f.run(); await f.run();
  expect(f.mock.posts).toHaveLength(0);
  expect(f.ledger()[0].state).toBe('blocked');
});

it('does not send a second document during a lost response visibility gap', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  f.mock.lost = true;
  await f.run();
  const saved = f.mock.remote;
  f.mock.remote = [];
  f.mock.lost = false;
  const other = '1234567890abcdef1234567890abcdef';
  f.page(1, 10, 1, other);
  f.db.prepare('INSERT INTO readwise_books_matches VALUES(?,?,1,1)').run(f.user, other);
  await f.run();
  expect(f.mock.posts).toHaveLength(1);
  f.mock.remote = saved;
  await f.run();
  expect(f.ledger().filter(r => r.remote_id === 1).map(r => r.document)).toEqual([DOC]);
});

it('rejects a null cutover even with an earlier setting', async () => {
  const f = await fixture();
  await f.enable(false);
  expect((await f.enable(true, null)).status).toBe(400);
  expect(f.options().books_sessions_enabled).toBe(false);
});

it('does not resume a stale opt-in after a newer opt-out', async () => {
  const f = await fixture();
  await f.enable(false);
  f.mock.probe = async () => { await f.enable(false); };
  expect((await f.enable()).status).toBe(409);
  expect(f.options().books_sessions_enabled).toBe(false);
});

it('does not trust continuation URLs that change the session filters', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  let page = 0;
  f.mock.before = () => {
    f.mock.next = ++page === 1 ? 'https://readwise.io/books/api/v1/sessions?book_ids=2&cursor=x' : null;
  };
  await f.run();
  expect(f.mock.posts).toHaveLength(0);
});

it('reconciles an incomplete error item against the saved session', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  f.mock.malformed = true;
  await f.run(); await f.run();
  expect(f.mock.posts).toHaveLength(1);
  expect(f.ledger()[0].remote_id).toBe(1);
});

it('does not let a failed stale probe restore an earlier cutover', async () => {
  const f = await fixture();
  await f.enable(false);
  f.mock.probe = async () => {
    await f.enable(false, iso(500));
    throw new Error('timeout');
  };
  expect((await f.enable()).status).toBe(400);
  expect(f.options().books_sessions_cutover).toBe(iso(500));
});

it('rejects a manual override when the source merges during access verification', async () => {
  const f = await fixture();
  f.mock.verifyBook = () => mergeDocuments(f.db, f.user, DOC, '1234567890abcdef1234567890abcdef', t);
  expect((await f.manual(1)).status).toBe(409);
  expect(f.db.prepare('SELECT * FROM readwise_books_matches').all()).toHaveLength(0);
});

it('continues independent deliveries when a reconciliation window is incomplete', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  f.mock.lost = true;
  await f.run();
  f.mock.lost = false;
  f.page(1000);
  let lookups = 0;
  f.mock.before = () => {
    f.mock.next = ++lookups === 1 ? 'https://other.invalid/sessions' : null;
  };
  await f.run();
  expect(f.mock.posts.map(p => p.started_at)).toEqual([iso(1), iso(1000)]);
  await f.run();
  expect(f.ledger().map(r => r.state)).toEqual(['sent', 'sent']);
});

it('preserves a manual Books match when merging into an unresolved document', async () => {
  const f = await fixture();
  const into = '1234567890abcdef1234567890abcdef';
  await f.manual(2);
  f.db.prepare('INSERT INTO readwise_books_matches VALUES(?,?,NULL,0)').run(f.user, into);
  mergeDocuments(f.db, f.user, DOC, into, t);
  expect(f.db.prepare('SELECT * FROM readwise_books_matches').all()).toMatchObject([
    { document: into, book_id: 2, manual: 1 },
  ]);
});

it('identifies held sessions on the connector card', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  f.mock.postStatus = 500;
  await f.run(); await f.run();
  const message = (await f.card()).queue_errors[0].message;
  expect(message).toContain(DOC);
  expect(message).toContain(iso(1));
});

const otherDoc = '1234567890abcdef1234567890abcdef';

it('deleting a merged book cancels preflight and removes all source pages', async () => {
  const f = await fixture();
  await f.enable(); f.page(1); f.page(500, 10, 2, otherDoc);
  mergeDocuments(f.db, f.user, otherDoc, DOC, t);
  f.mock.before = () => deleteDocumentData(f.db, f.user, DOC);
  await f.run(); await f.run();
  expect(f.mock.posts).toHaveLength(0);
  expect(f.db.prepare('SELECT * FROM reader_history_pages').all()).toHaveLength(0);
  expect(f.ledger()).toHaveLength(0);
});

it('prevents replay after unmerge and a different manual destination', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  mergeDocuments(f.db, f.user, DOC, otherDoc, t);
  f.db.prepare('INSERT INTO readwise_books_matches VALUES(?,?,1,1)').run(f.user, otherDoc);
  await f.run();
  expect(f.mock.posts).toHaveLength(1);
  unmergeDocument(f.db, f.user, DOC);
  await f.manual(2); f.page(500);
  // Only return remote sessions for the requested book.
  f.mock.remote = [];
  await f.run();
  expect(f.mock.posts.map(p => p.started_at)).toEqual([iso(1), iso(500)]);
});

it('never adopts a stale pending match after a late page crosses cutover', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  f.mock.before = () => f.page(-10);
  f.mock.remote.push({ id: 8, book_id: 1, started_at: iso(1), ended_at: iso(11),
    format: 'ebook', paused_seconds: 0, percent_at_start: 0.01, percent_at_end: 0.01 });
  await f.run(); await f.run();
  expect(f.ledger()[0].remote_id).toBeNull();
});

it('fetches complete Reader metadata for a partial cached match', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  saveMatch(f.db, f.user, reader, DOC, { externalId: 'reader-id', title: linked.title, confidence: 1 }, 'manual');
  await f.run();
  expect(f.mock.posts[0].book_id).toBe(2);
});

it('stops pagination as soon as the connection changes', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  f.mock.next = 'https://readwise.io/books/api/v1/books?cursor=more';
  f.mock.bookPage = f.link;
  await f.run();
  expect(f.mock.calls.some(url => url.includes('cursor=more'))).toBe(false);
});

it('resets consent on a credential change by an older server', async () => {
  const f = await fixture();
  await f.enable();
  f.db.prepare("UPDATE connector_accounts SET cred_enc='replacement' WHERE user_id=?").run(f.user);
  expect(f.options().books_sessions_enabled).toBe(false);
});

it('retires pending work and mappings on account replacement but retains sent evidence', async () => {
  const f = await fixture();
  await f.enable(); f.page(1); await f.run();
  f.page(500); f.mock.postStatus = 429; await f.run();
  expect(f.ledger()).toHaveLength(2);
  importAccountData(f.db, f.user, exportAccountData(f.db, f.user), true);
  expect(f.options().books_sessions_enabled).toBe(false);
  expect(f.ledger().map(r => r.state)).toEqual(['sent']);
  expect(f.db.prepare('SELECT * FROM readwise_books_matches').all()).toHaveLength(0);
});

it('keeps library-wide polling independent of Books requests', async () => {
  const f = await fixture();
  await f.enable(); f.page(1);
  f.mock.calls = [];
  await f.poll();
  expect(f.mock.calls).toEqual([]);
});

it.each(['during preflight', 'after delivery'])('retains a source merged %s after it splits again', async when => {
  const f = await fixture();
  await f.enable(); f.page(1);
  const join = () => {
    f.page(1, 10, 1, otherDoc);
    mergeDocuments(f.db, f.user, otherDoc, DOC, t);
    f.mock.before = () => {};
  };
  if (when === 'during preflight') f.mock.before = join;
  await f.run();
  if (when === 'after delivery') { join(); await f.run(); }
  expect(f.mock.posts).toHaveLength(1);
  unmergeDocument(f.db, f.user, otherDoc);
  f.db.prepare('INSERT INTO readwise_books_matches VALUES(?,?,2,1)').run(f.user, otherDoc);
  f.mock.remote = [];
  f.page(500, 10, 2, otherDoc);
  await f.run();
  expect(f.mock.posts.map(p => p.started_at)).toEqual([iso(1), iso(500)]);
});

it.each([true, false])('rejects a manual match verified across Replace (enabled %s)', async enabled => {
  const f = await fixture();
  if (enabled) await f.enable();
  const archive = exportAccountData(f.db, f.user);
  f.mock.verifyBook = () => importAccountData(f.db, f.user, archive, true);
  expect((await f.manual(2)).status).toBe(409);
  expect(f.db.prepare('SELECT * FROM readwise_books_matches').all()).toHaveLength(0);
});
