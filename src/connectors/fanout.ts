import type { DB } from '../db/db.js';
import { secretsEnabled } from '../crypto/secrets.js';
import { getConnector } from './registry.js';
import { enqueue, highlightQueued } from './queue.js';
import { activeConnectorIds, carriesFor, documentMeta, getMatch } from './store.js';
import { extractTitleAuthor } from './matching.js';
import { nowSeconds } from '../models/sync.js';
import type { Connector, OutboundEvent } from './types.js';
import { scheduleMicroblogClippings } from './microblog-clippings.js';
import { sourceFromClipping } from '../models/crosspaper-attribution.js';

/**
 * Whether it's worth attempting a document on this connector. Metadata-matched
 * services (Hardcover, BookFusion, Audiobookshelf) can only match a book we have
 * title/author for, so a document with no metadata and no existing match would
 * just dead-letter as "no book match" - skip it. Document-keyed connectors (a
 * kosync mirror) always apply. A manual "no match" override also skips.
 */
export function isAttemptable(db: DB, userId: number, conn: Connector, document: string): boolean {
  if (conn.matchBy === 'document') return true;
  const match = getMatch(db, userId, conn.id, document);
  if (match) {
    if (match.external_id != null) return true; // already matched
    if (match.source === 'manual') return false; // explicit "don't sync this"
  }
  // No usable match yet: only attempt if we have metadata to match on.
  return extractTitleAuthor(documentMeta(db, userId, document)) != null;
}

// An append-only service (Hardcover journal quotes) gets a new copy on every push,
// so "Sync now" or a re-uploaded clipping must not send one it already has (#158).
function alreadyQueued(db: DB, userId: number, conn: Connector, ev: OutboundEvent, key: string): boolean {
  return ev.kind === 'highlight' && !!conn.highlightsAppendOnly &&
    highlightQueued(db, userId, conn.id, ev.document, key, ev.highlight);
}

/**
 * Enqueue canonical reading events to every linked connector that carries the
 * event's kind. Best-effort and synchronous-but-cheap (DB inserts only); the
 * queue worker does the network I/O. Never throws into the request path.
 */
function fanOut(
  db: DB,
  userId: number,
  ev: OutboundEvent,
  coalesceKey?: string,
  exceptConnectorId?: string,
  skipDone = false
): void {
  if (!secretsEnabled()) return;
  try {
    for (const connectorId of activeConnectorIds(db, userId)) {
      if (connectorId === 'microblog' && ev.kind === 'highlight') continue;
      if (connectorId === exceptConnectorId) continue; // loop suppression: don't echo to the source
      const conn = getConnector(connectorId);
      if (!conn || !conn.capabilities.write || !carriesFor(db, userId, conn, ev.kind)) continue;
      if (!isAttemptable(db, userId, conn, ev.document)) continue; // no metadata/match: skip
      if (coalesceKey && alreadyQueued(db, userId, conn, ev, coalesceKey)) continue;
      if (skipDone && coalesceKey && db.prepare(`SELECT 1 FROM connector_queue
        WHERE user_id = ? AND connector_id = ? AND document = ? AND kind = ? AND status = 'done'`)
        .get(userId, connectorId, ev.document, coalesceKey)) continue;
      enqueue(db, userId, connectorId, ev, coalesceKey);
    }
  } catch (err) {
    console.error(
      JSON.stringify({ msg: 'fanout enqueue failed', error: err instanceof Error ? err.message : String(err) })
    );
  }
}

export function fanOutProgress(
  db: DB,
  userId: number,
  document: string,
  percentage: number,
  timestamp: number,
  progress?: string,
  positionJson?: string | null,
  exceptConnectorId?: string
): void {
  try {
    scheduleMicroblogClippings(db, userId, document);
  } catch (err) {
    console.error(JSON.stringify({ msg: 'microblog schedule failed', user_id: userId, document,
      error: err instanceof Error ? err.message : String(err) }));
  }
  const finished = percentage >= 0.98;
  let position: Record<string, unknown> | null = null;
  if (positionJson) {
    try {
      position = JSON.parse(positionJson) as Record<string, unknown>;
    } catch {
      position = null;
    }
  }
  fanOut(
    db,
    userId,
    {
      kind: finished ? 'finished' : 'progress',
      document,
      percentage,
      progress,
      position,
      timestamp,
    },
    undefined,
    exceptConnectorId
  );
}

/** Clipping columns a highlight event is built from. */
export interface ClippingHighlightRow {
  text: string;
  note: string | null;
  created_at: number;
  spine_index: number;
  start_offset: number | null;
  end_offset: number | null;
  chapter_title: string;
  source_json?: string | null;
}

export function highlightFromRow(
  r: ClippingHighlightRow,
  meta: { title: string | null; author: string | null }
): NonNullable<OutboundEvent['highlight']> {
  const source = sourceFromClipping(r);
  return {
    text: r.text,
    note: r.note,
    title: meta.title,
    author: meta.author,
    highlightedAt: r.created_at > 0 ? r.created_at : null,
    spine: r.spine_index,
    startOffset: r.start_offset,
    endOffset: r.end_offset,
    chapter: r.chapter_title || null,
    ...(source ? { source } : {}),
  };
}

