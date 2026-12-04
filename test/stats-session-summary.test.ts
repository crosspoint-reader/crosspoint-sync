import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';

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
    const snapshot = (device_id: string, seconds: number, sessions: number, daily: { date: string; seconds: number }[]) =>
      put('global', { device_id, device: 'Reader', v: 5, seconds, sessions, daily, pages: 0, completed: 0,
        tod: [0, 0, 0, 0], dow: [0, 0, 0, 0, 0, 0, 0], anchor_day: 0, history_b64: '', streak: 0 });
    return { app, get, put, session, snapshot };
  }

  it('counts stock firmware uploads without snapshots, including retries and local dates', async () => {
    const f = await fixture();
    const items = [f.session('a', '2026-10-24T01:00:00Z', 1800, -300),
      f.session('b', '2026-10-24T12:00:00Z', 2700)];
    const body = { device_id: 'reader', items };
    expect(await f.put('sessions', body)).toMatchObject({ accepted_session_ids: ['a', 'b'], refused: [] });
    await f.put('sessions', body);
    expect(await f.get('summary')).toMatchObject({ seconds: 4500, sessions: 2, daily: [
      { date: '2026-10-23', seconds: 1800 }, { date: '2026-10-24', seconds: 2700 },
    ] });
    expect(await f.get('overview')).toMatchObject({ seconds: 4500, sessions: 2, today_seconds: 2700,
      week_seconds: 4500, reading_days: 2 });
    const other = await registerUser(f.app);
    expect(await (await f.app.request('/api/v1/stats/summary', { headers: other.headers })).json())
      .toMatchObject({ seconds: 0, sessions: 0, daily: [] });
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
    expect(await f.get('summary')).toMatchObject({ seconds: 14700, sessions: 8, daily: [{ date, seconds: 14700 }] });
    expect(await f.get('overview')).toMatchObject({ seconds: 14700, sessions: 8, today_seconds: 14700 });
  });
});
