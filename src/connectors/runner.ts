import { statsDocuments } from '../models/merge.js';
import type { DB } from '../db/db.js';
import { nowSeconds } from '../models/sync.js';
import { isCrossPaperEdition } from '../models/crosspaper-counts.js';
import { getConnector, fetchTransport } from './registry.js';
import {
  claimReady,
  enqueue,
  readyRow,
  markDeferred,
  markDone,
  markFailed,
  _internals,
  type QueueRow,
} from './queue.js';
import {
  backfillDocumentMeta,
  decryptCredential,
  documentMeta,
  getAccount,
  getMatch,
  latestPercentage,
  saveMatch,
  setAccountStatus,
  setFirstPullPending,
  setMatchNote,
  stillLinkedAs,
  type AccountRow,
} from './store.js';
import { decideMatch, extractTitleAuthor } from './matching.js';
import { scheduleMicroblogClippings } from './microblog-clippings.js';
import { pollConnector } from './fanin.js';
import { queueUnsentHighlights } from './fanout.js';
import {
  ConnectorOperationError,
  type HttpTransport,
  type Match,
  type OutboundEvent,
} from './types.js';

/**
 * Resolve a connector match for a document, using the cached row when present.
 * Manual matches are authoritative and never recomputed. Missing/auto rows are
 * (re)computed via the connector's own search. Returns null when unmatched.
 */
export async function resolveMatch(
  db: DB,
  connectorId: string,
  userId: number,
  document: string,
  http: HttpTransport,
  ev?: OutboundEvent,
  stillCurrent?: () => boolean
): Promise<Match | null> {
  const connector = getConnector(connectorId);
  const meta = documentMeta(db, userId, document);
  if (connector?.matchBy !== 'document' && isCrossPaperEdition(meta)) return null;
  const cached = getMatch(db, userId, connectorId, document);
  if (cached && cached.source === 'manual') {
    return cached.external_id
      ? {
          externalId: cached.external_id,
          externalEdition: cached.external_edition,
          confidence: cached.confidence,
        }
      : null;
  }
  if (cached && cached.external_id) {
    return {
      externalId: cached.external_id,
      ...(cached.source === 'sidecar' ? { fromSidecar: true } : {}),
      externalEdition: cached.external_edition,
      confidence: cached.confidence,
    };
  }

  const account = getAccount(db, userId, connectorId);
  if (!connector || !account) return null;
  const cred = decryptCredential(account, db);

  let match: Match | null = null;

  // Candidates-first: try the user's "currently reading" list (small, high
  // precision) before falling back to a full catalog search.
  const ta = extractTitleAuthor(meta);
  if (ta && connector.listCurrentlyReading) {
    try {
      const candidates = await connector.listCurrentlyReading(cred, http);
      const decision = decideMatch(ta.title, ta.author, candidates);
      if (decision.accepted && decision.best) {
        const chosen = candidates.find((x) => x.externalId === decision.best!.externalId);
        match = {
          externalId: decision.best.externalId,
          externalEdition: chosen?.edition ?? null,
          confidence: decision.best.score,
          title: chosen?.title,
          author: chosen?.author,
        };
      }
    } catch {
      // Currently-reading lookup is best-effort; fall through to search.
    }
  }

  if (!match) {
    match = await connector.match(cred, meta, http, ev);
  }

  if (!match && ev && connector.createBook) {
    if (stillCurrent && !stillCurrent()) return null;
    match = await connector.createBook(cred, meta, ev, http);
  }

  // Background history imports can still be matching when the user unlinks,
  // replaces credentials, or picks a manual match. Discard the stale result.
  if (stillCurrent && !stillCurrent()) return null;
  const freshAccount = getAccount(db, userId, connectorId);
  const freshMatch = getMatch(db, userId, connectorId, document);
  if (!freshAccount?.enabled || freshAccount.cred_enc !== account.cred_enc ||
      freshMatch?.source !== cached?.source || freshMatch?.external_id !== cached?.external_id ||
      freshMatch?.external_edition !== cached?.external_edition || freshMatch?.updated_at !== cached?.updated_at) return null;
  saveMatch(db, userId, connectorId, document, match, match ? 'auto' : 'none');
  // A resolved match teaches us the book's title/author; keep it for future
  // metadata-less syncs and other connectors.
  if (match) {
    backfillDocumentMeta(db, userId, document, match.title, match.author);
    queueUnsentHighlights(db, userId, connectorId, document);
    // A reader sends a new book's bookmarks before the progress that names it.
    if (connector.carries.includes('bookmark')) enqueue(db, userId, connectorId, { kind: 'bookmark', document, timestamp: nowSeconds() });
  }
  return match;
}

