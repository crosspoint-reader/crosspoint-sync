import { randomUUID } from 'node:crypto';
import { withTransaction, type DB } from '../db/db.js';
import { nowSeconds } from '../models/sync.js';
import type { OutboundEvent } from './types.js';

/**
 * Coalescing retry queue for connector fan-out. One pending row per
 * (user, connector, document, kind): a newer event of the same kind replaces
 * the older pending one, so bursts of progress syncs collapse to the latest.
 */

const MAX_ATTEMPTS = 8;
// Exponential backoff in seconds, capped; index by attempt count.
const BACKOFF = [30, 120, 300, 900, 3600, 10800, 43200, 86400];

export interface QueueRow {
  id: number;
  user_id: number;
  connector_id: string;
  document: string;
  kind: string;
  payload: string;
  attempts: number;
  status: string;
  next_try_at: number;
  last_error: string | null;
}

/**
 * Enqueue an event. The queue `kind` column doubles as the coalescing key: a
 * later event with the same (user, connector, document, kind) replaces the
 * pending one. Progress uses the bare event kind (collapse bursts to latest);
 * highlights pass a per-item coalesceKey so distinct highlights on the same book
 * don't overwrite each other. The stored payload always carries the real
 * OutboundEvent, whose `.kind` drives connector dispatch.
 */
export function enqueue(
  db: DB,
  userId: number,
  connectorId: string,
  ev: OutboundEvent,
  coalesceKey: string = ev.kind,
  now = nowSeconds()
): void {
  // Session events reference mutable history. Even an identical Sync now
  // must survive completion of an older push with the same last timestamp.
  const payload = ev.kind === 'session' ? { ...ev, syncId: randomUUID() } : ev;
  db.prepare(
    `INSERT INTO connector_queue
       (user_id, connector_id, document, kind, payload, attempts, status, next_try_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?)
     ON CONFLICT(user_id, connector_id, document, kind) DO UPDATE SET
       payload = excluded.payload,
       attempts = 0,
       status = 'pending',
       next_try_at = excluded.next_try_at,
       last_error = NULL,
       updated_at = excluded.updated_at`
  ).run(userId, connectorId, ev.document, coalesceKey, JSON.stringify(payload), now, now, now);
}

// Oldest first. A book's due position still goes before that book's highlights, since adding a
// highlight can make a service's copy look newer; other books never hold them back. Due positions
// are grouped by book once per drain, so a large highlight backlog costs one pass, not one per row.
const CLAIM_READY = `WITH due_positions AS (
         SELECT user_id, connector_id, document, MAX(next_try_at) AS at FROM connector_queue
         WHERE status = 'pending' AND next_try_at <= ? AND kind NOT LIKE 'highlight:%'
         GROUP BY user_id, connector_id, document
       )
       SELECT q.id, q.user_id, q.connector_id, q.document, q.kind, q.payload, q.attempts, q.status, q.next_try_at, q.last_error
       FROM connector_queue q
       LEFT JOIN due_positions d ON d.user_id = q.user_id AND d.connector_id = q.connector_id AND d.document = q.document
       WHERE q.status = 'pending' AND q.next_try_at <= ?
       ORDER BY CASE WHEN q.kind LIKE 'highlight:%' THEN MAX(q.next_try_at, COALESCE(d.at, 0)) ELSE q.next_try_at END,
         q.kind LIKE 'highlight:%', q.next_try_at, q.id
       LIMIT ?`;

export function claimReady(db: DB, limit: number, now = nowSeconds()): QueueRow[] {
  return db.prepare(CLAIM_READY).all(now, now, limit) as unknown as QueueRow[];
}

// Status updates match the payload that was processed: a newer event that replaced the row
// meanwhile (say, from a pull's fan-out during the push) stays pending.
export function markDone(db: DB, row: Pick<QueueRow, 'id' | 'payload'>, now = nowSeconds()): void {
  db.prepare(`UPDATE connector_queue SET status = 'done', updated_at = ? WHERE id = ? AND payload = ?`)
    .run(now, row.id, row.payload);
}

/** Whether a position of this book still waits to be sent to the service. */
export function positionWaiting(db: DB, userId: number, connectorId: string, document: string): boolean {
  return !!db.prepare(
    `SELECT 1 FROM connector_queue WHERE user_id = ? AND connector_id = ? AND document = ?
       AND kind IN ('progress', 'finished') AND status = 'pending'`
  ).get(userId, connectorId, document);
}

/** Whether this clipping was delivered, or an equivalent payload is still queued. */
export function highlightQueued(
  db: DB,
  userId: number,
  connectorId: string,
  document: string,
  kind: string,
  h: OutboundEvent['highlight']
): boolean {
  const row = db.prepare(
    `SELECT payload, status FROM connector_queue
     WHERE user_id = ? AND connector_id = ? AND document = ? AND kind = ? AND status IN ('done', 'pending')`
  ).get(userId, connectorId, document, kind) as { payload: string; status: string } | undefined;
  if (!row) return false;
  const prev = (JSON.parse(row.payload) as OutboundEvent).highlight;
  return prev?.text === h?.text && (prev?.note ?? null) === (h?.note ?? null) &&
    (row.status === 'done' || JSON.stringify(prev?.source ?? null) === JSON.stringify(h?.source ?? null));
}