export function fanOutHighlight(
  db: DB,
  userId: number,
  document: string,
  clippingId: string,
  h: NonNullable<OutboundEvent['highlight']>,
  timestamp: number,
  exceptConnectorId?: string,
  skipDone = false
): void {
  // Per-clipping coalesce key so distinct highlights on one book each queue.
  fanOut(db, userId, { kind: 'highlight', document, timestamp, highlight: h }, `highlight:${clippingId}`, exceptConnectorId, skipDone);
}

/**
 * Backfill a single connector with everything already synced ("Sync now").
 * Enqueues the latest progress per document (and highlights, if it carries
 * them) so a freshly linked service catches up on your history. Coalesce keys
 * match live fan-out, so a later real sync collapses onto the backfilled event.
 * Returns the number of items queued.
 */
export function backfillConnector(db: DB, userId: number, connectorId: string, document?: string): number {
  if (!secretsEnabled()) return 0;
  const conn = getConnector(connectorId);
  if (!conn || !conn.capabilities.write) return 0;
  let queued = 0;

  if (carriesFor(db, userId, conn, 'progress') || carriesFor(db, userId, conn, 'finished')) {
    const rows = db
      .prepare(
        `SELECT p.document, p.percentage, p.progress, p.position, p.updated_at
         FROM progress p
         WHERE p.user_id = ?
           AND p.updated_at = (
             SELECT MAX(p2.updated_at) FROM progress p2
             WHERE p2.user_id = p.user_id AND p2.document = p.document
           )
           AND p.device_id = (
             SELECT MIN(p3.device_id) FROM progress p3
             WHERE p3.user_id = p.user_id AND p3.document = p.document
               AND p3.updated_at = p.updated_at
           )`
      )
      .all(userId) as {
      document: string;
      percentage: number;
      progress: string;
      position: string | null;
      updated_at: number;
    }[];
    for (const r of rows) {
      if (document && r.document !== document) continue;
      const finished = r.percentage >= 0.98;
      const kind = finished ? 'finished' : 'progress';
      if (!carriesFor(db, userId, conn, kind)) continue;
      if (!isAttemptable(db, userId, conn, r.document)) continue; // no metadata/match: skip
      let position: Record<string, unknown> | null = null;
      if (r.position) {
        try {
          position = JSON.parse(r.position) as Record<string, unknown>;
        } catch {
          position = null;
        }
      }
      enqueue(db, userId, connectorId, {
        kind,
        document: r.document,
        percentage: r.percentage,
        progress: r.progress,
        position,
        timestamp: r.updated_at,
      });
      queued++;
    }
  }

  if (connectorId === 'microblog') queued += scheduleMicroblogClippings(db, userId, document);
  if (connectorId !== 'microblog' && carriesFor(db, userId, conn, 'highlight')) {
    const rows = db
      .prepare(
        `SELECT c.id, c.document, c.text, c.note, c.created_at, c.spine_index, c.start_offset, c.end_offset,
                c.chapter_title, c.source_json, d.title, d.author
         FROM clippings c
         LEFT JOIN documents d ON d.user_id = c.user_id AND d.document = c.document
         WHERE c.user_id = ? AND c.deleted = 0`
      )
      .all(userId) as unknown as (ClippingHighlightRow & { id: string; document: string; title: string | null; author: string | null })[];
    for (const r of rows) {
      if (document && r.document !== document) continue;
      if (!isAttemptable(db, userId, conn, r.document)) continue;
      const ev: OutboundEvent = {
        kind: 'highlight',
        document: r.document,
        timestamp: r.created_at || nowSeconds(),
        highlight: highlightFromRow(r, r),
      };
      if (alreadyQueued(db, userId, conn, ev, `highlight:${r.id}`)) continue;
      enqueue(db, userId, connectorId, ev, `highlight:${r.id}`);
      queued++;
    }
  }

  return queued;
}

/**
 * Queue a newly matched book's clippings that never reached this connector. A clipping
 * synced before the book had a title or match was skipped by fan-out; this catches it up.
 */
export function queueUnsentHighlights(db: DB, userId: number, connectorId: string, document: string): number {
  if (!secretsEnabled() || connectorId === 'microblog') return 0;
  const conn = getConnector(connectorId);
  if (!conn || !conn.capabilities.write || !carriesFor(db, userId, conn, 'highlight')) return 0;
  const rows = db
    .prepare(
      `SELECT c.id, c.text, c.note, c.created_at, c.spine_index, c.start_offset, c.end_offset,
              c.chapter_title, c.source_json, d.title, d.author
       FROM clippings c
       LEFT JOIN documents d ON d.user_id = c.user_id AND d.document = c.document
       WHERE c.user_id = ? AND c.document = ? AND c.deleted = 0
         AND NOT EXISTS (SELECT 1 FROM connector_queue q WHERE q.user_id = c.user_id AND q.connector_id = ?
                           AND q.document = c.document AND q.kind = 'highlight:' || c.id
                           -- a clipping that died for want of a match goes again now that there is one
                           AND NOT (q.status = 'dead' AND q.last_error = 'no book match'))`
    )
    .all(userId, document, connectorId) as unknown as (ClippingHighlightRow & { id: string; title: string | null; author: string | null })[];
  for (const r of rows) {
    enqueue(db, userId, connectorId, {
      kind: 'highlight', document, timestamp: r.created_at || nowSeconds(), highlight: highlightFromRow(r, r),
    }, `highlight:${r.id}`);
  }
  return rows.length;
}
