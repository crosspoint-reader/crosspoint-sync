import { baseUrl } from '../connectors/audiobookshelf.js';
import { createHash } from 'node:crypto';
import type { Credential } from '../connectors/types.js';
import { withTransaction, type DB } from '../db/db.js';

export interface ReadingSession {
  session_id: string;
  document: string;
  started_at: number;
  ended_at: number;
  seconds: number;
  utc_offset_minutes: number;
  daily_progress?: DailySessionProgress[];
}

export interface DailySessionProgress {
  date: string;
  start_progress_permille: number;
  end_progress_permille: number;
}

export function validDailySessionProgress(raw: unknown): raw is DailySessionProgress[] {
  const validProgress = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 1000;
  if (!Array.isArray(raw) || raw.length > 2) return false;
  const dates = new Set<string>();
  for (const row of raw) {
    if (!row || typeof row.date !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(row.date) ||
        !Number.isFinite(Date.parse(row.date)) || new Date(row.date).toISOString().slice(0, 10) !== row.date ||
        dates.has(row.date) || !validProgress(row.start_progress_permille) || !validProgress(row.end_progress_permille)) return false;
    dates.add(row.date);
  }
  return true;
}

export type MeasuredSession = Pick<ReadingSession, 'started_at' | 'ended_at' | 'seconds' | 'utc_offset_minutes'>;

/** Split measured duration at recorded local midnights, conserving every second.
 * Pauses are not timestamped, so allocate proportionally over the wall-clock
 * span (as for BookOrbit imports). Cumulative rounding avoids losing seconds.
 */
export function* sessionDays(session: MeasuredSession): Generator<{ date: string; seconds: number }> {
  const { started_at, ended_at, seconds, utc_offset_minutes } = session;
  const offset = utc_offset_minutes * 60;
  const start = started_at + offset;
  const end = ended_at + offset;
  let allocated = 0;
  for (let at = start; at < end;) {
    const next = Math.min(end, (Math.floor(at / 86400) + 1) * 86400);
    const cumulative = Math.round(seconds * (next - start) / (end - start));
    const part = cumulative - allocated;
    if (part > 0) yield { date: new Date(at * 1000).toISOString().slice(0, 10), seconds: part };
    allocated = cumulative;
    at = next;
  }
}

/** Measured seconds per time-of-day bucket ([morning, afternoon, evening, night], as BookOrbit imports
 * are bucketed: 6-12, 12-18, 18-24, 0-6 local) and per weekday (Mon..Sun), in the session's recorded
 * offset. Split at local hour boundaries in proportion to the wall-clock span, conserving every second.
 */
export function sessionBuckets(session: MeasuredSession): { tod: number[]; dow: number[] } {
  const { started_at, ended_at, seconds, utc_offset_minutes } = session;
  const offset = utc_offset_minutes * 60;
  const start = started_at + offset;
  const end = ended_at + offset;
  const tod = [0, 0, 0, 0];
  const dow = [0, 0, 0, 0, 0, 0, 0];
  let allocated = 0;
  let at = start;
  do {
    const next = end > at ? Math.min(end, (Math.floor(at / 3600) + 1) * 3600) : at;
    const cumulative = end > start ? Math.round(seconds * (next - start) / (end - start)) : seconds;
    const part = cumulative - allocated;
    allocated = cumulative;
    if (part > 0) {
      const local = new Date(at * 1000);
      const hour = local.getUTCHours();
      tod[hour >= 6 && hour < 12 ? 0 : hour >= 12 && hour < 18 ? 1 : hour >= 18 ? 2 : 3] += part;
      dow[(local.getUTCDay() + 6) % 7] += part;
    }
    at = next;
  } while (at < end);
  return { tod, dow };
}

// Time zone offset of the per-day sessions in GET /stats/sessions/export. No real zone is UTC+00:01, so a
// reader that uploads a seeded log back is recognized and its seeds are not stored twice.
export const SEED_UTC_OFFSET = 1;

// Why one uploaded session is not stored. invalid: a malformed record. future: ending more than
// MAX_CLOCK_LEAD_SECONDS ahead of the server, so its clock is not merely off by a time zone or drift.
// conflict: its ID already belongs to a session with another book or a start too far apart to be the
// same session.
export type SessionRefusal = 'invalid' | 'future' | 'conflict';

const SESSION_ID = /^[a-zA-Z0-9_-]{1,64}$/;
// A reader whose clock runs ahead (drift, or local time taken for UTC) still measured real reading. Its
// sessions are moved back so the batch ends at the server's clock instead of being dropped; a clock further
// ahead than any time zone can explain is a fault, and its sessions are refused.
export const MAX_CLOCK_LEAD_SECONDS = 86400;
// A reader's own clock (device_time) closer to the server's than this is taken as right: the gap is the
// time the request took, not a clock running ahead.
export const MIN_DEVICE_CLOCK_LEAD_SECONDS = 60;

