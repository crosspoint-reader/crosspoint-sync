import { describe, expect, it } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';

const day = (date: string) => Date.parse(date) / 1000;
const stamp = day('2026-01-02T23:59:30Z');
const session = {
  document: DOC, session_id: 'first', started_at: stamp, ended_at: stamp + 60, seconds: 60, utc_offset_minutes: 0
};
const progress = (date: string, from: number, to: number) => ({
  date, start_progress_permille: from, end_progress_permille: to,
});

async function fixture() {
  const { app, db } = makeTestApp();
  const user = await registerUser(app);
  const id = db.prepare('SELECT id FROM users WHERE username=?').get(user.username)!.id;
  db.prepare('INSERT INTO documents (user_id, document, page_count, updated_at) VALUES (?,?,400,0)').run(id, DOC);
  const put = async (item: object, device_id = 'reader') => {
    const response = await app.request('/api/v1/stats/sessions', {
      method: 'PUT', headers: user.headers, body: JSON.stringify({ device_id, items: [item] }),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const activity = async () => (await app.request('/api/v1/stats/activity?tz=300', { headers: user.headers })).json();
  const log = (percentage: number, at: number) =>
    db.prepare(`INSERT INTO progress_log (user_id, document, percentage, at, device_id) VALUES (?,?,?,?,'reader')`).run(id, DOC, percentage, at);
  return { app, db, user, put, activity, log };
}

describe('daily print page attribution', () => {
  it('allocates offline days and avoids retries, rereads, and delayed progress overlap', async () => {
    const f = await fixture();
    f.log(0.1, day('2026-01-01T18:00Z'));
    f.log(0.4, day('2026-01-05T18:00Z'));
    const complete = { ...session, daily_progress: [progress('2026-01-02', 100, 200), progress('2026-01-03', 200, 300)] };
    expect(await f.put(complete)).toMatchObject({ accepted_session_ids: ['first'], refused: [] });
    await f.put(complete);
    await f.put({ ...complete, session_id: 'overlap', started_at: stamp + 1, ended_at: stamp + 61 }, 'second-device');
    await f.put({ ...complete, seconds: 30, ended_at: stamp + 30, daily_progress: [progress('2026-01-02', 100, 150)] });
    const actual = await f.activity();
    expect(actual.days.map((r: any) => [r.day, r.pages, r.syncs])).toEqual([
      ['2026-01-01', 0, 1], ['2026-01-02', 40, 0], ['2026-01-03', 40, 0], ['2026-01-05', 40, 1],
    ]);
    const book = await (await f.app.request(`/api/v1/stats/books/${DOC}/activity`, { headers: f.user.headers })).json();
    expect(book.days.map((r: any) => [r.day, r.pages, r.seconds])).toEqual([
      ['2026-01-01', 0, 0], ['2026-01-02', 40, 59], ['2026-01-03', 40, 61], ['2026-01-05', 40, 0],
    ]);
  });

  it('fills missing metadata on an equivalent retry without moving old reading to a reread', async () => {
    const f = await fixture();
    f.log(0.1, day('2025-12-30T18:00Z'));
    f.log(0.2, day('2026-01-01T18:00Z'));
    await f.put(session);
    await f.put({ ...session, daily_progress: [
      progress('2026-01-02', 100, 200), progress('2026-01-03', 200, 300),
    ] });
    // A contradictory equal-duration replay can't replace stored progress.
    await f.put({ ...session, daily_progress: [progress('2026-01-02', 0, 1000)] });
    expect((await f.activity()).days.map((r: any) => [r.day, r.pages])).toEqual([
      ['2025-12-30', 0], ['2026-01-01', 40], ['2026-01-02', 0], ['2026-01-03', 40],
    ]);
  });

  it('does not use progress after the exclusive end date', async () => {
    const f = await fixture();
    await f.put({ ...session, ended_at: stamp + 30, seconds: 30, daily_progress: [progress('2026-01-03', 0, 1000)] });
    expect((await f.activity()).days).toEqual([]);
  });

  it('uses a single local day for old endpoints, but never guesses a midnight split', async () => {
    const f = await fixture();
    await f.put({ ...session, start_progress_permille: 0, end_progress_permille: 900 });
    await f.put({ ...session, session_id: 'same-day', started_at: stamp + 1, ended_at: stamp + 61, utc_offset_minutes: 60,
      start_progress_permille: 100, end_progress_permille: 200 });
    expect((await f.activity()).days.map((r: any) => [r.day, r.pages])).toEqual([['2026-01-03', 40]]);
    expect(f.db.prepare('SELECT SUM(seconds) AS total FROM reading_sessions').get()).toMatchObject({ total: 120 });
  });
});