/** Process a single queued event. Returns true if handled (done or dead). */
export async function processRow(db: DB, row: QueueRow, http: HttpTransport): Promise<void> {
  const connector = getConnector(row.connector_id);
  const account = getAccount(db, row.user_id, row.connector_id);
  if (!connector || !account || !account.enabled) {
    // Connector gone or disabled - drop permanently.
    markFailed(db, row, 'connector unavailable or disabled', false);
    return;
  }
  if (account.status === 'needs_reauth') {
    markFailed(db, row, 'account needs reauth', false);
    return;
  }

  const ev = JSON.parse(row.payload) as OutboundEvent;
  const publication = row.connector_id === 'microblog' && ev.kind === 'highlight';
  const originalPost = publication ? db.prepare('SELECT identity FROM microblog_clipping_posts WHERE user_id=? AND document=?')
    .get(row.user_id, row.document) as { identity: string } | undefined : undefined;
  const family = () => JSON.stringify(statsDocuments(db, row.user_id, row.document).sort());
  const originalFamily = ev.kind === 'session' ? family() : null;
  const stillCurrent = () => {
    if (originalFamily) {
      const current = getAccount(db, row.user_id, row.connector_id);
      return !!current?.enabled && current.status !== 'needs_reauth' && current.cred_enc === account.cred_enc &&
        readyRow(db, row.id)?.payload === row.payload && family() === originalFamily;
    }
    return row.connector_id !== 'microblog' || (
      getAccount(db, row.user_id, row.connector_id)?.cred_enc === account.cred_enc && (!originalPost ||
        (db.prepare('SELECT identity FROM microblog_clipping_posts WHERE user_id=? AND document=?').get(row.user_id, row.document) as { identity: string } | undefined)?.identity === originalPost.identity)
    );
  };
  if (row.connector_id === 'microblog' && ev.kind === 'highlight'
      && !getMatch(db, row.user_id, 'microblog', row.document)?.external_id) {
    // Publication intent remains durable; a later matched sync reschedules it.
    markDone(db, row);
    return;
  }
  if (connector.shouldPush?.(
    ev,
    latestPercentage(db, row.user_id, row.document)
  ) === false) {
    markDone(db, row);
    return;
  }

  const before = getMatch(db, row.user_id, row.connector_id, row.document);
  if (connector.busyUntil) {
    // resolveMatch() looks the book up only without a usable cached match.
    const matched = !!before && (before.source === 'manual' || !!before.external_id);
    let until: number | null = null;
    try {
      until = await connector.busyUntil(decryptCredential(account, db), ev, http, matched);
    } catch {
      until = null; // the push itself reports a real problem
    }
    if (until != null) {
      markDeferred(db, row, until);
      return;
    }
  }

  let match: Match | null;
  // A match whose first pull failed is still new: pull before pushing over the service's place.
  const wasMatched = !!before?.external_id && !before.first_pull_pending;
  try {
    match = await resolveMatch(db, row.connector_id, row.user_id, row.document, http, ev, originalFamily ? stillCurrent : undefined);
    if (!stillCurrent()) return;
  } catch (err) {
    if (!stillCurrent()) return;
    failOperation(db, row, account, err, 'match failed');
    return;
  }
  const canPull = !!connector.pullProgress && connector.capabilities.read;
  const pushesPosition = ev.kind === 'progress' || ev.kind === 'finished';
  // Highlights and reading totals push no position, so the first position event after them still pulls first.
  if (match && !wasMatched && !pushesPosition && canPull) {
    setFirstPullPending(db, row.user_id, row.connector_id, row.document, true);
  }
  // A new match may point at a book already read elsewhere: pull its place first, like Sync now.
  if (match && !wasMatched && pushesPosition && canPull) {
    try {
      const applied = await pollConnector(db, row.user_id, row.connector_id, http,
        { document: row.document, throwOnError: true, firstContact: true, positionOnly: true });
      setFirstPullPending(db, row.user_id, row.connector_id, row.document, false);
      if (applied > 0) {
        markDone(db, row); // the service's place won; pushing this event would move it back
        return;
      }
    } catch (err) {
      setFirstPullPending(db, row.user_id, row.connector_id, row.document, true);
      failOperation(db, row, account, err, 'pull before first push failed');
      return;
    }
    // Unlinked, replaced or matched again while the pull ran: this push would go to the old book.
    if (getMatch(db, row.user_id, row.connector_id, row.document)?.external_id !== match.externalId) return;
  }
  // A position pulled from this service since the event was made (say, on first contact
  // from a progress request) is the newer one; pushing the event would move the service back.
  if (match && pushesPosition) {
    const own = db.prepare('SELECT updated_at FROM progress WHERE user_id = ? AND document = ? AND device_id = ?')
      .get(row.user_id, row.document, row.connector_id) as { updated_at: number } | undefined;
    if (own && own.updated_at > ev.timestamp) {
      markDone(db, row);
      return;
    }
  }
  const cred = decryptCredential(account, db);
  try {
    const result = match
      ? await connector.push(cred, match, ev, http, {
          db, userId: row.user_id, document: row.document,
          canPush: () => stillCurrent() &&
            getMatch(db, row.user_id, row.connector_id, row.document)?.external_id === match.externalId,
        })
      : unmatchedNow(db, row, account.cred_enc)
        ? await connector.pushUnmatched?.(cred, documentMeta(db, row.user_id, row.document), ev, http)
        : null;
    if (!stillCurrent()) return;
    if (!result) {
      // Unmatched documents can't be pushed; drop this event (a later manual
      // match + fresh sync will re-enqueue). Not an error state.
      markFailed(db, row, 'no book match', false);
      return;
    }
    if (result.ok) {
      // Persist (or clear) the per-book condition so the review UI can show it.
      // A push without a position says nothing about progress, so it keeps the current note unless it sets one.
      if (pushesPosition || result.note !== undefined) {
        setMatchNote(db, row.user_id, row.connector_id, row.document, result.note ?? null);
      }
      markDone(db, row);
      // A progress push may have established the first match, or a clipping
      // may have arrived while publication was in flight.
      if (row.connector_id === 'microblog') {
        try {
          scheduleMicroblogClippings(db, row.user_id, row.document);
        } catch (err) {
          console.error(JSON.stringify({ msg: 'microblog schedule failed', user_id: row.user_id, document: row.document,
            error: err instanceof Error ? err.message : String(err) }));
        }
      }
      return;
    }
    // A refusal of a link that has since been replaced says nothing about the new one: the row goes again with it.
    if (!stillLinkedAs(db, account)) return;
    if (result.needsReauth) {
      setAccountStatus(db, row.user_id, row.connector_id, 'needs_reauth', result.error);
    }
    logPushFailure(row, result.error, result.retryable);
    markFailed(db, row, result.error, result.retryable);
  } catch (err) {
    if (!stillCurrent()) return;
    failOperation(db, row, account, err, 'push failed');
  }
}

