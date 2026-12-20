import { createHash } from 'node:crypto';
import { readCapped } from '../models/library.js';
import { readingMap, wordOffset, wordPath } from './elevenreader-map.js';
import { decryptCredential, getAccount, getMatch, latestProgress } from './store.js';
import { extractTitleAuthor, normalizeAuthor, normalizeText } from './matching.js';
import {
  ConnectorOperationError, SAVE_CREDENTIAL, type Connector, type ConnectorContext, type InboundChange, type ExternalBook,
  type HttpTransport, type SavableCredential,
} from './types.js';

// Unofficial ElevenReader web API. See docs/API.md for protocol references.
// The public Firebase project identifier belongs to the web app, not the user.
const AUTH = 'https://securetoken.googleapis.com/v1/token?key=AIzaSyDSJy4Xs8dz8NNlAImw1CKWbWl23JTf-F0';
const READER = 'https://api.elevenlabs.io/v1/reader';
const RELINK = 'Link ElevenReader again with a fresh Firebase refresh token.';
type Json = Record<string, unknown>;
type Session = { bearer: string; expires: number; books?: { items: ExternalBook[]; expires: number } };

// Backfill and the search picker reuse metadata, never listening positions.
const sessions = new Map<string, Session>();
const refreshing = new Map<string, Promise<{ fresh: Session; next: string }>>();
const fingerprint = (token: string) => createHash('sha256').update(token).digest('hex');
const invalid = () => new ConnectorOperationError('Incomplete ElevenReader response. Try again later.', true);

async function send(http: HttpTransport, url: string, init: Parameters<HttpTransport>[1]) {
  try {
    return await http(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(12_000) });
  } catch {
    throw new ConnectorOperationError('Could not reach ElevenReader. Try again later.', true);
  }
}

async function object(res: Awaited<ReturnType<HttpTransport>>): Promise<Json> {
  const value = await res.json().catch(() => null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Json;
}

async function session(cred: SavableCredential, http: HttpTransport, force = false): Promise<Session> {
  const token = typeof cred.token === 'string' ? cred.token.trim() : '';
  if (!token || token.length > 8192 || /\s/.test(token)) throw new ConnectorOperationError(RELINK, false, true);
  const key = fingerprint(token);
  const cached = sessions.get(key);
  if (!force && cached && cached.expires > Date.now()) return cached;
  sessions.delete(key);
  let pending = refreshing.get(key);
  if (!pending) {
    pending = exchange(token, http).finally(() => refreshing.delete(key));
    refreshing.set(key, pending);
  }
  const { fresh, next } = await pending;
  if (next !== cred.token) {
    cred.token = next;
    cred[SAVE_CREDENTIAL]?.();
  }
  return fresh;
}

async function exchange(token: string, http: HttpTransport) {
  const res = await send(http, AUTH, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token }).toString(),
  });
  if ([400, 401, 403].includes(res.status)) throw new ConnectorOperationError(RELINK, false, true);
  if (res.status !== 200) throw new ConnectorOperationError(`ElevenReader sign-in failed (HTTP ${res.status}).`, true);
  const data = await object(res);
  const ttl = Number(data.expires_in);
  if (typeof data.id_token !== 'string' || !data.id_token || !Number.isFinite(ttl) || ttl <= 0) throw invalid();
  const next = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : token;
  for (const [id, old] of sessions) if (old.expires <= Date.now()) sessions.delete(id);
  const fresh = { bearer: data.id_token, expires: Date.now() + (Math.min(ttl, 3600) - 60) * 1000 };
  if (sessions.size >= 64) sessions.delete(sessions.keys().next().value!);
  sessions.set(fingerprint(next), fresh);
  return { fresh, next };
}

