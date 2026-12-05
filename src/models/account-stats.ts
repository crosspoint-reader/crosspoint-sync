import type { DB } from '../db/db.js';
import { combineGlobalStats, type GlobalStatsSnapshot } from './stats.js';
import { readBookorbitStats } from './bookorbit-stats.js';
import { sessionBuckets, sessionDays, type MeasuredSession } from './reading-sessions.js';

// Shared account-wide statistics for the authenticated dashboard and public profile.
export function accountStats(db: DB, userId: number) {
  const rows = db
    .prepare(
      'SELECT device_id, device, payload, updated_at FROM stats_device_global WHERE user_id = ?'
    )
    .all(userId) as { device_id: string; device: string; payload: string; updated_at: number }[];
  const snapshots = rows.map((r) => JSON.parse(r.payload) as GlobalStatsSnapshot);
  const imported = readBookorbitStats(db, userId);
  if (imported.global.sessions) snapshots.push(imported.global);
  const summary = combineGlobalStats(snapshots);
  // Measured sessions and cumulative snapshots can describe the same reading.
  // Reconcile per device, not across the account: independent readers must add up.
  const deviceSnapshots = new Map(rows.map((r, i) => [r.device_id, snapshots[i]]));
  const deviceDays = new Map<string, Map<string, number>>();
  const daysFor = (deviceId: string) => {
    let days = deviceDays.get(deviceId);
    if (!days) deviceDays.set(deviceId, days = new Map());
    return days;
  };
  for (const d of db.prepare(
    'SELECT device_id, date, seconds FROM stats_device_day WHERE user_id = ?'
  ).all(userId) as { device_id: string; date: string; seconds: number }[]) {
    daysFor(d.device_id).set(d.date, d.seconds);
  }
  const measured = new Map<string, number>();
  const measuredDays = new Map<string, Map<string, number>>();
  const measuredBuckets = new Map<string, { tod: number[]; dow: number[] }>();
  for (const session of db.prepare(
    'SELECT device_id, started_at, ended_at, seconds, utc_offset_minutes FROM reading_sessions WHERE user_id = ?'
  ).iterate(userId) as Iterable<MeasuredSession & { device_id: string }>) {
    const id = session.device_id;
    measured.set(id, (measured.get(id) ?? 0) + 1);
    let days = measuredDays.get(id);
    if (!days) measuredDays.set(id, days = new Map());
    for (const { date, seconds } of sessionDays(session)) {
      days.set(date, (days.get(date) ?? 0) + seconds);
    }
    let buckets = measuredBuckets.get(id);
    if (!buckets) measuredBuckets.set(id, buckets = { tod: [0, 0, 0, 0], dow: [0, 0, 0, 0, 0, 0, 0] });
    const { tod, dow } = sessionBuckets(session);
    tod.forEach((s, i) => { buckets.tod[i] += s; });
    dow.forEach((s, i) => { buckets.dow[i] += s; });
  }
  // Time of day and weekday likewise: a snapshot's buckets may already hold the device's sessions, so only
  // what the sessions measure beyond them is added. Readers that upload only sessions have no snapshot.
  for (const [id, { tod, dow }] of measuredBuckets) {
    const snapshot = deviceSnapshots.get(id);
    tod.forEach((s, i) => { summary.tod[i] += Math.max(0, s - (snapshot?.tod[i] ?? 0)); });
    dow.forEach((s, i) => { summary.dow[i] += Math.max(0, s - (snapshot?.dow[i] ?? 0)); });
  }
  for (const [id, measuredByDate] of measuredDays) {
    const days = daysFor(id);
    for (const [date, seconds] of measuredByDate) {
      days.set(date, Math.max(days.get(date) ?? 0, seconds));
    }
  }
  for (const [id, sessions] of measured) {
    const snapshot = deviceSnapshots.get(id);
    summary.sessions += Math.max(0, sessions - (snapshot?.sessions ?? 0));
  }
  const daily = new Map<string, number>();
  for (const [id, days] of deviceDays) {
    let datedSeconds = 0;
    for (const [date, seconds] of days) {
      daily.set(date, (daily.get(date) ?? 0) + seconds);
      datedSeconds += seconds;
    }
    // The reconciled daily history is also a lower bound on all-time reading.
    // Preserve undated cumulative history without adding possibly overlapping totals.
    summary.seconds += Math.max(0, datedSeconds - (deviceSnapshots.get(id)?.seconds ?? 0));
  }
  // Imported sessions already exclude verified exports from this account.
  for (const d of imported.daily) daily.set(d.date, (daily.get(d.date) ?? 0) + d.seconds);
  return { rows, imported, summary, daily };
}
