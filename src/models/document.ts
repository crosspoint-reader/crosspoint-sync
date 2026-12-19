import { withTransaction, type DB } from '../db/db.js';

/**
 * Every table that holds per-(user, document) reading data. Removing a book
 * means clearing all of them: the dashboard lists books straight off `progress`,
 * so leaving bookmarks/clippings/stats behind would strand rows no UI can reach.
 * Ordered children-first; nothing here has FK dependencies, but it keeps the
 * intent obvious next to the account-level delete in routes/account.ts.
 */
const DOCUMENT_TABLES = [
  'microblog_clipping_selections',
  'microblog_clipping_posts',
  'connector_queue',
  'connector_matches',
  'readwise_books_matches',
  'reader_history_pages',
  'stats_device_book',
  'stats_device_book_day',
  'stats_counter_snapshots',
  'stats_counter_days',
  'clippings',
  'bookmarks',
  'progress_samples',
  'progress_log',
  'progress',
  'documents',
] as const;

/** True when the user has any stored data at all for this document. */
export function hasDocumentData(db: DB, userId: number, document: string): boolean {
  for (const table of DOCUMENT_TABLES) {
    const row = db
      .prepare(`SELECT 1 FROM ${table} WHERE user_id = ? AND document = ? LIMIT 1`)
      .get(userId, document);
    if (row) return true;
  }
  return false;
}

/** The tables above that hold the user's own reading, not connector bookkeeping. */
const READING_TABLES = DOCUMENT_TABLES.filter(
  (t) => t !== 'readwise_books_matches' && !t.startsWith('connector_') && !t.startsWith('microblog_')
);

/**
 * True when the user has read or synced this document: progress, metadata, stats,
 * highlights or bookmarks. Connector matches and queued events alone don't count.
 */
export function hasReadingData(db: DB, userId: number, document: string): boolean {
  for (const table of READING_TABLES) {
    const row = db
      .prepare(`SELECT 1 FROM ${table} WHERE user_id = ? AND document = ? LIMIT 1`)
      .get(userId, document);
    if (row) return true;
  }
  return false;
}

/**
 * Permanently delete one book's synced data for a user: kosync progress (all
 * devices), position samples, bookmarks, clippings, per-book stats, connector
 * matches and any queued connector events. Returns the number of rows removed.
 *
 * Bookmarks and clippings are hard-deleted rather than tombstoned - the book is
 * gone, so there is nothing left for a device to delta-sync against. A device
 * that still holds the book simply re-uploads it on the next sync.
 */
export function deleteDocumentData(db: DB, userId: number, document: string): number {
  let rows = 0;
  withTransaction(db, () => {
    for (const table of DOCUMENT_TABLES) {
      const result = db
        .prepare(`DELETE FROM ${table} WHERE user_id = ? AND document = ?`)
        .run(userId, document);
      rows += Number(result.changes);
    }
    // Stats stay under the hash a device uploaded them with, so merged-in
    // copies still hold their own rows.
    for (const table of ['reader_history_pages', 'stats_device_book', 'stats_device_book_day', 'stats_counter_snapshots', 'stats_counter_days']) {
      const aliasStats = db
        .prepare(
          `DELETE FROM ${table} WHERE user_id = ? AND document IN
             (SELECT alias FROM document_aliases WHERE user_id = ? AND document = ?)`
        )
        .run(userId, userId, document);
      rows += Number(aliasStats.changes);
    }
    // Only pending rows are safe to forget. Keep evidence of possible remote writes.
    const cancelled = db.prepare(`DELETE FROM readwise_books_session_exports WHERE user_id=? AND state='pending'
      AND (document=? OR document IN (SELECT alias FROM document_aliases WHERE user_id=? AND document=?))`)
      .run(userId, document, userId, document);
    rows += Number(cancelled.changes);
    // Merge mappings in either direction die with the book too.
    const aliasResult = db
      .prepare('DELETE FROM document_aliases WHERE user_id = ? AND (alias = ? OR document = ?)')
      .run(userId, document, document);
    rows += Number(aliasResult.changes);
    // Provider sessions are keyed by external book, shared by duplicate matches.
    // Remove them only when no remaining document references that book.
    const imported = db.prepare(`DELETE FROM bookorbit_stats_sync WHERE user_id = ? AND NOT EXISTS (
      SELECT 1 FROM connector_matches m WHERE m.user_id = bookorbit_stats_sync.user_id
      AND m.connector_id = 'bookorbit' AND m.external_id = bookorbit_stats_sync.external_id)`)
      .run(userId);
    rows += Number(imported.changes);
  });
  return rows;
}