async function request(cred: SavableCredential, http: HttpTransport, path: string, patch?: Json): Promise<Json> {
  const run = (s: Session) => send(http, READER + path, {
    method: patch ? 'PATCH' : 'GET',
    headers: { Authorization: 'Bearer ' + s.bearer, ...(patch && { 'Content-Type': 'application/json' }) },
    body: patch && JSON.stringify(patch),
  });
  let res = await run(await session(cred, http));
  if (res.status === 401) {
    const renewed = await session(cred, http, true);
    // Retry a write through the queue so it reads the position and checks the match again.
    if (patch) throw new ConnectorOperationError('ElevenReader session renewed. Recheck position before sending.', true);
    res = await run(renewed);
  }
  if (res.status === 401) throw new ConnectorOperationError(RELINK, false, true);
  if (res.status === 403) throw new ConnectorOperationError('ElevenReader denied access to this resource.', false);
  if (res.status === 404) throw new ConnectorOperationError('ElevenReader book not found. Check the match.', false);
  if (res.status < 200 || res.status >= 300) {
    throw new ConnectorOperationError(`ElevenReader returned HTTP ${res.status}.`,
      res.status >= 500 || [408, 409, 425, 429].includes(res.status));
  }
  if (!patch) return object(res);
  await res.body?.cancel().catch(() => {});
  return {};
}

const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/.test(id);

async function library(cred: SavableCredential, http: HttpTransport): Promise<ExternalBook[]> {
  const s = await session(cred, http);
  if (s.books && s.books.expires > Date.now()) return s.books.items;
  const books = new Map<string, ExternalBook>();
  const seen = new Set<string>();
  const query = new URLSearchParams({ page_size: '500' });
  for (;;) {
    const page = await request(cred, http, '/collections/books?' + query);
    if (!Array.isArray(page.items)) throw invalid();
    for (const item of page.items) {
      if (!validId(item?.read_id) || typeof item.title !== 'string' || !item.title.trim()) continue;
      books.set(item.read_id, { externalId: item.read_id, title: item.title.trim(),
        author: typeof item.author === 'string' ? item.author.trim() : null });
    }
    const cursor = page.next_cursor;
    if (page.has_more === false || (!page.has_more && !cursor)) break;
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor) || seen.size >= 99) throw invalid();
    seen.add(cursor);
    query.set('next_cursor', cursor);
  }
  const items = [...books.values()];
  s.books = { items, expires: Date.now() + 30_000 };
  return items;
}

type Place = { percentage: number; progress?: string; device_id?: string };
type Listening = { offset: number; length: number; completedAt?: number; atFinish?: number };
type Checkpoint = Listening & { reader: string };

async function position(cred: SavableCredential, http: HttpTransport, id: string, saved?: string | null) {
  if (!validId(id)) throw new ConnectorOperationError('Invalid ElevenReader book ID.', false);
  const path = '/reads/' + encodeURIComponent(id);
  const read = await request(cred, http, path);
  const length = read.char_count;
  if (read.read_id !== id || typeof length !== 'number' || !Number.isSafeInteger(length) || length <= 0) throw invalid();
  const prior: Checkpoint | null = saved ? JSON.parse(saved) : null;
  const completedAt = typeof read.completed_at_unix === 'number' && read.completed_at_unix > 0
    ? read.completed_at_unix : undefined;
  const raw = read.last_listened_char_offset ?? undefined;
  if (raw !== undefined && (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > length)) throw invalid();
  // Completion can coexist with a last word short of the end. A new offset
  // under the same completion stamp belongs to a reread.
  const finished = completedAt && (prior?.length !== length || prior.completedAt !== completedAt ||
    (prior.offset === length && prior.atFinish === raw));
  const offset = finished ? length : raw ?? (read.marked_as_unread === true ? 0 : undefined);
  if (offset === undefined) throw invalid();
  return { path, offset, length, prior, completedAt, atFinish: finished ? raw : undefined,
    reported: !!finished || raw !== undefined };
}

