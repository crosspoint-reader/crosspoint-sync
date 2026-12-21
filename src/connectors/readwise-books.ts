import { nowSeconds } from '../models/sync.js';
import { coalesce, groupSessions, readingSpans, type SessionSpan as Session } from '../models/session-spans.js';
import type { DB } from '../db/db.js';
import { decideMatch, extractTitleAuthor, normalizeText } from './matching.js';
import { authHeaders, highlightResult, tokenOf } from './readwise.js';
import { readerPercentages } from './readwise-reader.js';
import { nearestProgressSample } from '../routes/kosync.js';
import { connectorOptions, getAccount } from './store.js';
import { ConnectorOperationError } from './types.js';
import type {
  Connector, ConnectorContext, Credential, DocumentMeta, ExternalBook, HttpTransport, Match, OutboundEvent,
  PushResult, ValidateResult,
} from './types.js';

/**
 * Readwise Books connector: records measured reading sessions (https://readwise.io/books_api).
 *
 * The API stores a session twice when it is sent twice, and can't change one later. Every push therefore
 * compares the book's sessions with those Readwise has, deleted ones included, and records only what is missing.
 */
const BASE = 'https://readwise.io/books/api/v1';
const ID = 'readwise-books';
const MAX_ITEMS = 10; // per POST
const PAGE = 1000;
// A session can't be moved to another book later, so near titles (another volume) don't match.
const MATCH_THRESHOLD = 0.85;
// The reader's position can arrive after its sessions, and reading may go on after a short break.
const SETTLE = 15 * 60;
const SESSION_GAP = 10 * 60;

interface Position { percentage: number; at: number }
interface BooksSession { started_at: number; ended_at: number; total_time_seconds: number | null }

async function request(cred: Credential, http: HttpTransport, path: string, items?: unknown[]): Promise<any> {
  const res = await http(BASE + path, {
    method: items ? 'POST' : 'GET',
    headers: authHeaders(tokenOf(cred)),
    ...(items && { body: JSON.stringify({ items }) }),
  });
  const result = highlightResult(res.status);
  if (!result.ok) {
    const error = res.status === 403 ? 'this Readwise account has no access to Readwise Books' : result.error;
    throw new ConnectorOperationError(error, result.retryable, result.needsReauth);
  }
  return res.json();
}