/** The row as it stands now, if it is still pending and due. */
export function readyRow(db: DB, id: number, now = nowSeconds()): QueueRow | undefined {
  return db.prepare(
    `SELECT id, user_id, connector_id, document, kind, payload, attempts, status, next_try_at, last_error
     FROM connector_queue WHERE id = ? AND status = 'pending' AND next_try_at <= ?`
  ).get(id, now) as unknown as QueueRow | undefined;
}

/** Put a row off until `at` without counting an attempt (the service was busy, nothing was sent). */
export function markDeferred(db: DB, row: Pick<QueueRow, 'id' | 'payload'>, at: number, now = nowSeconds()): void {
  db.prepare(`UPDATE connector_queue SET next_try_at = ?, updated_at = ? WHERE id = ? AND payload = ? AND status = 'pending'`)
    .run(Math.max(at, now + 1), now, row.id, row.payload);
}

/** Record a failed attempt: reschedule with backoff, or dead-letter past the cap. */
export function markFailed(
  db: DB,
  row: QueueRow,
  error: string,
  retryable: boolean,
  now = nowSeconds()
): void {
  const attempts = row.attempts + 1;
  if (!retryable || attempts >= MAX_ATTEMPTS) {
    db.prepare(
      `UPDATE connector_queue SET status = 'dead', attempts = ?, last_error = ?, updated_at = ? WHERE id = ? AND payload = ?`
    ).run(attempts, error.slice(0, 500), now, row.id, row.payload);
    return;
  }
  const backoff = BACKOFF[Math.min(attempts - 1, BACKOFF.length - 1)];
  db.prepare(
    `UPDATE connector_queue SET attempts = ?, last_error = ?, next_try_at = ?, updated_at = ? WHERE id = ? AND payload = ?`
  ).run(attempts, error.slice(0, 500), now + backoff, now, row.id, row.payload);
}

export const STATS_QUEUE_PREFIX = 'stats:';

/** Forget what was sent as reading time to a connector, so a different account starts from nothing. */
export function purgeStatsQueue(db: DB, userId: number, connectorId: string): void {
  db.prepare(`DELETE FROM connector_queue WHERE user_id = ? AND connector_id = ? AND kind LIKE ?`).run(
    userId,
    connectorId,
    `${STATS_QUEUE_PREFIX}%`
  );
}

/** Forget one book's reading totals, queued and sent, when its reading is kept apart from the book it merged into. */
export function purgeDocumentStats(db: DB, userId: number, document: string): void {
  db.prepare(`DELETE FROM connector_queue WHERE user_id = ? AND document = ? AND kind LIKE ?`).run(
    userId,
    document,
    `${STATS_QUEUE_PREFIX}%`
  );
}

/** Drop a queued row entirely (e.g. connector unlinked). */
export function purgeConnector(db: DB, userId: number, connectorId: string): void {
  db.prepare(`DELETE FROM connector_queue WHERE user_id = ? AND connector_id = ?`).run(
    userId,
    connectorId
  );
}

export function queueDepth(db: DB, userId: number, connectorId: string): { pending: number; dead: number } {
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END) AS dead
       FROM connector_queue WHERE user_id = ? AND connector_id = ?`
    )
    .get(userId, connectorId) as { pending: number | null; dead: number | null };
  return { pending: row.pending ?? 0, dead: row.dead ?? 0 };
}

/** Account-scoped delivery errors, grouped so one bad book cannot flood Settings. */
// Given-up items stop showing after this long; still-retrying ones always show.
const ERROR_SHOW_DEAD_FOR = 14 * 86400;

/** The newest failure messages for a connector, each with the books it hit.
 *  Progress and finished events count as one per book; clippings count each. */
export function queueErrors(
  db: DB, userId: number, connectorId: string, now = nowSeconds()
): { kind: 'book' | 'clipping'; message: string; count: number; titles: string[] }[] {
  const rows = db.prepare(`SELECT CASE WHEN q.kind LIKE 'highlight%' THEN 'clipping' ELSE 'book' END AS kind,
      q.last_error AS message,
      CASE WHEN q.kind LIKE 'highlight%' THEN COUNT(*) ELSE COUNT(DISTINCT q.document) END AS count,
      json_group_array(DISTINCT COALESCE(d.title, d.filename, 'Untitled book')) AS titles
    FROM connector_queue q
    LEFT JOIN documents d ON d.user_id = q.user_id AND d.document = q.document
    WHERE q.user_id = ? AND q.connector_id = ? AND q.last_error IS NOT NULL
      AND (q.status = 'pending' OR (q.status = 'dead' AND q.updated_at >= ?))
    GROUP BY 1, q.last_error
    ORDER BY MAX(q.updated_at) DESC, q.last_error LIMIT 3`)
    .all(userId, connectorId, now - ERROR_SHOW_DEAD_FOR) as { kind: 'book' | 'clipping'; message: string; count: number; titles: string }[];
  return rows.map((r) => ({ ...r, titles: (JSON.parse(r.titles) as string[]).sort() }));
}

export const _internals = { MAX_ATTEMPTS, BACKOFF, CLAIM_READY, withTransaction };