/** Only the local, explicit import command needs access to the book text. */
export async function mappingSource(cred: SavableCredential, http: HttpTransport, id: string) {
  const { path, length, offset } = await position(cred, http, id);
  const res = await send(http, READER + path + '/simple-html?make_pageable=false', {
    method: 'GET', headers: { Authorization: 'Bearer ' + (await session(cred, http)).bearer },
  });
  if (res.status !== 200) throw new Error('ElevenReader text unavailable (HTTP ' + res.status + ').');
  const bytes = await readCapped(res, 24 * 1024 * 1024);
  if (!bytes) throw new Error('ElevenReader HTML exceeds 24 MiB.');
  return { length, offset, html: bytes.toString('utf8') };
}

const observed = new WeakMap<InboundChange, Listening>();
const readerKey = (p: Place) => fingerprint(JSON.stringify([p.percentage, p.progress]));

// Snapshots belong to a single pairing. A second document may use the same upload.
function checkpoint(ctx: ConnectorContext | undefined, id: string) {
  if (!ctx?.document) return null;
  const row = getMatch(ctx.db, ctx.userId, 'elevenreader', ctx.document);
  return row?.external_id === id ? row.snapshot : null;
}

function remember(ctx: ConnectorContext | undefined, id: string, remote: Listening, local: Place) {
  if (!ctx?.document) return;
  const { offset, length, completedAt, atFinish } = remote;
  const value: Checkpoint = { offset, length, completedAt, atFinish, reader: readerKey(local) };
  const next = JSON.stringify(value);
  if (checkpoint(ctx, id) === next) return;
  ctx.db.prepare(`UPDATE connector_matches SET snapshot = ?
    WHERE user_id = ? AND document = ? AND connector_id = 'elevenreader' AND external_id = ?`)
    .run(next, ctx.userId, ctx.document, id);
}

// ElevenReader has no reliable position timestamp. If exactly one side moved
// since the last agreement, follow it in either direction. On first contact
// or concurrent moves keep the further position, comparing mapped words first.
function reconcile(ctx: ConnectorContext | undefined, id: string,
  { offset, length, prior }: Listening & { prior: Checkpoint | null }, local: Place | null) {
  const readerMoved = !local || prior?.length !== length || readerKey(local) !== prior.reader;
  const listeningMoved = prior?.length !== length || offset !== prior.offset;
  const unchanged = !readerMoved && !listeningMoved;
  // A past pull may have stored a percentage or borrowed a nearby page.
  // Upgrade just that connector row, never the reader's own position.
  const lookup = !unchanged || local?.device_id === 'elevenreader';
  const map = lookup ? readingMap(ctx, id, length) : undefined;
  const progress = map && offset < length ? wordPath(map, offset) : undefined;
  if (unchanged) return { winner: progress && progress !== local?.progress ? 'remote' : 'equal', target: offset, progress };
  const pct = local?.percentage ?? 0;
  const mapped = map && local && pct > 0 && pct < 1 ? wordOffset(map, local.progress) : undefined;
  const target = mapped ?? (pct === 1 ? length : Math.min(length - 1, Math.floor(pct * length + 1e-8)));
  let winner = offset > target ? 'remote' : offset < target ? 'reader' : 'equal';
  if (map && mapped !== undefined && wordOffset(map, progress) === mapped) winner = 'equal';
  if (winner !== 'equal' && readerMoved !== listeningMoved) {
    winner = readerMoved ? 'reader' : 'remote';
  }
  return { winner, target, progress };
}