async function validate(cred: Credential, http: HttpTransport): Promise<ValidateResult> {
  try {
    await request(cred, http, '/books?limit=1');
    return { ok: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { ok: false, error: error === 'unauthorized' ? 'invalid token' : error };
  }
}

/** Every page of a list. */
async function list(cred: Credential, http: HttpTransport, path: string | null): Promise<any[]> {
  const results: any[] = [];
  while (path) {
    const body: any = await request(cred, http, path);
    results.push(...body.results);
    path = body.next?.startsWith(`${BASE}/`) ? body.next.slice(BASE.length) : null;
  }
  return results;
}

async function listBooks(cred: Credential, http: HttpTransport): Promise<ExternalBook[]> {
  return (await list(cred, http, `/books?limit=${PAGE}`)).filter((b) => b.title && b.status !== 'deleted')
    .map((b) => ({ externalId: String(b.id), title: b.title, author: b.author }));
}

async function match(cred: Credential, doc: DocumentMeta, http: HttpTransport): Promise<Match | null> {
  const ta = extractTitleAuthor(doc);
  if (!ta) return null;
  const { best, accepted } = decideMatch(ta.title, ta.author, await listBooks(cred, http), { threshold: MATCH_THRESHOLD });
  return accepted && best ? { externalId: best.externalId, confidence: best.score, title: best.title, author: best.author } : null;
}

async function createBook(cred: Credential, doc: DocumentMeta, _ev: OutboundEvent, http: HttpTransport): Promise<Match | null> {
  if (!doc.title || !doc.author) return null;
  const { results: [book] } = await request(cred, http, '/books',
    [{ product: { title: doc.title, author: doc.author }, status: 'currently_reading' }]);
  if (book?.book_id == null) throw new ConnectorOperationError(book?.error?.message ?? 'book was not added', false);
  return { externalId: String(book.book_id), confidence: 1 };
}

function overlapSeconds(session: Session, sent: BooksSession): number {
  return Math.min(sent.ended_at, session.ended_at) - Math.max(sent.started_at, session.started_at);
}

/** What Readwise does not have of a session yet: all of it, or the reading after what was already sent. */
function missing(session: Session, sent: BooksSession[]): Session {
  let { started_at, seconds } = session;
  for (const s of sent) {
    const overlap = overlapSeconds(session, s);
    if (!(overlap > 0)) continue;
    started_at = Math.max(started_at, Math.ceil(s.ended_at));
    // One sent session can cover several of ours, so what counts for this one is used up for the next.
    const counted = Math.min(s.total_time_seconds ?? overlap, overlap, seconds);
    seconds -= counted;
    if (s.total_time_seconds) s.total_time_seconds -= counted;
  }
  return { started_at, ended_at: session.ended_at, seconds: Math.min(seconds, session.ended_at - started_at) };
}

function grouped(sessions: Session[]): Session[] {
  return groupSessions(sessions, SESSION_GAP).filter((g) => g.seconds >= 60);
}

/**
 * The place in the book at a time. Sessions carry none, and a reader that was offline reports one position
 * for several of them, so the progress between two known positions is shared out by the time read.
 */
function placeAt(log: Position[], sessions: Session[], time: number): number {
  const before = log.filter((p) => p.at <= time).at(-1);
  const after = log.find((p) => p.at >= time);
  if (!before || !after) return (before ?? after)!.percentage;
  const read = (from: number, to: number) => sessions.reduce((sum, s) =>
    sum + Math.max(0, Math.min(s.ended_at, to) - Math.max(s.started_at, from)) * s.seconds / (s.ended_at - s.started_at || 1), 0);
  const total = read(before.at, after.at);
  return total ? before.percentage + (after.percentage - before.percentage) * read(before.at, time) / total : before.percentage;
}

/** The book's sessions since the account was linked, oldest first, or none if they are too short to send. */
export function booksSessions(db: DB, userId: number, document: string): Session[] {
  const account = getAccount(db, userId, ID);
  if (!account?.enabled) return [];
  const sessions = readingSpans(db, userId, document, account.created_at, SESSION_GAP);
  // Keep the original spans until reconciliation has checked both sides of each break.
  return grouped(sessions).length ? sessions : [];
}

function readerPlace(ctx: ConnectorContext, document: string, p: Position): string | undefined {
  const place = nearestProgressSample(ctx.db, ctx.userId, document, p.percentage)?.progress;
  return place?.startsWith('/body') ? place : undefined;
}

/**
 * The same positions in Readwise's percentages, which count a book by its words. Only for books that are
 * also in Reader, which shares the EPUB; any other keeps the reader's own percentages.
 */
async function inReadwise(cred: Credential, log: Position[], http: HttpTransport, ctx: ConnectorContext, document: string): Promise<Position[]> {
  // Page turns can lack an XPath. Interpolate between known Reader positions
  // without mixing Reader percentages with page numbers.
  const known = log.flatMap((p) => {
    const place = readerPlace(ctx, document, p);
    return place ? [{ ...p, place }] : [];
  });
  // KOReader only syncs its place when a book is closed, so a first reading has none at its start.
  if (known[0]?.at !== log[0].at || (known.length === 1 && log.length > 1)) return log;
  try {
    const found = await readerPercentages(cred, document, known.map(p => p.place), http, ctx);
    return found ? known.map((p, i) => ({ at: p.at, percentage: found[i] })) : log;
  } catch (err) {
    if (err instanceof ConnectorOperationError && !err.retryable) return log;
    throw err; // a session can't be corrected later, so wait for Reader
  }
}

async function push(cred: Credential, m: Match, ev: OutboundEvent, http: HttpTransport, ctx?: ConnectorContext): Promise<PushResult> {
  if (!ctx) return { ok: true };
  const { db, userId, document = ev.document } = ctx;
  const sessions = booksSessions(db, userId, document);
  if (!sessions.length) return { ok: true };
  const log = db.prepare('SELECT percentage, at FROM progress_log WHERE user_id = ? AND document = ? ORDER BY at')
    .all(userId, document) as unknown as Position[];
  if (!log.length) return { ok: false, retryable: true, error: 'no reading position for this book yet' };

  // Opening a book in the Readwise app can leave a session without any reading.
  const sent: BooksSession[] = (await list(cred, http,
    `/sessions?book_ids=${encodeURIComponent(m.externalId)}&include_deleted=true&limit=${PAGE}`))
    .filter(s => s.total_time_seconds !== 0 && s.ended_at)
    .map(s => ({ started_at: Date.parse(s.started_at) / 1000, ended_at: Date.parse(s.ended_at) / 1000,
      total_time_seconds: s.total_time_seconds }));
  // Reconcile shared time once. Keep untouched timers separate so trimming
  // a longer session cannot swallow a page read before the remote session.
  const untouched: Session[] = [];
  const overlapping: Session[] = [];
  for (const s of sessions) {
    if (sent.some(r => overlapSeconds(s, r) > 0)) overlapping.push(s);
    else untouched.push(s);
  }
  const tails = coalesce(overlapping).map(s => missing(s, sent)).filter(s => s.seconds > 0);
  const unsent = grouped(untouched.concat(tails).sort((a, b) => a.started_at - b.started_at));
  if (!unsent.length) return { ok: true };
  // Only the positions around these sessions matter.
  const start = unsent[0].started_at;
  let first = log.filter((p) => p.at <= start).length - 1;
  // A page turn at the start can hide the preceding Reader position.
  if (first > 0 && log[first].at === start && !readerPlace(ctx, document, log[first])) first--;
  const last = log.findIndex((p) => p.at >= unsent.at(-1)!.ended_at);
  const places = await inReadwise(cred, log.slice(Math.max(0, first), last < 0 ? undefined : last + 1), http, ctx, document);
  const weights = coalesce(sessions);
  const publish = connectorOptions(db, userId, readwiseBooksConnector).feed === true;
  const items = unsent.map((s) => {
    const end = placeAt(places, weights, s.ended_at);
    return {
      book_id: Number(m.externalId),
      started_at: new Date(s.started_at * 1000).toISOString(),
      ended_at: new Date(s.ended_at * 1000).toISOString(),
      paused_seconds: s.ended_at - s.started_at - s.seconds,
      format: 'ebook',
      percent_at_start: Math.min(placeAt(places, weights, s.started_at), end),
      percent_at_end: end,
      device: { type: 'E-Reader' },
      publish_to_feed: publish,
    };
  });
  for (let i = 0; i < items.length; i += MAX_ITEMS) {
    const { results } = await request(cred, http, '/sessions', items.slice(i, i + MAX_ITEMS));
    const failed = results.find((r: any) => r.status === 'error');
    if (failed) return { ok: false, retryable: false, error: failed.error?.message ?? 'session refused' };
  }
  return { ok: true };
}

export const readwiseBooksConnector: Connector = {
  id: ID,
  displayName: 'Readwise Books',
  tier: 1,
  capabilities: { read: false, write: true },
  carries: ['session'],
  credentialKind: 'token',
  beta: true,
  options: [{ key: 'feed', label: 'Post reading sessions to your Readwise Books feed', default: false }],
  validate,
  match,
  createBook,
  push,
  busyUntil: async (_cred, ev) => (ev.timestamp + SETTLE > nowSeconds() ? ev.timestamp + SETTLE : null),
  search: async (cred, query, http) =>
    (await listBooks(cred, http)).filter((b) => normalizeText(`${b.title} ${b.author ?? ''}`).includes(normalizeText(query))),
};
