import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { hasReadingTime, readingStreak, longestReadingStreak } from '../app/src/readingHistory.js';

afterEach(() => vi.useRealTimers());

describe('account-wide measured reading sessions', () => {
  async function fixture() {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-24T18:00:00Z'));
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const get = async (path: string) => {
      const res = await app.request('/api/v1/stats/' + path, { headers });
      expect(res.status).toBe(200);
      return res.json();
    };
    const put = async (path: string, body: unknown) => {
      const res = await app.request('/api/v1/stats/' + path, {
        method: 'PUT', headers, body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return res.json();
    };
    const session = (id: string, date: string, seconds: number, offset = 0) => {
      const started_at = Date.parse(date) / 1000;
      return { session_id: id, document: DOC, started_at, ended_at: started_at + seconds,
        seconds, utc_offset_minutes: offset };
    };
    const snapshot = (device_id: string, seconds: number, sessions: number, daily: { date: string; seconds: number }[],
      tod = [0, 0, 0, 0], dow = [0, 0, 0, 0, 0, 0, 0]) =>
      put('global', { device_id, device: 'Reader', v: 5, seconds, sessions, daily, pages: 0, completed: 0,
        tod, dow, anchor_day: 0, history_b64: '', streak: 0 });
    return { app, headers, get, put, session, snapshot };
  }

  it('counts stock firmware uploads without snapshots, including retries and local dates', async () => {
    const f = await fixture();
    const items = [f.session('a', '2026-10-24T01:00:00Z', 1800, -300),
      f.session('b', '2026-10-24T12:00:00Z', 2700)];
    const body = { device_id: 'reader', items };
    expect(await f.put('sessions', body)).toMatchObject({ accepted_session_ids: ['a', 'b'], refused: [] });
    await f.put('sessions', body);
    const summary = await f.get('summary');
    expect(hasReadingTime(summary)).toBe(true);
    expect(summary.devices).toEqual([{ device_id: 'reader', device: '', updated_at: Date.now() / 1000 }]);
    expect(summary).toMatchObject({ seconds: 4500, sessions: 2, daily: [
      { date: '2026-10-23', seconds: 1800 }, { date: '2026-10-24', seconds: 2700 },
    ] });
    expect(await f.get('overview')).toMatchObject({ seconds: 4500, sessions: 2, today_seconds: 2700,
      week_seconds: 4500, reading_days: 2, current_streak: 2, longest_streak: 2 });
    const activity = await f.get('activity');
    expect(activity.reading_days).toEqual(['2026-10-23', '2026-10-24']);
    expect(readingStreak(summary, activity)).toBe(2);
    expect(longestReadingStreak(summary, activity)).toBe(2);
    expect(await f.get('streak')).toMatchObject({ current_streak: 2, streak: 2 });
    const other = await registerUser(f.app);
    expect(await (await f.app.request('/api/v1/stats/summary', { headers: other.headers })).json())
      .toMatchObject({ seconds: 0, sessions: 0, daily: [], devices: [] });
  });

  it('uses the latest named progress for a session-only device, scoped to the account', async () => {
    const f = await fixture();
    const progress = async (headers: Record<string, string>, document: string, device: string, device_id: string) => {
      const res = await f.app.request('/syncs/progress', { method: 'PUT', headers,
        body: JSON.stringify({ document, device, device_id, percentage: 0.2, progress: '1' }) });
      expect(res.status).toBe(200);
    };
    await progress(f.headers, DOC, 'Old name', 'reader');
    vi.setSystemTime(new Date('2026-10-24T18:01:00Z'));
    await progress(f.headers, 'b'.repeat(32), 'CrossPoint', 'reader');
    const other = await registerUser(f.app);
    vi.setSystemTime(new Date('2026-10-24T18:02:00Z'));
    await progress(other.headers, DOC, 'Other account', 'reader');
    await f.put('sessions', { device_id: 'reader', items: [f.session('s', '2026-10-24T12:00:00Z', 120)] });
    await f.put('sessions', { device_id: 'unnamed', items: [f.session('u', '2026-10-24T13:00:00Z', 120)] });
    const summary = await f.get('summary');
    expect(summary.devices).toHaveLength(2);
    expect(summary.devices).toEqual(expect.arrayContaining([
      { device_id: 'reader', device: 'CrossPoint', updated_at: Date.now() / 1000 },
      { device_id: 'unnamed', device: '', updated_at: Date.now() / 1000 },
    ]));
    expect(hasReadingTime(summary)).toBe(true);
  });
  it('preserves non-overlapping dated time without exceeding all-history seconds', async () => {
    const f = await fixture();
    await f.snapshot('mixed', 3600, 1, [{ date: '2026-10-23', seconds: 3600 }]);
    await f.put('sessions', { device_id: 'mixed', items: [
      f.session('a', '2026-10-23T12:00:00Z', 1800),
      f.session('b', '2026-10-24T12:00:00Z', 2400),
    ] });
    const summary = await f.get('summary');
    expect(summary).toMatchObject({ seconds: 6000, sessions: 2, daily: [
      { date: '2026-10-23', seconds: 3600 }, { date: '2026-10-24', seconds: 2400 },
    ] });
    const overview = await f.get('overview');
    expect(overview).toMatchObject({ seconds: 6000, week_seconds: 6000, today_seconds: 2400 });
    expect(overview.week_seconds).toBeLessThanOrEqual(overview.seconds);
  });
  it('reconciles a midnight-crossing session with both local day counters', async () => {
    const f = await fixture();
    await f.snapshot('mixed', 1600, 1, [
      { date: '2026-10-23', seconds: 1000 }, { date: '2026-10-24', seconds: 600 },
    ]);
    // UTC-05:00: 23:43:20 local, exactly 1000 seconds before midnight.
    const items = [f.session('midnight', '2026-10-24T04:43:20Z', 1600, -300)];
    await f.put('sessions', { device_id: 'mixed', items });
    await f.put('sessions', { device_id: 'mixed', items });
    expect(await f.get('summary')).toMatchObject({ seconds: 1600, sessions: 1, daily: [
      { date: '2026-10-23', seconds: 1000 }, { date: '2026-10-24', seconds: 600 },
    ] });
    expect(await f.get('overview')).toMatchObject({ seconds: 1600, sessions: 1,
      today_seconds: 600, week_seconds: 1600, reading_days: 2, current_streak: 2 });
    expect((await f.get('activity')).reading_days).toEqual(['2026-10-23', '2026-10-24']);
  });

  it('conserves measured time and session counts across multiple local dates with pauses', async () => {
    const f = await fixture();
    // Local 23:59:59 through 00:00:01 on the second following date (UTC+05:30).
    // Cumulative rounding distributes 86401 measured seconds over 86402 elapsed.
    const start = Date.parse('2026-10-22T18:29:59Z') / 1000;
    const item = { ...f.session('long', '2026-10-22T18:29:59Z', 86401, 330),
      ended_at: start + 86402 };
    await f.put('sessions', { device_id: 'stock', items: [item] });
    const summary = await f.get('summary');
    expect(summary).toMatchObject({ seconds: 86401, sessions: 1, daily: [
      { date: '2026-10-22', seconds: 1 },
      { date: '2026-10-23', seconds: 86399 },
      { date: '2026-10-24', seconds: 1 },
    ] });
    expect((await f.get('activity')).reading_days).toEqual(['2026-10-22', '2026-10-23', '2026-10-24']);
    expect(await f.get('overview')).toMatchObject({ seconds: 86401, sessions: 1, today_seconds: 1,
      week_seconds: 86401, reading_days: 3, current_streak: 3 });
  });

  it('preserves independent devices and historical snapshots without adding overlapping totals twice', async () => {
    const f = await fixture();
    const date = '2026-10-24';
    await f.snapshot('legacy', 7200, 4, [{ date, seconds: 7200 }]);
    await f.snapshot('mixed', 3600, 2, [{ date, seconds: 3600 }]);
    await f.put('sessions', { device_id: 'mixed', items: [f.session('m', date + 'T10:00:00Z', 1800)] });
    await f.put('sessions', { device_id: 'stock', items: [f.session('s', date + 'T12:00:00Z', 2700)] });
    expect(await f.get('summary')).toMatchObject({ seconds: 13500, sessions: 7, daily: [{ date, seconds: 13500 }] });
    await f.put('sessions', { device_id: 'mixed', items: [
      f.session('m2', date + 'T11:00:00Z', 2400), f.session('m3', date + 'T12:00:00Z', 600),
    ] });
    const summary = await f.get('summary');
    expect(summary).toMatchObject({ seconds: 14700, sessions: 8, daily: [{ date, seconds: 14700 }] });
    expect(summary.devices).toHaveLength(3);
    expect(summary.devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ device_id: 'legacy', device: 'Reader' }),
      expect.objectContaining({ device_id: 'mixed', device: 'Reader' }),
      expect.objectContaining({ device_id: 'stock', device: '' }),
    ]));
    expect(await f.get('overview')).toMatchObject({ seconds: 14700, sessions: 8, today_seconds: 14700 });
  });

  it('fills time of day and weekday from the sessions of a reader that uploads only sessions', async () => {
    const f = await fixture();
    // UTC+01:00. Sat 09:00-09:30, Fri 21:30-22:30, and Sat 05:30-06:30 across the night/morning boundary.
    await f.put('sessions', { device_id: 'stock', items: [
      f.session('a', '2026-10-24T08:00:00Z', 1800, 60),
      f.session('b', '2026-10-23T20:30:00Z', 3600, 60),
      f.session('c', '2026-10-24T04:30:00Z', 3600, 60),
    ] });
    const summary = await f.get('summary');
    expect(summary).toMatchObject({ seconds: 9000, sessions: 3,
      tod: [3600, 0, 3600, 1800], dow: [0, 0, 0, 0, 3600, 5400, 0] });
  });

  it('adds only what sessions measure beyond a snapshot to its time of day and weekday', async () => {
    const f = await fixture();
    await f.snapshot('mixed', 1000, 1, [{ date: '2026-10-24', seconds: 1000 }], [1000, 0, 0, 0], [0, 0, 0, 0, 0, 1000, 0]);
    await f.snapshot('legacy', 500, 1, [], [0, 500, 0, 0], [0, 0, 0, 0, 0, 0, 500]);
    await f.put('sessions', { device_id: 'mixed', items: [f.session('m', '2026-10-24T08:00:00Z', 1800)] });
    expect(await f.get('summary')).toMatchObject({ tod: [1800, 500, 0, 0], dow: [0, 0, 0, 0, 0, 1800, 500] });
  });

  it('stores sessions from a reader whose clock runs ahead, moved back to the server clock', async () => {
    const f = await fixture();
    // Server 18:00Z; the reader's clock is 45 minutes ahead, so its last session seems to end at 18:45Z.
    const ahead = f.session('ahead', '2026-10-24T18:15:00Z', 1800, 60);
    expect(await f.put('sessions', { device_id: 'stock', items: [ahead] }))
      .toMatchObject({ accepted_session_ids: ['ahead'], refused: [] });
    expect(await f.get('summary')).toMatchObject({ seconds: 1800, sessions: 1,
      daily: [{ date: '2026-10-24', seconds: 1800 }], tod: [0, 0, 1800, 0] });
    expect(await f.get('overview')).toMatchObject({ today_seconds: 1800 });

    // Resent once the server's clock has passed its end (a reader that starts its upload over): the same
    // session, not a conflict, and a later checkpoint still grows it.
    vi.setSystemTime(new Date('2026-10-24T20:00:00Z'));
    expect(await f.put('sessions', { device_id: 'stock', items: [{ ...ahead, ended_at: ahead.ended_at + 600, seconds: 2400 }] }))
      .toMatchObject({ accepted_session_ids: ['ahead'], refused: [] });
    expect(await f.get('summary')).toMatchObject({ seconds: 2400, sessions: 1 });
    expect(await f.put('sessions', { device_id: 'stock', items: [{ ...ahead, document: 'b'.repeat(32) }] }))
      .toMatchObject({ refused: [{ session_id: 'ahead', reason: 'conflict' }] });

    // A clock more than a day ahead is a fault: refused, and acknowledged so it holds nothing back.
    const far = f.session('far', '2026-10-26T12:00:00Z', 600, 60);
    expect(await f.put('sessions', { device_id: 'stock', items: [far] }))
      .toMatchObject({ accepted_session_ids: ['far'], refused: [{ session_id: 'far', reason: 'future' }] });
    expect(await f.get('summary')).toMatchObject({ sessions: 1 });
  });

  it('moves sessions that already look past back by the lead of the clock the reader reports', async () => {
    const f = await fixture();
    // Server 18:00Z; the reader's clock runs two hours ahead. 11:00-11:30Z read, stamped 13:00-13:30Z.
    const morning = f.session('morning', '2026-10-24T13:00:00Z', 1800);
    const deviceTime = Date.parse('2026-10-24T20:00:00Z') / 1000;
    expect(await f.put('sessions', { device_id: 'stock', device_time: deviceTime, items: [morning] }))
      .toMatchObject({ accepted_session_ids: ['morning'], refused: [] });
    expect(await f.get('summary')).toMatchObject({ seconds: 1800, sessions: 1, tod: [1800, 0, 0, 0] });
  });

  it('moves nothing for a reported clock that is right, behind or a fault', async () => {
    const f = await fixture();
    const now = Date.parse('2026-10-24T18:00:00Z') / 1000;
    // Each batch one 30-minute afternoon session; afternoon is where it stays.
    const cases = [now + 30, now - 7200, now + 2 * 86400, 'soon'];
    for (const [i, deviceTime] of cases.entries()) {
      expect(await f.put('sessions', { device_id: 'stock', device_time: deviceTime,
        items: [f.session(`s${i}`, `2026-10-24T1${2 + i}:00:00Z`, 1800)] }))
        .toMatchObject({ refused: [] });
    }
    expect(await f.get('summary')).toMatchObject({ seconds: 7200, sessions: 4, tod: [0, 7200, 0, 0] });
  });

  it('moves a batch by the larger of the reported lead and its newest session\'s', async () => {
    const f = await fixture();
    // The reader reports a clock 30 minutes ahead, yet its session seems to end at 19:00Z: an hour ahead.
    const late = f.session('late', '2026-10-24T18:30:00Z', 1800);
    await f.put('sessions', { device_id: 'stock', device_time: Date.parse('2026-10-24T18:30:00Z') / 1000, items: [late] });
    // Stored as 17:30-18:00Z.
    expect(await f.get('summary')).toMatchObject({ seconds: 1800, tod: [0, 1800, 0, 0] });
  });

  it('moves a whole batch back by one amount so equal sessions from a clock ahead stay distinct', async () => {
    const f = await fixture();
    // Server 18:00Z. Two 60-second sessions of one book that seem to end 90 and 210 seconds ahead.
    const first = f.session('first', '2026-10-24T17:59:30Z', 60);
    const second = f.session('second', '2026-10-24T18:02:30Z', 60);
    expect(await f.put('sessions', { device_id: 'stock', items: [first, second] }))
      .toMatchObject({ accepted_session_ids: ['first', 'second'], refused: [] });
    expect(await f.get('summary')).toMatchObject({ seconds: 120, sessions: 2 });
  });

  it('keeps equal sessions from a clock ahead distinct when they arrive in separate batches', async () => {
    const f = await fixture();
    // The same pair as above, sent one per request in the same server second: each batch is moved back by its
    // own lead, so both land on 17:59-18:00Z, yet they are two readings and both count.
    const first = f.session('first', '2026-10-24T18:00:30Z', 60);
    const second = f.session('second', '2026-10-24T18:02:30Z', 60);
    expect(await f.put('sessions', { device_id: 'stock', items: [first] }))
      .toMatchObject({ accepted_session_ids: ['first'], refused: [] });
    expect(await f.put('sessions', { device_id: 'stock', items: [second] }))
      .toMatchObject({ accepted_session_ids: ['second'], refused: [] });
    expect(await f.get('summary')).toMatchObject({ seconds: 120, sessions: 2 });
  });

  it('recognizes exported history sent with a session from a clock ahead', async () => {
    const f = await fixture();
    await f.put('sessions', { device_id: 'old', items: [f.session('o1', '2026-10-23T09:00:00Z', 1200, 60)] });
    // The export in the reader's own log format, sent back the way the firmware uploads its log.
    const exported = (await (await f.app.request('/api/v1/stats/sessions/export', { headers: f.headers })).text())
      .trim().split('\n').map((line) => JSON.parse(line)).filter((line) => line.tz !== 1)
      .map((line) => ({ session_id: `${line.start}-aabbccddeeff`, document: line.doc, started_at: line.start,
        ended_at: line.start + line.secs, seconds: line.secs, utc_offset_minutes: line.tz }));
    expect(exported).toHaveLength(1);
    // A new reader sends that history back together with a reading of its own that seems to end 10 minutes ahead.
    const ahead = f.session('new', '2026-10-24T17:50:00Z', 1200, 60);
    expect(await f.put('sessions', { device_id: 'new', items: [...exported, ahead] }))
      .toMatchObject({ refused: [] });
    expect(await f.get('summary')).toMatchObject({ seconds: 2400, sessions: 2 });
  });

  it('keeps a growing checkpoint from a clock ahead within the server clock', async () => {
    const f = await fixture();
    // Server 18:00Z; 18:15-18:45Z from a clock 45 minutes ahead is stored as 17:30-18:00Z.
    const ahead = f.session('ahead', '2026-10-24T18:15:00Z', 1800);
    await f.put('sessions', { device_id: 'stock', items: [ahead] });
    // A minute later the same session's checkpoint seems to run to 19:15Z with 1860 seconds read.
    vi.setSystemTime(new Date('2026-10-24T18:01:00Z'));
    expect(await f.put('sessions', { device_id: 'stock',
      items: [{ ...ahead, ended_at: ahead.started_at + 3600, seconds: 1860 }] }))
      .toMatchObject({ accepted_session_ids: ['ahead'], refused: [] });
    // Stored as 17:30-18:01Z: one minute after 18:00, not half an hour of reading in the evening yet to come.
    expect(await f.get('summary')).toMatchObject({ seconds: 1860, sessions: 1, tod: [0, 1800, 60, 0] });
    // The same checkpoint again a minute later adds no reading and leaves the session where it is.
    vi.setSystemTime(new Date('2026-10-24T18:02:00Z'));
    await f.put('sessions', { device_id: 'stock', items: [{ ...ahead, ended_at: ahead.started_at + 3600, seconds: 1860 }] });
    expect(await f.get('summary')).toMatchObject({ seconds: 1860, sessions: 1, tod: [0, 1800, 60, 0] });
  });

  it('never takes a session for one the same batch just stored moved back', async () => {
    const f = await fixture();
    // Newest first: one seeming to start a minute ahead, moved back two minutes to start at 17:59Z, and one
    // really starting at 17:59Z.
    const newer = f.session('newer', '2026-10-24T18:01:00Z', 60);
    const older = f.session('older', '2026-10-24T17:59:00Z', 60);
    expect(await f.put('sessions', { device_id: 'stock', items: [newer, older] }))
      .toMatchObject({ accepted_session_ids: ['newer', 'older'], refused: [] });
    expect(await f.get('summary')).toMatchObject({ seconds: 120, sessions: 2 });
  });

  it('leaves a stored session where it is when a batch from a clock ahead repeats it', async () => {
    const f = await fixture();
    vi.setSystemTime(new Date('2026-10-24T00:10:00Z'));
    const today = f.session('today', '2026-10-24T00:00:00Z', 300);
    await f.put('sessions', { device_id: 'stock', items: [today] });
    // A second later it comes again beside a session that seems to end at 01:00Z.
    vi.setSystemTime(new Date('2026-10-24T00:10:01Z'));
    expect(await f.put('sessions', { device_id: 'stock', items: [today, f.session('later', '2026-10-24T00:55:00Z', 300)] }))
      .toMatchObject({ refused: [] });
    expect((await f.get('summary')).daily).toMatchObject([{ date: '2026-10-24', seconds: 600 }]);
  });

  it('keeps the reading of checkpoints from a clock ahead that arrive a second apart', async () => {
    const f = await fixture();
    // Two queued checkpoints of one session, 600 and 720 seconds, seeming to end 60 and 180 seconds ahead.
    const start = Date.parse('2026-10-24T17:51:00Z') / 1000;
    const checkpoint = (seconds: number) =>
      ({ session_id: 'queued', document: DOC, started_at: start, ended_at: start + seconds, seconds, utc_offset_minutes: 0 });
    await f.put('sessions', { device_id: 'stock', items: [checkpoint(600)] });
    vi.setSystemTime(new Date('2026-10-24T18:00:01Z'));
    expect(await f.put('sessions', { device_id: 'stock', items: [checkpoint(720)] }))
      .toMatchObject({ accepted_session_ids: ['queued'], refused: [] });
    expect(await f.get('summary')).toMatchObject({ seconds: 720, sessions: 1 });
  });

  it('moves nothing back for a record that is refused as a conflict', async () => {
    const f = await fixture();
    await f.put('sessions', { device_id: 'stock', items: [f.session('taken', '2026-10-23T10:00:00Z', 600)] });
    vi.setSystemTime(new Date('2026-10-24T00:10:00Z'));
    // The taken ID for another book, seeming to end an hour ahead, beside a reading of 00:00-00:05Z.
    const other = { ...f.session('taken', '2026-10-24T00:10:00Z', 3600), document: 'b'.repeat(32) };
    expect(await f.put('sessions', { device_id: 'stock', items: [other, f.session('today', '2026-10-24T00:00:00Z', 300)] }))
      .toMatchObject({ refused: [{ session_id: 'taken', reason: 'conflict' }] });
    expect((await f.get('summary')).daily).toMatchObject([{ date: '2026-10-23', seconds: 600 }, { date: '2026-10-24', seconds: 300 }]);
  });

  it('shows a book read only on a sessions-only reader with its time and sessions', async () => {
    const f = await fixture();
    await f.put('sessions', { device_id: 'stock', items: [
      f.session('a', '2026-10-22T20:00:00Z', 1800), f.session('b', '2026-10-24T01:00:00Z', 1200, -300),
    ] });
    const book = async () => (await f.get('books/' + DOC)).combined;
    expect(await book()).toMatchObject({ seconds: 3000, sessions: 2,
      start_date: Date.parse('2026-10-22T00:00:00Z') / 1000,
      daily: [{ date: '2026-10-22', seconds: 1800 }, { date: '2026-10-23', seconds: 1200 }] });

    // A snapshot that saw more of the same reading wins; it doesn't add to the sessions.
    await f.put('books', { device_id: 'crossink', items: [{ document: DOC, v: 5, sessions: 3, seconds: 3600, pages: 40,
      completed: false, avg_fwd: 0, pace_n: 0, eta: 0, start_manual: false, finish_manual: false,
      start_date: Date.parse('2026-10-21T00:00:00Z') / 1000, finished_date: 0, tod: [0, 0, 0, 0], dow: [0, 0, 0, 0, 0, 0, 0] }] });
    expect(await book()).toMatchObject({ seconds: 3600, sessions: 3, pages: 40,
      start_date: Date.parse('2026-10-21T00:00:00Z') / 1000 });
  });
});