export const elevenReaderConnector: Connector = {
  id: 'elevenreader', displayName: 'ElevenReader', tier: 2, beta: true,
  capabilities: { read: true, write: true }, carries: ['progress', 'finished'], credentialKind: 'token',

  async validate(cred, http) {
    try {
      await session(cred, http, true);
      const page = await request(cred, http, '/collections/books?page_size=1');
      if (!Array.isArray(page.items)) throw invalid();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof ConnectorOperationError ? e.message : RELINK };
    }
  },

  async revoke(cred) {
    // Drop the local cache only. The session belongs to the user's web browser.
    if (typeof cred.token === 'string') sessions.delete(fingerprint(cred.token));
  },

  async search(cred, query, http) {
    const q = normalizeText(query);
    return (await library(cred, http)).filter(b => b.externalId === query ||
      (q && normalizeText(b.title + ' ' + (b.author ?? '')).includes(q)));
  },

  async match(cred, doc, http) {
    const wanted = extractTitleAuthor(doc);
    if (!wanted) return null;
    const title = normalizeText(wanted.title);
    const author = normalizeAuthor(wanted.author);
    if (!title) return null;
    const matches = (await library(cred, http)).filter(b => normalizeText(b.title) === title &&
      (!author || !b.author || normalizeAuthor(b.author) === author));
    // Two uploads of the same edition can have independent listening histories.
    if (matches.length !== 1) return null;
    const book = matches[0];
    return { ...book, confidence: author && book.author ? 1 : 0.85, queryUsed: wanted.title };
  },

  async pullProgress(cred, match, http, _since, ctx) {
    const id = match.externalId;
    const saved = checkpoint(ctx, id);
    const remote = await position(cred, http, id, saved);
    if (!remote.reported || checkpoint(ctx, id) !== saved) return null;
    const local = ctx?.document ? latestProgress(ctx.db, ctx.userId, ctx.document) : null;
    const { winner, progress } = reconcile(ctx, id, remote, local);
    if (winner === 'equal' && local) remember(ctx, id, remote, local);
    if (winner !== 'remote') return null;
    const { offset, length } = remote;
    const change: InboundChange = { externalId: id, percentage: offset / length, finished: offset === length,
      progress, updatedAtMs: 0, precise: true };
    observed.set(change, remote);
    return change;
  },

  progressStored(match, change, ctx) {
    const remote = observed.get(change);
    const local = ctx.document && latestProgress(ctx.db, ctx.userId, ctx.document);
    if (remote && local) remember(ctx, match.externalId, remote, local);
  },

  async push(cred, match, ev, http, ctx) {
    if (ev.kind !== 'progress' && ev.kind !== 'finished') return { ok: true };
    // CrossPoint labels the last 2% "finished" even with pages left.
    const pct = ev.percentage ?? (ev.kind === 'finished' ? 1 : NaN);
    if (!Number.isFinite(pct) || pct < 0 || pct > 1) {
      return { ok: false, retryable: false, error: 'Invalid reading percentage.' };
    }
    const id = match.externalId;
    const saved = checkpoint(ctx, id);
    const remote = await position(cred, http, id, saved);
    const local = { percentage: pct, progress: ev.progress };
    const { winner, target } = reconcile(ctx, id, remote, local);
    // A user may unlink or select a different upload while the GET is in flight.
    if (ctx) {
      const account = getAccount(ctx.db, ctx.userId, 'elevenreader');
      if (!account?.enabled || account.status !== 'ok' || decryptCredential(account).token !== cred.token ||
          getMatch(ctx.db, ctx.userId, 'elevenreader', ev.document)?.external_id !== match.externalId) {
        throw new ConnectorOperationError('ElevenReader link or book changed. Retry sync.', true);
      }
      const current = latestProgress(ctx.db, ctx.userId, ev.document);
      if (!current || readerKey(current) !== readerKey(local)) return { ok: true };
      if (checkpoint(ctx, id) !== saved) throw new ConnectorOperationError('Position changed. Retry sync.', true);
    }
    if (winner === 'remote') return { ok: true, note: 'Listening position changed. Sync this book to bring that place back.' };
    if (winner === 'reader') {
      await request(cred, http, remote.path, { last_listened_char_offset: target, marked_as_unread: false });
    }
    if (checkpoint(ctx, id) === saved) {
      remember(ctx, id, winner === 'reader' ? { ...remote, offset: target, atFinish: undefined } : remote, local);
    }
    return { ok: true };
  },
};
