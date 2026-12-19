import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { withTransaction, type DB } from '../../db/db.js';
import type { AppEnv } from '../../auth/middleware.js';
import { AccountImportError } from '../../models/account-data.js';
import { HISTORY_DEVICE, importHistory, prepareHistory, type History } from '../../models/koinsight-import.js';
import { resolveDocument, statsDocuments } from '../../models/merge.js';
import { bookStatsFor, fanOutBookStats, fanOutSessions, statsSince, type StatsBaseline } from '../../connectors/fanout.js';
import { FINISHED_AT } from '../../models/activity.js';

const MAX_PAGES = 20_000;
const HISTORY_LABEL = 'KOReader';
// Page records older than this are history being filled in, not reading to report as new.
const RECENT_READING_SECONDS = 2 * 86400;

const midnight = (date: string) => Date.parse(`${date}T00:00:00Z`) / 1000;
const isDate = (v: unknown): v is string => typeof v === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(v)
  && Number.isFinite(midnight(v)) && new Date(midnight(v) * 1000).toISOString().startsWith(v);

/** When the calendar day starting at `day` (UTC midnight) begins in `timezone`. */
function localMidnight(day: number, timezone: string): number {
  const format = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: 'numeric',
    day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const offset = (at: number) => {
    const p = Object.fromEntries(format.formatToParts(at * 1000).map(x => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 - at;
  };
  // A second pass settles days where the offset changes (DST).
  return day - offset(day - offset(day));
}

/** KOReader's Finished mark from the book's sidecar, dated by the reader's local day. It
 *  finishes the book unless the user set a status after that day, or a device has since moved the
 *  book back from the end (a re-read). Auto and history pauses aren't the user's choice. */
function koreaderFinish(db: DB, userId: number, document: string, marked: string, timezone: string): string | null {
  const after = localMidnight(midnight(marked) + 86400, timezone);
  const stored = db.prepare('SELECT status, status_at, pause_reason FROM documents WHERE user_id = ? AND document = ?')
    .get(userId, document) as { status: string | null; status_at: number | null; pause_reason: string | null } | undefined;
  if (stored?.status === 'finished') return null;
  const automatic = stored?.status === 'paused' && stored.pause_reason !== 'manual';
  if (!automatic && (stored?.status_at ?? 0) >= after) return null;
  const reread = db.prepare(`SELECT 1 FROM progress_log WHERE user_id = ? AND document = ? AND device_id != ?
    AND at >= ? AND percentage < ? LIMIT 1`).get(userId, document, HISTORY_DEVICE, after, FINISHED_AT);
  return reread ? null : marked;
}

/** Whether the book's stored history stats still match its finished status and date, which the
 *  user can change in Sync between uploads. */
function finishUnchanged(db: DB, userId: number, document: string): boolean {
  const meta = db.prepare('SELECT status, finished_date FROM documents WHERE user_id = ? AND document = ?')
    .get(userId, document) as { status: string | null; finished_date: number | null } | undefined;
  const row = db.prepare('SELECT payload FROM stats_device_book WHERE user_id = ? AND device_id = ? AND document = ?')
    .get(userId, HISTORY_DEVICE, document) as { payload: string } | undefined;
  if (!meta || !row) return false;
  const snapshot = JSON.parse(row.payload) as { completed: boolean; finished_date: number };
  const finished = meta.status === 'finished';
  return snapshot.completed === finished && (!finished || !meta.finished_date || snapshot.finished_date === Math.floor(Number(meta.finished_date) / 86400) * 86400);
}

export function koreaderRoutes(db: DB): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // One complete book per request. Retrying after a partial library upload is safe.
  app.post('/stats/koreader', bodyLimit({ maxSize: 4 * 1024 * 1024 }), async (c) => {
    let body;
    try { body = await c.req.json(); } catch { return c.json({ message: 'Invalid JSON.' }, 400); }
    const book = body?.book;
    const pages = body?.pages;
    if (body?.version !== 1 || typeof body.timezone !== 'string' || body.timezone.length > 100 ||
        !book || typeof book.md5 !== 'string' || !/^[a-f0-9]{32}$/.test(book.md5) ||
        [book.title, book.authors].some(v => v !== null && (typeof v !== 'string' || v.length > 4096)) ||
        !Array.isArray(pages) || !pages.length || pages.length > MAX_PAGES) {
      return c.json({ message: 'Send a book, time zone and 1–20,000 page records (version 1).' }, 400);
    }
    // Checked up front: a resend with nothing new returns before the import would check it.
    try { new Intl.DateTimeFormat('en-CA', { timeZone: body.timezone }); } catch { return c.json({ message: 'Choose a valid time zone.' }, 400); }
    const summary = body.summary;
    if (summary !== undefined && (!summary || typeof summary.status !== 'string' || summary.status.length > 20 || !isDate(summary.modified))) {
      return c.json({ message: 'Invalid book status. Nothing was synced for this book.' }, 400);
    }
    const now = Math.floor(Date.now() / 1000);
    if (pages.some(p => !p || ![p.page, p.total_pages, p.start_time, p.duration].every(Number.isSafeInteger) ||
        p.page < 0 || p.total_pages < 1 || p.total_pages > 1_000_000 || p.page > p.total_pages ||
        p.start_time < 946684800 || p.start_time > now + 300 || p.duration < 0 || p.duration > 86400)) {
      return c.json({ message: 'Invalid page history. Nothing was synced for this book.' }, 400);
    }
    const userId = c.get('user').id;
    try {
      let records = 0;
      let synced = '';
      let before: StatsBaseline | undefined;
      let recentPages = 0;
      let oldAdded = false;
      let recentSeconds = 0;
      let recentSince = now;
      withTransaction(db, () => {
        const document = resolveDocument(db, userId, book.md5);
        const ids = statsDocuments(db, userId, document);
        const stored = ids.flatMap(id => db.prepare('SELECT * FROM reader_history_pages WHERE user_id = ? AND document = ?').all(userId, id));
        // Older imports contain only aggregates: never guess which raw events they covered.
        const legacy = ids.some(id => db.prepare(`SELECT 1 FROM stats_device_book WHERE user_id = ? AND document = ? AND device_id = ?
          AND (json_extract(payload, '$.seconds') > 0 OR json_extract(payload, '$.pages') > 0)`).get(userId, id, HISTORY_DEVICE) && !stored.some(p => p.document === id));
        if (legacy) {
          throw new AccountImportError('Re-import the original KOReader/KOInsight history file in app Settings before syncing this book. Its older import has no source records to reconcile safely.', 409);
        }
        before = statsSince(bookStatsFor(db, userId, document, HISTORY_DEVICE));
        // What this upload adds, split into history and recent reading. Records already
        // stored add nothing, so the plugin resending a whole book is neither.
        const known = new Map<string, number>(stored.map(p => [`${p.page}:${p.total_pages}:${p.start_time}`, Number(p.duration)]));
        const counted = new Map<string, number>();
        for (const p of pages) {
          const key = `${p.page}:${p.total_pages}:${p.start_time}`;
          const had = Math.max(known.get(key) ?? 0, counted.get(key) ?? 0);
          if (p.duration <= had && (known.has(key) || counted.has(key))) continue;
          counted.set(key, p.duration);
          if (p.start_time < now - RECENT_READING_SECONDS) oldAdded = true;
          else {
            recentSeconds += p.duration - had;
            recentSince = Math.min(recentSince, p.start_time);
            if (!known.has(key) && had === 0) recentPages++;
          }
        }
        const unique = new Map<string, History['pages'][number]>();
        for (const p of [...stored, ...pages]) {
          const key = `${p.page}:${p.total_pages}:${p.start_time}`;
          if (!unique.has(key) || unique.get(key)!.duration < p.duration) {
            unique.set(key, { book_md5: document, page: p.page, total_pages: p.total_pages, start_time: p.start_time, duration: p.duration });
          }
        }
        if (unique.size > MAX_PAGES) throw new AccountImportError('This book exceeds the 20,000 page-record sync limit. Use the history-file importer.');
        records = unique.size;
        synced = document;
        let finish = summary?.status === 'complete' ? koreaderFinish(db, userId, document, summary.modified, body.timezone) : null;
        // Resending a book with nothing new is the common case and needs no import, unless the
        // book's finish changed since its stats were built.
        if (!counted.size && !finish && ids.length === 1 && finishUnchanged(db, userId, document)) {
          // The import would still fill in a title or author the book lacks.
          db.prepare(`UPDATE documents SET title = COALESCE(title, ?), author = COALESCE(author, ?)
            WHERE user_id = ? AND document = ? AND (title IS NULL OR (author IS NULL AND ? IS NOT NULL))`)
            .run(book.title || document, book.authors, userId, document, book.authors);
          return;
        }
        const prepared = prepareHistory(db, userId, {
          books: [{ md5: document, title: book.title, authors: book.authors, reference_pages: null }],
          pages: [...unique.values()], source: 'KOReader',
        }, body.timezone);
        // The plugin adds KOReader time alongside firmware time, not instead of it.
        // No inferred completion: visiting an end page is not a reliable finished signal.
        const b = prepared[0];
        b.existing_history = false;
        // A finish can't predate the book's first recorded day.
        if (finish && b.start_date && finish < b.start_date) finish = b.start_date;
        // A book already stored under one id needs only its new or longer records written.
        // Deleting a book in Sync clears its stats and progress log but keeps its page records:
        // without stats, rewrite everything so the progress log comes back.
        const hasStats = db.prepare('SELECT 1 FROM stats_device_book WHERE user_id = ? AND device_id = ? AND document = ?')
          .get(userId, HISTORY_DEVICE, document);
        const added = stored.length && ids.length === 1 && hasStats ? [...counted].map(([key, duration]) => {
          const [page, total_pages, start_time] = key.split(':').map(Number);
          return { page, total_pages, start_time, duration };
        }) : undefined;
        importHistory(db, userId, prepared, { [document]: finish ?? (b.status === 'finished' ? b.finished_date : null) }, added);
        if (finish) {
          db.prepare(`UPDATE documents SET status = 'finished', status_at = ?, pause_reason = NULL, finished_date = ?
            WHERE user_id = ? AND document = ?`).run(midnight(finish) + 43200, midnight(finish), userId, document);
        }
      });
      // Set inside the transaction's callback, which the compiler cannot see through.
      const prior = before as StatsBaseline | undefined;
      let baseline: StatsBaseline | undefined;
      if (oldAdded) {
        // The history is everything but the recent reading; that is credited from when it began.
        const after = bookStatsFor(db, userId, synced, HISTORY_DEVICE)?.book;
        if (after) {
          baseline = {
            seconds: Math.min(Math.max(after.seconds - recentSeconds, prior?.seconds ?? 0), after.seconds),
            pages: Math.min(Math.max(after.pages - recentPages, prior?.pages ?? 0), after.pages),
            at: recentSeconds > 0 ? recentSince : now,
          };
        }
      } else if (!prior && (recentSeconds > 0 || recentPages > 0)) {
        // A book's first total made only of recent records is reading done now: it starts from
        // zero, or the service would take the whole of it as its starting point and credit none.
        baseline = { seconds: 0, pages: 0, at: recentSince };
      }
      fanOutBookStats(db, userId, synced, HISTORY_DEVICE, HISTORY_LABEL, now, baseline, prior);
      fanOutSessions(db, userId, synced);
      return c.json({ version: 1, document: book.md5, accepted: pages.length, records });
    } catch (error) {
      if (error instanceof AccountImportError) return c.json({ message: error.message }, error.status);
      throw error;
    }
  });
  return app;
}
