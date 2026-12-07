import { describe, expect, it, vi } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { HISTORY_DEVICE, prepareHistory } from '../src/models/koinsight-import.js';

// Lets a test run the same uploads through the full rewrite, as the reference result.
const mode = vi.hoisted(() => ({ full: false }));
vi.mock('../src/models/koinsight-import.js', async (original) => {
  const actual = await original<typeof import('../src/models/koinsight-import.js')>();
  return { ...actual,
    importHistory: (...args: Parameters<typeof actual.importHistory>) =>
      actual.importHistory(...(mode.full ? args.slice(0, 4) as Parameters<typeof actual.importHistory> : args)) };
});

const at = (date: string) => Date.parse(date) / 1000;
const OTHER = 'b'.repeat(32);
const record = (page: number, start: string, duration: number) => ({ page, total_pages: 200, start_time: at(start), duration });
const body = (pages: unknown[], md5 = DOC, extra = {}) =>
  ({ version: 1, book: { md5, title: 'A book', authors: 'An author' }, timezone: 'Europe/Berlin', pages, ...extra });

async function fixture() {
  const s = makeTestApp();
  const user = await registerUser(s.app);
  const id = Number(s.db.prepare('SELECT id FROM users WHERE username = ?').get(user.username)!.id);
  const upload = async (b: unknown) => {
    const res = await s.app.request('/api/v1/stats/koreader', { method: 'POST', headers: user.headers, body: JSON.stringify(b) });
    expect(res.status).toBe(200);
    return res.json();
  };
  // Everything the import derives, without write times.
  const tables = () => Object.fromEntries([
    ['reader_history_pages', 'SELECT document, page, total_pages, start_time, duration FROM reader_history_pages ORDER BY 1, 4, 2'],
    ['progress_log', 'SELECT document, device_id, percentage, at FROM progress_log ORDER BY 1, 4, 3'],
    ['stats_device_book', 'SELECT device_id, document, payload FROM stats_device_book ORDER BY 1, 2'],
    ['stats_device_book_day', 'SELECT device_id, document, date, seconds FROM stats_device_book_day ORDER BY 1, 2, 3'],
    ['stats_device_global', 'SELECT device_id, device, payload FROM stats_device_global ORDER BY 1'],
    ['stats_device_day', 'SELECT device_id, date, seconds FROM stats_device_day ORDER BY 1, 2'],
    ['stats_counter_snapshots', 'SELECT device_id, document, counter_id, payload FROM stats_counter_snapshots ORDER BY 1, 2, 3'],
    ['stats_counter_days', 'SELECT device_id, document, counter_id, date, seconds FROM stats_counter_days ORDER BY 1, 2, 3, 4'],
    ['documents', 'SELECT document, title, author, status, status_at, start_date, finished_date FROM documents ORDER BY 1'],
    ['connector_queue', 'SELECT * FROM connector_queue'],
  ].map(([name, sql]) => [name, s.db.prepare(sql).all()]));
  return { ...s, ...user, id, upload, tables };
}

const recent = new Date((Math.floor(Date.now() / 1000) - 3600) * 1000).toISOString();
const THIRD = 'c'.repeat(32);
const uploads = [
  // A book first sent without its author, then resent with it and nothing new.
  { ...body([record(7, '2025-10-20T12:00:00Z', 40)], THIRD), book: { md5: THIRD, title: null, authors: null } },
  body([record(7, '2025-10-20T12:00:00Z', 40)], THIRD),
  body([record(10, '2025-11-02T03:30:00Z', 30), record(11, '2025-11-02T03:31:00Z', 45)]),
  body([record(5, '2025-11-04T20:00:00Z', 60)], OTHER),
  // A longer duration, a record already stored and a new day.
  body([record(10, '2025-11-02T03:30:00Z', 50), record(11, '2025-11-02T03:31:00Z', 45), record(40, '2025-11-06T23:30:00Z', 90)]),
  // Resent with nothing new.
  body([record(10, '2025-11-02T03:30:00Z', 50), record(40, '2025-11-06T23:30:00Z', 90)]),
  // KOReader's Finished mark arrives with nothing new.
  body([record(40, '2025-11-06T23:30:00Z', 90)], DOC, { summary: { status: 'complete', modified: '2025-11-07' } }),
  body([record(198, recent, 120)]),
  body([record(5, '2025-11-04T20:00:00Z', 60), record(6, '2025-11-04T20:02:00Z', 30)], OTHER),
];