// How far ahead of the server the clock that stamped a batch runs, from the reader's own reading of it.
// Only a clock ahead moves sessions: one behind may have been reset at boot after the sessions were
// stamped, and moving them forward could carry them past the present.
export function deviceClockLead(deviceTime: unknown, now: number): number {
  if (!Number.isSafeInteger(deviceTime)) return 0;
  const lead = (deviceTime as number) - now;
  return lead >= MIN_DEVICE_CLOCK_LEAD_SECONDS && lead <= MAX_CLOCK_LEAD_SECONDS ? lead : 0;
}

// Times are the reader's own; storeReadingSessions moves a batch from a clock running ahead back.
export function checkReadingSession(raw: unknown, now: number): ReadingSession | Exclude<SessionRefusal, 'conflict'> {
  if (!raw || typeof raw !== 'object') return 'invalid';
  const s = raw as ReadingSession & Partial<DailySessionProgress>;
  if (typeof s.session_id !== 'string' || !SESSION_ID.test(s.session_id) ||
      typeof s.document !== 'string' || !/^[a-fA-F0-9]{32}$/.test(s.document) ||
      !Number.isSafeInteger(s.started_at) || !Number.isSafeInteger(s.ended_at) ||
      s.started_at < 946684800 || s.ended_at < s.started_at ||
      s.ended_at - s.started_at > 7 * 86400 || !Number.isSafeInteger(s.seconds) ||
      s.seconds < 10 || s.seconds > s.ended_at - s.started_at ||
      !Number.isInteger(s.utc_offset_minutes) || s.utc_offset_minutes < -720 || s.utc_offset_minutes > 840) return 'invalid';
  if (s.ended_at > now + MAX_CLOCK_LEAD_SECONDS) return 'future';
  const localDate = (at: number) => new Date((at + s.utc_offset_minutes * 60) * 1000).toISOString().slice(0, 10);
  const startDate = localDate(s.started_at);
  const endDate = localDate(s.ended_at - 1);
  const proposed = s.daily_progress ?? (startDate === endDate ? [{
    date: startDate, start_progress_permille: s.start_progress_permille, end_progress_permille: s.end_progress_permille
  }] : []);
  const daily = validDailySessionProgress(proposed)
    ? proposed.filter((day) => day.date >= startDate && day.date <= endDate)
      .map(({ date, start_progress_permille, end_progress_permille }) => ({ date, start_progress_permille, end_progress_permille }))
    : [];
  return { ...(daily.length ? { daily_progress: daily } : {}), session_id: s.session_id, document: s.document, started_at: s.started_at,
    ended_at: s.ended_at, seconds: s.seconds, utc_offset_minutes: s.utc_offset_minutes };
}

export function parseReadingSession(raw: unknown, now: number): ReadingSession | null {
  const checked = checkReadingSession(raw, now);
  return typeof checked === 'string' ? null : checked;
}

export interface StoredSessions {
  // Every ID the reader may clear from its outbox: stored, already held, or refused for good.
  acknowledged: string[];
  refused: { session_id: string; reason: SessionRefusal }[];
  // Documents of the sessions that were not refused.
  documents: string[];
  // How many seconds the batch was moved back because the reader's clock ran ahead (0: none).
  clockLead: number;
}