/** True only when matching ran and found nothing: not an opt-out, an unlink, or a discarded stale lookup. */
function unmatchedNow(db: DB, row: QueueRow, credEnc: string): boolean {
  const account = getAccount(db, row.user_id, row.connector_id);
  const current = getMatch(db, row.user_id, row.connector_id, row.document);
  return !!account?.enabled && account.cred_enc === credEnc && current?.source === 'none' && !current.external_id;
}

function failOperation(db: DB, row: QueueRow, account: AccountRow, err: unknown, prefix: string): void {
  if (!stillLinkedAs(db, account)) return;
  const error = `${prefix}: ${errStr(err)}`;
  const retryable = err instanceof ConnectorOperationError ? err.retryable : true;
  if (err instanceof ConnectorOperationError && err.needsReauth) {
    setAccountStatus(db, row.user_id, row.connector_id, 'needs_reauth', err.message);
  }
  logPushFailure(row, error, retryable);
  markFailed(db, row, error, retryable);
}

/** Surface a push failure in stdout (Railway/Docker logs), not just the DB row. */
function logPushFailure(row: QueueRow, error: string | undefined, retryable: boolean): void {
  console.error(
    JSON.stringify({
      msg: 'connector push failed',
      connector: row.connector_id,
      user_id: row.user_id,
      document: row.document,
      kind: row.kind,
      attempts: row.attempts + 1,
      outcome: retryable && row.attempts + 1 < _internals.MAX_ATTEMPTS ? 'retry' : 'dead',
      error: error ?? 'unknown',
    })
  );
}

/**
 * Drain up to `limit` ready events. One user's events run in order; different users run
 * side by side, so a user's slow or dead server never holds up everyone else's sync.
 */
export async function drainQueue(
  db: DB,
  http: HttpTransport = fetchTransport,
  limit = 50,
  now = nowSeconds(),
  parallel = 8
): Promise<number> {
  const rows = claimReady(db, limit, now);
  const byUser = new Map<number, QueueRow[]>();
  for (const row of rows) byUser.set(row.user_id, [...(byUser.get(row.user_id) ?? []), row]);
  const users = [...byUser.values()];
  const work = async () => {
    for (let mine = users.shift(); mine; mine = users.shift()) {
      for (const claimed of mine) {
        // An earlier row's pull may have fanned out a newer event into this one.
        const row = readyRow(db, claimed.id, now);
        if (row) await processRow(db, row, http);
      }
    }
  };
  // Settle every worker before reporting a failure, so the next drain never overlaps this one.
  const failed = (await Promise.allSettled(Array.from({ length: Math.min(parallel, users.length) }, work)))
    .find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
  return rows.length;
}

function errStr(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Start a periodic drain loop; returns a stop function. */
export function startQueueWorker(db: DB, intervalMs = 15_000): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return; // never overlap drains
    running = true;
    try {
      await drainQueue(db);
    } catch (err) {
      console.error(JSON.stringify({ msg: 'queue drain error', error: errStr(err) }));
    } finally {
      running = false;
    }
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return () => clearInterval(timer);
}
