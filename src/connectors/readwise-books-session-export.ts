import { withTransaction, type DB } from '../db/db.js';
import { closedSessions, type PageTimer } from '../models/koinsight-sessions.js';
import { resolveDocument, statsDocuments } from '../models/merge.js';
import { nowSeconds } from '../models/sync.js';
import { normalizeAuthor, normalizeText } from './matching.js';
import { readwiseReaderConnector as reader } from './readwise-reader.js';
import { connectorOptions, decryptCredential, documentMeta, getAccount, getMatch, setConnectorOptions } from './store.js';
import type { Credential, HttpTransport } from './types.js';

const base = 'https://readwise.io/books/api/v1';
type Metadata = { title?: string | null; author?: string | null };
type Book = Metadata & { id: number; status: string };
type Payload = ReturnType<typeof closedSessions>[number] & { book_id: number };
type Remote = Payload & { id: number };
type State = 'pending' | 'uncertain' | 'sent' | 'held' | 'blocked' | 'rejected';
type Row = { document: string; started_at: number; ended_at: number; state: State; payload: string; source_documents: string };
const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
export class AccessDenied extends Error {}
class RateLimited extends Error {}

export function utcCutover(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
  return date.toISOString();
}

export function booksClient(cred: Credential, http: HttpTransport, current = () => true) {
  const headers = { authorization: `Token ${cred.token}`, 'content-type': 'application/json' };
  async function get(url: string) {
    if (!current()) throw new Error('Books connection changed');
    const res = await http(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (res.status === 401 || res.status === 403) throw new AccessDenied();
    if (res.status === 429) throw new RateLimited();
    if (res.status !== 200) throw new Error('Lookup failed');
    const page = await res.json() as { results: unknown[]; next: string | null };
    if (!Array.isArray(page.results)) throw new Error('Invalid listing');
    return page;
  }
  async function list<T extends { id: number }>(path: string, query: string) {
    const endpoint = base + path;
    const filters = new URLSearchParams(query);
    const cursors = new Set<string>();
    let url = endpoint + '?' + query;
    const items = new Map<number, T>();
    for (let i = 0; i < 5; i++) {
      const page = await get(url);
      for (const item of page.results as T[]) {
        if (!validId(item.id)) throw new Error('Invalid ID');
        if (path === '/sessions' && items.has(item.id)) throw new Error('Changing session listing');
        items.set(item.id, item);
      }
      if (page.next === null) return [...items.values()];
      if (!page.next) break;
      const next = new URL(page.next);
      if (next.origin + next.pathname !== endpoint || next.username || next.password || next.hash) break;
      // Only a cursor may advance the original window. Never follow a narrower filter.
      const cursor = next.searchParams.get('cursor');
      if (!cursor || cursors.has(cursor) || next.searchParams.getAll('cursor').length !== 1) break;
      for (const [key, value] of next.searchParams) {
        if (key !== 'cursor' && filters.get(key) !== value) throw new Error('Changed pagination filters');
      }
      cursors.add(cursor);
      const params = new URLSearchParams(filters);
      params.set('cursor', cursor);
      url = endpoint + '?' + params;
    }
    throw new Error('Incomplete listing');
  }
  return {
    probe: () => get(base + '/books?limit=1'),
    async books(id?: number) {
      const books = await list<Book>('/books', id ? `ids=${id}` : 'limit=1000');
      return books.filter(b => b.status !== 'deleted');
    },
    async metadata(id: string) {
      const page = await get(`https://readwise.io/api/v3/list/?id=${encodeURIComponent(id)}&withHtmlContent=false`);
      return (page.results as (Metadata & { id: string })[]).find(d => d.id === id);
    },
    async overlaps(p: Payload) {
      const query = new URLSearchParams({ book_ids: String(p.book_id), started_before: p.ended_at, limit: '1000' });
      const sessions = await list<Remote>('/sessions', query.toString());
      return sessions.filter(s => {
        if (s.book_id !== p.book_id || !utcCutover(s.started_at) || !utcCutover(s.ended_at) ||
            Date.parse(s.ended_at) <= Date.parse(s.started_at)) throw new Error('Invalid session');
        return Date.parse(s.started_at) < Date.parse(p.ended_at) && Date.parse(s.ended_at) > Date.parse(p.started_at);
      });
    },
    post: (p: Payload) => http(base + '/sessions', { method: 'POST', headers, redirect: 'error',
      signal: AbortSignal.timeout(15000), body: JSON.stringify({ items: [p] }) }),
  };
}
type Client = ReturnType<typeof booksClient>;

function unique(books: Book[], meta?: Metadata) {
  const title = normalizeText(meta?.title ?? '');
  const author = normalizeAuthor(meta?.author ?? '');
  if (!title || !author) return;
  const matches = books.filter(b => normalizeText(b.title ?? '') === title && normalizeAuthor(b.author ?? '') === author);
  if (matches.length === 1) return matches[0].id;
}

function exact(s: Payload, p: Payload) {
  return s.book_id === p.book_id && Date.parse(s.started_at) === Date.parse(p.started_at) &&
    Date.parse(s.ended_at) === Date.parse(p.ended_at) && s.format === p.format &&
    s.paused_seconds === p.paused_seconds && s.percent_at_start === p.percent_at_start && s.percent_at_end === p.percent_at_end;
}

async function deliver(db: DB, user: number, row: Row, client: Client, current: () => boolean) {
  const p: Payload = JSON.parse(row.payload);
  const key = [user, row.document, row.started_at];
  const where = 'user_id=? AND document=? AND started_at=? AND remote_id IS NULL';
  function mark(state: State, error: string | null, expected: State, id: number | null = null) {
    return db.prepare(`UPDATE OR IGNORE readwise_books_session_exports SET state=?, last_error=?, remote_id=?, attempted_at=?
      WHERE ${where} AND state=?`).run(state, error, id, Date.now(), ...key, expected).changes;
  }
  function acknowledge(id: number, expected: State) {
    if (!mark('sent', null, expected, id)) mark('held', 'Remote session already claimed', expected);
  }
  let matches: Remote[];
  try {
    matches = await client.overlaps(p);
  } catch (e) {
    mark(row.state, 'Incomplete Books lookup. Delivery held.', row.state);
    if (e instanceof AccessDenied || e instanceof RateLimited) throw e;
    return;
  }
  let claimed = false;
  withTransaction(db, () => {
    if (!current()) return;
    if (row.state === 'pending') {
      // A different source can map to the same book. A lost POST may not be
      // visible in Books yet, so consult local ownership before even adopting an ID.
      const document = resolveDocument(db, user, row.document);
      // Late pages can change a pending group during the lookup. Neither
      // adopt a remote ID nor send until the original group is still valid.
      const unchanged = groupsFor(db, user, document).find(({ group }) => exact(p, { ...group, book_id: p.book_id }));
      if (!unchanged || Date.parse(p.started_at) !== row.started_at * 1000) {
        mark('blocked', 'Source session changed before delivery. Review required.', 'pending');
        return;
      }
      retainSources(db, user, row, unchanged.sources);
      const conflict = db.prepare(`SELECT 1 FROM readwise_books_session_exports e
        LEFT JOIN document_aliases a ON a.user_id=e.user_id AND a.alias=e.document
        WHERE e.user_id=? AND e.state IN ('sent','uncertain','held')
        AND e.started_at<? AND e.ended_at>?
        AND (json_extract(e.payload,'$.book_id')=? OR coalesce(a.document,e.document)=?) LIMIT 1`)
        .get(user, row.ended_at, row.started_at, p.book_id, document);
      if (conflict) {
        mark('blocked', 'Overlapping local Books export. Review required.', 'pending');
        return;
      }
    }
    if (matches.length === 1 && exact(matches[0], p)) return acknowledge(matches[0].id, row.state);
    if (matches.length || row.state !== 'pending') {
      mark('held', 'Books session needs review. No unique match.', row.state);
      return;
    }
    // Commit before sending. Even a process exit here permits only reconciliation.
    claimed = !!mark('uncertain', 'Awaiting Books reconciliation', 'pending');
  });
  if (!claimed) return;
  const res = await client.post(p);
  if ([401, 403, 429].includes(res.status)) {
    mark('pending', `Books rejected request (${res.status})`, 'uncertain');
    if (res.status !== 429) throw new AccessDenied();
    throw new RateLimited();
  }
  if ([400, 404, 413].includes(res.status)) {
    mark('rejected', `Books rejected session (${res.status}). Review required.`, 'uncertain');
    return;
  }
  if (res.status !== 200) return;
  const body = await res.json() as { results: { status: string; session_id: number | null; error?: { code?: string } | null }[] };
  if (!Array.isArray(body.results) || body.results.length !== 1) return;
  const result = body.results[0];
  if (result.status === 'created' && result.session_id !== null && validId(result.session_id) && result.error == null) {
    acknowledge(result.session_id, 'uncertain');
  } else if (result.status === 'error' && result.session_id === null && typeof result.error?.code === 'string' && result.error.code) {
    mark('rejected', 'Books rejected session. Review required.', 'uncertain');
  }
}

function groupsFor(db: DB, user: number, document: string) {
  const ids = statsDocuments(db, user, document);
  const pages = db.prepare(`SELECT page,total_pages,start_time,max(duration) duration,
      json_group_array(DISTINCT document) sources FROM reader_history_pages
    WHERE user_id=? AND document IN (${ids.map(() => '?')}) AND duration>0
    GROUP BY page,total_pages,start_time ORDER BY start_time`)
    .all(user, ...ids) as unknown as (PageTimer & { sources: string })[];
  // Keep all contributing hashes, including duplicate timers collapsed by max().
  let i = 0;
  return closedSessions(pages, nowSeconds()).map(group => {
    const sources = new Set<string>();
    const end = Date.parse(group.ended_at) / 1000;
    while (i < pages.length && pages[i].start_time < end) {
      for (const hash of JSON.parse(pages[i++].sources)) sources.add(hash);
    }
    return { group, sources };
  });
}

// A later merge can add contributors without changing the frozen payload.
// Never forget a previous contributor when its document is unmerged.
function retainSources(db: DB, user: number, row: Row, sources: Set<string>) {
  const known: string[] = JSON.parse(row.source_documents);
  const added = [...sources].filter(hash => hash !== row.document && !known.includes(hash));
  if (!added.length) return;
  db.prepare(`UPDATE readwise_books_session_exports SET source_documents=(
    SELECT json_group_array(value) FROM (
      SELECT value FROM json_each(source_documents) UNION SELECT value FROM json_each(?)
    )) WHERE user_id=? AND document=? AND started_at=?`)
    .run(JSON.stringify(added), user, row.document, row.started_at);
}

async function discover(db: DB, user: number, client: Client, cutoff: number, current: () => boolean) {
  // Rotate through documents so unresolved titles cannot starve the rest.
  const docs = db.prepare(`SELECT DISTINCT coalesce(a.document,p.document) doc FROM reader_history_pages p
    LEFT JOIN document_aliases a ON a.user_id=p.user_id AND a.alias=p.document AND a.merge_stats=1
    WHERE p.user_id=? AND p.start_time>? AND p.duration>0
    AND coalesce(a.document,p.document) > (SELECT cursor FROM readwise_books_state WHERE user_id=?)
    ORDER BY doc LIMIT 5`).all(user, cutoff, user);
  let books: Book[] | undefined;
  let budget = 25;
  for (const { doc } of docs) {
    const document = String(doc);
    db.prepare('UPDATE readwise_books_state SET cursor=? WHERE user_id=?').run(document, user);
    const mapping = db.prepare('SELECT book_id FROM readwise_books_matches WHERE user_id=? AND document=?');
    let id = Number(mapping.get(user, document)?.book_id);
    // Walk sorted spans once per book, including hashes that have since
    // been unmerged. Re-read after the asynchronous match lookup.
    const history = () => {
      const ids = JSON.stringify(statsDocuments(db, user, document));
      return db.prepare(`SELECT document,started_at,ended_at,payload,source_documents FROM readwise_books_session_exports
        WHERE user_id=? AND (document IN (SELECT value FROM json_each(?))
          OR EXISTS (SELECT 1 FROM json_each(source_documents) WHERE value IN (SELECT value FROM json_each(?))))
        ORDER BY started_at`).all(user, ids, ids) as unknown as Row[];
    };
    let frozen = history();
    let first = 0;
    let groups = groupsFor(db, user, document);
    for (let i = 0; i < groups.length; i++) {
      const { group, sources } = groups[i];
      const start = Date.parse(group.started_at) / 1000;
      const end = Date.parse(group.ended_at) / 1000;
      while (first < frozen.length && frozen[first].ended_at <= start) first++;
      if (first < frozen.length && frozen[first].started_at < end) {
        for (let j = first; j < frozen.length && frozen[j].started_at < end; j++) {
          const old = frozen[j];
          if (old.ended_at <= start) continue;
          retainSources(db, user, old, sources);
          const original: Payload = JSON.parse(String(old.payload));
          if (!exact(original, { ...group, book_id: original.book_id })) {
            db.prepare(`UPDATE readwise_books_session_exports SET changed_span=? WHERE user_id=? AND document=? AND started_at=?`)
              .run(`Changed session held for ${document} (${group.started_at} to ${group.ended_at})`, user, old.document, old.started_at);
          }
        }
        continue;
      }
      if (start <= cutoff) continue;
      if (!id) {
        const match = getMatch(db, user, reader.id, document);
        books ??= await client.books();
        let meta: Metadata | undefined;
        if (match?.external_id) {
          meta = normalizeText(match.matched_title ?? '') && normalizeAuthor(match.matched_author ?? '')
            ? { title: match.matched_title, author: match.matched_author }
            : await client.metadata(match.external_id);
        }
        if (!current() || resolveDocument(db, user, document) !== document) return;
        groups = groupsFor(db, user, document);
        if (!groups.length) break;
        const found = unique(books, meta) ?? unique(books, documentMeta(db, user, document));
        db.prepare(`INSERT INTO readwise_books_matches(user_id,document,book_id) VALUES(?,?,?)
          ON CONFLICT(user_id,document) DO UPDATE SET book_id=excluded.book_id WHERE manual=0`).run(user, document, found ?? null);
        id = Number(mapping.get(user, document)?.book_id);
        if (!id) break;
        // A stats upload or merge may have changed the groups during lookup.
        frozen = history();
        first = 0;
        i = -1;
        continue;
      }
      db.prepare(`INSERT OR IGNORE INTO readwise_books_session_exports
        (user_id,document,started_at,ended_at,payload,source_documents)
        VALUES(?,?,?,?,?,?)`)
        .run(user, document, start, end, JSON.stringify({ ...group, book_id: id }), JSON.stringify([...sources]));
      if (--budget === 0) return;
    }
  }
  if (docs.length < 5) db.prepare("UPDATE readwise_books_state SET cursor='' WHERE user_id=?").run(user);
}

const running = new WeakMap<DB, Set<number>>();
export async function exportReadwiseBooksSessions(db: DB, user: number, http: HttpTransport) {
  const active = running.get(db) ?? new Set<number>();
  if (active.has(user)) return;
  const account = getAccount(db, user, reader.id);
  const options = () => connectorOptions(db, user, reader);
  const cutover = utcCutover(options().books_sessions_cutover);
  if (!account || !cutover) return;
  const settings = () => db.prepare('SELECT cutover,revision FROM readwise_books_state WHERE user_id=?').get(user);
  const revision = settings()?.revision ?? 0;
  const current = () => {
    const a = getAccount(db, user, reader.id);
    const opts = options();
    const state = settings();
    return (!state || (state.cutover === cutover && state.revision === revision)) && !!a?.enabled && a.status === 'ok' && a.cred_enc === account.cred_enc &&
      opts.books_sessions_enabled === true && utcCutover(opts.books_sessions_cutover) === cutover;
  };
  if (!current()) return;
  running.set(db, active);
  active.add(user);
  try {
    db.prepare('INSERT OR IGNORE INTO readwise_books_state(user_id,cutover) VALUES(?,?)').run(user, cutover);
    const client = booksClient(decryptCredential(account, db), http, current);
    const cutoff = Date.parse(cutover) / 1000;
    // A failed library walk must not block reconciliation of frozen deliveries.
    let lookupFailed = false;
    try {
      await discover(db, user, client, cutoff, current);
    } catch (e) {
      if (e instanceof AccessDenied || e instanceof RateLimited) throw e;
      lookupFailed = true;
    }
    // Reserve room for both new sends and reconciliation, even with a backlog.
    const rows = db.prepare(`SELECT *, row_number() OVER (
        PARTITION BY state='pending' ORDER BY attempted_at,started_at,document
      ) AS position FROM readwise_books_session_exports WHERE user_id=? AND started_at>?
      AND state IN ('pending','held','uncertain') ORDER BY position,state='pending' LIMIT 5`)
      .all(user, cutoff) as unknown as Row[];
    for (const row of rows) {
      if (!current()) return;
      await deliver(db, user, row, client, current);
    }
    if (current()) db.prepare('UPDATE readwise_books_state SET last_error=? WHERE user_id=?')
      .run(lookupFailed ? 'Incomplete Books lookup. Matching deferred.' : null, user);
  } catch (e) {
    if (!current()) return;
    withTransaction(db, () => {
      const denied = e instanceof AccessDenied;
      if (denied) setConnectorOptions(db, user, reader.id, { ...options(), books_sessions_enabled: false });
      db.prepare('UPDATE readwise_books_state SET last_error=? WHERE user_id=?').run(denied ?
        'Books access denied. Relink the same account and enable uploads again.' : 'Books sync interrupted. Will check again.', user);
    });
  } finally {
    active.delete(user);
  }
}
