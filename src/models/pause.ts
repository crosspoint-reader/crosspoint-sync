import { progressOrder } from './changes.js';
import type { DB } from '../db/db.js';
import { nowSeconds } from './sync.js';
import { completedBookStatsSql } from './stats.js';
import { fanOutStatus } from '../connectors/fanout.js';

export const AUTO_PAUSE_DAYS = 30;
// Matches the derived "finished" in GET /progress.
const FINISHED = 0.98;

// The user's auto-pause window in days (users.auto_pause_days, NULL = default, 0 = off).
const daysSql = (user: string) => `(SELECT COALESCE(auto_pause_days, ${AUTO_PAUSE_DAYS}) FROM users WHERE id = ${user})`;

export function autoPauseDays(db: DB, userId: number): number {
  return (db.prepare(`SELECT ${daysSql('?')} AS days`).get(userId) as { days: number }).days;
}

/**
 * Pause books in progress (status unset or 'reading') whose position hasn't
 * moved (progress_log) for the user's auto-pause days. Scoped to one user, or
 * one book; all users when userId is omitted (the daily sweep).
 */
export function autoPause(db: DB, opts: { userId?: number; document?: string } = {}, now = nowSeconds()): number {
  // Plain equality only: "? IS NULL OR col = ?" makes SQLite scan all of progress_log on every call.
  const scope: [string, number | string][] = [];
  if (opts.userId != null) scope.push(['l.user_id = ?', opts.userId]);
  if (opts.document != null) scope.push(['l.document = ?', opts.document]);
  const changed = db.prepare(
    `INSERT INTO documents (user_id, document, status, status_at, pause_reason, updated_at)
     SELECT l.user_id, l.document, 'paused', ?, 'auto', ?
       FROM progress_log l
      ${scope.length ? 'WHERE ' + scope.map(([sql]) => sql).join(' AND ') : ''}
      GROUP BY l.user_id, l.document
     HAVING ${daysSql('l.user_id')} > 0
        AND MAX(l.at) < ? - ${daysSql('l.user_id')} * 86400
        AND NOT ${completedBookStatsSql('l.user_id', 'l.document')}
        AND (SELECT p.percentage FROM progress p WHERE p.user_id = l.user_id AND p.document = l.document
              ORDER BY ${progressOrder('p')} LIMIT 1) < ${FINISHED}
     ON CONFLICT(user_id, document) DO UPDATE SET
       status = 'paused', status_at = excluded.status_at, pause_reason = 'auto'
      WHERE documents.status IS NULL OR documents.status = 'reading'
     RETURNING user_id, document`
  ).all(now, now, ...scope.map(([, value]) => value), now) as { user_id: number; document: string }[];
  for (const r of changed) fanOutStatus(db, r.user_id, r.document, now);
  return changed.length;
}

/**
 * Change the user's auto-pause days (null = default, 0 = off). Books it had
 * auto-paused that the new window no longer covers go back to reading; then the
 * new window is applied.
 */
export function setAutoPauseDays(db: DB, userId: number, days: number | null, now = nowSeconds()): void {
  db.prepare('UPDATE users SET auto_pause_days = ? WHERE id = ?').run(days, userId);
  const resumed = db.prepare(
    `UPDATE documents SET status = NULL, status_at = ?, pause_reason = NULL
      WHERE user_id = ? AND status = 'paused' AND pause_reason = 'auto'
        AND (${daysSql('documents.user_id')} = 0
             OR (SELECT MAX(l.at) FROM progress_log l WHERE l.user_id = documents.user_id AND l.document = documents.document)
                >= ? - ${daysSql('documents.user_id')} * 86400)
     RETURNING document`
  ).all(now, userId, now) as { document: string }[];
  for (const r of resumed) fanOutStatus(db, userId, r.document, now);
  autoPause(db, { userId }, now);
}

/** New progress unpauses a book, whoever paused it (pause_reason is kept for when that changes). */
export function autoUnpause(db: DB, userId: number, document: string, at: number): void {
  const changed = db.prepare(
    `UPDATE documents SET status = NULL, status_at = ?, pause_reason = NULL
      WHERE user_id = ? AND document = ? AND status = 'paused' AND status_at <= ?`
  ).run(at, userId, document, at).changes;
  if (changed) fanOutStatus(db, userId, document, at);
}

/** Reaching the end finishes a book the user had marked Reading: the manual
 *  Reading is cleared so the status derives from progress (finished at FINISHED).
 *  Paused, DNF and Finished are left alone. Only called when the position moved,
 *  so a re-read marked Reading isn't flipped back by a re-sync of the old 100%. */
export function autoFinish(db: DB, userId: number, document: string, percentage: number, at: number): void {
  if (percentage < FINISHED) return;
  db.prepare(
    `UPDATE documents SET status = NULL, status_at = ?
      WHERE user_id = ? AND document = ? AND status = 'reading' AND status_at <= ?`
  ).run(at, userId, document, at);
}
