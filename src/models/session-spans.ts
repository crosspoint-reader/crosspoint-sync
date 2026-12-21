import type { DB } from '../db/db.js';
import { resolveDocument, statsDocuments } from './merge.js';
import type { ReadingSession } from './reading-sessions.js';

export type SessionSpan = Pick<ReadingSession, 'started_at' | 'ended_at' | 'seconds'>;

// Within each overlapping group, find the least reading consistent with
// every timer. Work backwards by start and put required seconds as early
// as possible, so earlier sessions can reuse them but never count them twice.
function minimumReading(sessions: SessionSpan[]): number {
  const active: { start: number; end: number }[] = [];
  for (let j = sessions.length - 1; j >= 0; j--) {
    const { started_at: start, ended_at, seconds } = sessions[j];
    let needed = seconds;
    for (let k = active.length - 1; k >= 0 && active[k].start < ended_at && needed > 0; k--) {
      needed -= Math.min(active[k].end, ended_at) - active[k].start;
    }
    if (needed <= 0) continue;
    // Fill only the gaps, skipping time already counted.
    let end = start + needed;
    while (active.length && active.at(-1)!.start <= end) {
      const covered = active.pop()!;
      end += covered.end - covered.start;
    }
    active.push({ start, end });
  }
  return active.reduce((sum, a) => sum + a.end - a.start, 0);
}

/** Combine overlapping spans ordered by start time. */
export function coalesce(sessions: SessionSpan[]): SessionSpan[] {
  const spans: SessionSpan[] = [];
  for (let i = 0; i < sessions.length;) {
    const first = i;
    const span = { ...sessions[i++] };
    while (i < sessions.length && sessions[i].started_at < span.ended_at) {
      span.ended_at = Math.max(span.ended_at, sessions[i++].ended_at);
    }
    if (i > first + 1) span.seconds = minimumReading(sessions.slice(first, i));
    spans.push(span);
  }
  return spans;
}

/** Join nearby spans ordered by start time, excluding pauses from reading time. */
export function groupSessions(sessions: SessionSpan[], gapSeconds: number): SessionSpan[] {
  const groups: SessionSpan[] = [];
  for (const s of coalesce(sessions)) {
    const last = groups.at(-1);
    if (last && s.started_at - last.ended_at < gapSeconds) {
      last.seconds += s.seconds;
      last.ended_at = s.ended_at;
    } else groups.push(s);
  }
  return groups;
}

/** Canonical books with local reading history, before applying any cutoff. */
export function sessionDocuments(db: DB, userId: number): string[] {
  const read = db.prepare(`SELECT document FROM reading_sessions WHERE user_id = ?
    UNION SELECT document FROM reader_history_pages WHERE user_id = ?`).all(userId, userId) as { document: string }[];
  return [...new Set(read.map(r => resolveDocument(db, userId, r.document)))];
}

/** Raw spans ordered by start. Firmware includes the cutoff, page groups must start later. */
export function readingSpans(db: DB, userId: number, document: string, since: number, gapSeconds: number): SessionSpan[] {
  const documents = statsDocuments(db, userId, document);
  const keys = documents.map(() => '?').join(',');
  const sessions = db.prepare(`SELECT started_at, ended_at, seconds FROM reading_sessions WHERE user_id = ?
    AND document IN (${keys}) AND started_at >= ? ORDER BY started_at`)
    .all(userId, ...documents, since) as unknown as SessionSpan[];
  // Skip the entire KOReader group already underway at the cutoff.
  const pages = db.prepare(`SELECT start_time AS started_at, start_time + duration AS ended_at, duration AS seconds
    FROM reader_history_pages WHERE user_id = ? AND document IN (${keys})
    AND duration > 0 ORDER BY start_time`).all(userId, ...documents) as unknown as SessionSpan[];
  let skippedEnd = 0;
  for (const page of pages) {
    if (page.started_at <= since || page.started_at - skippedEnd < gapSeconds) {
      skippedEnd = Math.max(skippedEnd, page.ended_at);
    } else sessions.push(page);
  }
  if (pages.length) sessions.sort((a, b) => a.started_at - b.started_at);
  return sessions;
}