// Stores one upload batch session by session, so a session the server will never accept cannot hold back the
// rest of the batch. A reader resends its oldest unacknowledged sessions first, so a refusal that is not
// acknowledged would block every later session from that reader; refused IDs are acknowledged and listed.
// Checkpoints of one session (same ID and book, starts no further apart than a clock moved back can
// explain) keep the larger duration and end, and the start stored first.
export function storeReadingSessions(db: DB, userId: number, deviceId: string, items: unknown[], now: number,
  deviceTime?: unknown): StoredSessions {
  const acknowledged = new Set<string>();
  const refused: StoredSessions['refused'] = [];
  const documents = new Set<string>();
  const existing = db.prepare(`SELECT document, started_at, ended_at, seconds, daily_progress FROM reading_sessions
    WHERE user_id=? AND device_id=? AND session_id=?`);
  // A checkpoint whose start was moved back by another amount than the stored one (or not at all, once
  // the server's clock caught up) is still the same session.
  const grow = db.prepare(`UPDATE reading_sessions SET started_at=?, ended_at=?, seconds=?
    WHERE user_id=? AND device_id=? AND session_id=?`);
  const insert = db.prepare(`INSERT INTO reading_sessions
    (user_id, device_id, session_id, document, started_at, ended_at, seconds, utc_offset_minutes, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id,device_id,session_id) DO UPDATE SET
      seconds=MAX(reading_sessions.seconds, excluded.seconds),
      ended_at=MAX(reading_sessions.ended_at, excluded.ended_at)`);
  const saveProgress = db.prepare(`UPDATE reading_sessions SET
    daily_progress=?
    WHERE user_id=? AND device_id=? AND session_id=?`);
  // A reader seeded from /stats/sessions/export uploads that history back under its own IDs:
  // acknowledge it without storing it again. Matched on the times the reader sent, before any clock
  // correction: the export carries stored times, and a corrected time must never make two sessions equal.
  // Rows this request stored are left out: they hold corrected times, not times a reader sent.
  const known = db.prepare(`SELECT device_id, session_id FROM reading_sessions WHERE user_id=? AND document=?
    AND started_at=? AND seconds=? AND NOT (device_id=? AND session_id=?)`);
  const storedNow = new Set<string>();
  const refuse = (id: string, reason: SessionRefusal) => {
    refused.push({ session_id: id, reason });
    acknowledged.add(id);
  };
  type Held = { document: string; started_at: number; ended_at: number; seconds: number; daily_progress: string | null };
  const held = (s: ReadingSession) => existing.get(userId, deviceId, s.session_id) as Held | undefined;
  // An ID already stored for another book, or for a start more than a day from the one sent (a stored start
  // is at most a day before it), belongs to another session.
  const conflicts = (s: ReadingSession, old: Held | undefined) =>
    !!old && (old.document !== s.document || Math.abs(Number(old.started_at) - s.started_at) > MAX_CLOCK_LEAD_SECONDS);
  const checked = items.map((raw) => ({ raw, s: checkReadingSession(raw, now) }));
  // One request comes from one reader at one moment, so its sessions share one clock: the whole batch moves
  // back by the same amount, which keeps distinct sessions distinct and in order. The reader's own clock
  // reading says how far ahead it runs even when every session already looks past; otherwise the lead is
  // seen only in a session that ends ahead of the server. A record that will be refused moves nothing.
  const clockLead = Math.max(deviceClockLead(deviceTime, now), ...checked.map(({ s }) =>
    typeof s === 'string' || s.utc_offset_minutes === SEED_UTC_OFFSET || conflicts(s, held(s)) ? 0 : s.ended_at - now));
  withTransaction(db, () => {
    for (const { raw, s: sent } of checked) {
      const s = typeof sent === 'string' ? sent
        : { ...sent, started_at: sent.started_at - clockLead, ended_at: sent.ended_at - clockLead };
      if (typeof s === 'string') {
        const id = (raw as { session_id?: unknown } | null)?.session_id;
        // Without a usable ID there is nothing the reader could match an acknowledgment to.
        if (typeof id === 'string' && SESSION_ID.test(id)) refuse(id, s);
        continue;
      }
      if (s.utc_offset_minutes === SEED_UTC_OFFSET) {
        acknowledged.add(s.session_id);
        documents.add(s.document);
        continue;
      }
      const old = held(s);
      if (typeof sent !== 'string' && conflicts(sent, old)) {
        refuse(s.session_id, 'conflict');
        continue;
      }
      const recordProgress = () => {
        if (old && (s.seconds < Number(old.seconds) ||
            (s.seconds === Number(old.seconds) && old.daily_progress !== null))) return;
        if (!s.daily_progress?.length) return;
        saveProgress.run(JSON.stringify(s.daily_progress),
          userId, deviceId, s.session_id);
      };
      const moved = old ? Math.abs(Number(old.started_at) - s.started_at) : 0;
      acknowledged.add(s.session_id);
      documents.add(s.document);
      // An older or repeated checkpoint adds no reading, so it changes nothing.
      if (old && moved > 0 && s.seconds <= Number(old.seconds)) { recordProgress(); continue; }
      if (old && moved > 0) {
        // It ends no later than this checkpoint's corrected end (the server's clock at most); to fit the
        // reading the checkpoint adds, its start moves back to the corrected one, never forward.
        const end = Math.max(Number(old.ended_at), Math.min(Number(old.started_at) + s.ended_at - s.started_at, s.ended_at));
        const start = Math.min(Number(old.started_at), Math.max(s.started_at, end - s.seconds));
        const seconds = Math.max(Number(old.seconds), Math.min(s.seconds, end - start));
        grow.run(start, end, seconds, userId, deviceId, s.session_id);
        recordProgress();
        continue;
      }
      // A later checkpoint of a stored session always merges, even when another session matches it.
      if (!old && typeof sent !== 'string' &&
          (known.all(userId, s.document, sent.started_at, s.seconds, deviceId, s.session_id) as
            { device_id: string; session_id: string }[])
            .some((r) => r.device_id !== deviceId || !storedNow.has(r.session_id))) continue;
      storedNow.add(s.session_id);
      insert.run(userId, deviceId, s.session_id, s.document, s.started_at,
        s.ended_at, s.seconds, s.utc_offset_minutes, now);
      recordProgress();
    }
  });
  return { acknowledged: [...acknowledged], refused, documents: [...documents], clockLead };
}

// Contains no password/token; reconnecting the same destination preserves ownership.
export function bookorbitDestination(cred: Credential): string {
  const server = typeof cred.server === 'string' ? cred.server.trim() : '';
  const canonical = new URL(baseUrl(server)).toString().replace(/\/+$/, '');
  const username = typeof cred.username === 'string' ? cred.username.trim() : '';
  return createHash('sha256').update(JSON.stringify([canonical, username])).digest('hex');
}