describe('KOReader stats sync without a full rewrite', () => {
  it('stores exactly what the full rewrite stores', async () => {
    const incremental = await fixture();
    const full = await fixture();
    for (const upload of uploads) {
      mode.full = false;
      const a = await incremental.upload(upload);
      mode.full = true;
      const b = await full.upload(upload);
      mode.full = false;
      expect(a).toEqual(b);
      expect(incremental.tables()).toEqual(full.tables());
    }
    expect(incremental.tables().stats_device_global).toHaveLength(1);
    expect(incremental.tables().documents).toMatchObject([{ document: DOC, status: 'finished' }, { document: OTHER }, { document: THIRD, author: 'An author' }]);
  });

  it('writes nothing when a resent book adds nothing', async () => {
    const s = await fixture();
    await s.upload(uploads[2]);
    const changes = () => Number(s.db.prepare('SELECT total_changes() AS n').get()!.n);
    const before = changes();
    const tables = s.tables();
    expect(await s.upload(uploads[2])).toEqual({ version: 1, document: DOC, accepted: 2, records: 2 });
    expect(changes()).toBe(before);
    expect(s.tables()).toEqual(tables);
  });

  it('rejects an invalid time zone on a resend with nothing new', async () => {
    const s = await fixture();
    await s.upload(uploads[0]);
    const tables = s.tables();
    const res = await s.app.request('/api/v1/stats/koreader', { method: 'POST', headers: s.headers,
      body: JSON.stringify({ ...uploads[1], timezone: 'Not/AZone' }) });
    expect(res.status).toBe(400);
    expect(s.tables()).toEqual(tables);
  });

  it('restores the progress log of a book deleted in Sync and sent again', async () => {
    const incremental = await fixture();
    const full = await fixture();
    for (const s of [incremental, full]) {
      mode.full = s === full;
      await s.upload(uploads[2]);
      expect((await s.app.request(`/api/v1/progress/${DOC}`, { method: 'DELETE', headers: s.headers })).status).toBeLessThan(300);
      await s.upload(uploads[2]);
    }
    mode.full = false;
    expect(incremental.tables()).toEqual(full.tables());
    expect(incremental.tables().progress_log).toHaveLength(2);
  });

  it('rebuilds the book when its finish changed in Sync since the last upload', async () => {
    const s = await fixture();
    await s.upload(uploads[2]);
    s.db.prepare("UPDATE documents SET status = 'finished', finished_date = ?").run(at('2025-11-03T00:00:00Z'));
    await s.upload(uploads[2]);
    const book = JSON.parse(String(s.db.prepare('SELECT payload FROM stats_device_book WHERE device_id = ?').get(HISTORY_DEVICE)!.payload));
    expect(book).toMatchObject({ completed: true, finished_date: at('2025-11-03T00:00:00Z') });
    expect(JSON.parse(String(s.db.prepare('SELECT payload FROM stats_device_global').get()!.payload)).completed).toBe(1);
  });
});

describe('history dates', () => {
  it.each(['America/New_York', 'Europe/Berlin', 'Australia/Lord_Howe', 'Asia/Kathmandu', 'Pacific/Chatham', 'UTC', '+00:01', '-05:07', 'America/St_Johns'])(
    'match formatting each record on its own in %s', timezone => {
      const s = makeTestApp();
      // Every 7 minutes and 13 seconds across both 2025 daylight saving changes on each side of the world.
      // Also St. John's in 2009, which changed its clocks at one minute past midnight.
      const ranges = [['2025-03-08T00:00:00Z', '2025-04-08T00:00:00Z'], ['2025-09-26T00:00:00Z', '2025-11-04T00:00:00Z'],
        ['2009-10-31T12:00:00Z', '2009-11-01T12:00:00Z']];
      const pages = ranges.flatMap(([from, to]) => {
        const out = [];
        for (let t = at(from); t < at(to); t += 433) out.push({ book_md5: DOC, page: 1, total_pages: 2, start_time: t, duration: 1 + t % 50 });
        return out;
      });
      const [book] = prepareHistory(s.db, 1, { books: [{ md5: DOC, title: null, authors: null, reference_pages: null }], pages }, timezone);
      const format = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
      const daily = new Map<string, number>();
      const tod = [0, 0, 0, 0];
      for (const p of pages) {
        const parts = Object.fromEntries(format.formatToParts(p.start_time * 1000).map(x => [x.type, x.value]));
        const date = `${parts.year}-${parts.month}-${parts.day}`, hour = Number(parts.hour);
        daily.set(date, (daily.get(date) ?? 0) + p.duration);
        tod[hour >= 5 && hour < 12 ? 0 : hour < 17 && hour >= 12 ? 1 : hour < 21 && hour >= 17 ? 2 : 3] += p.duration;
      }
      expect(book.daily).toEqual(daily);
      expect(book.snapshot.tod).toEqual(tod);
    });
});
