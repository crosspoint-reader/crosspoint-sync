import { expect, it } from 'vitest';
import { makeTestApp, registerUser } from './helpers.js';
import { coalesce, groupSessions, readingSpans, sessionDocuments } from '../src/models/session-spans.js';

const span = (started_at: number, ended_at: number, seconds = ended_at - started_at) =>
  ({ started_at, ended_at, seconds });

it('counts overlapping time once and preserves disjoint reading inside pauses', () => {
  expect(coalesce([span(0, 60), span(30, 90)])).toEqual([span(0, 90)]);
  expect(coalesce([span(540, 2400, 120), span(600, 720), span(1800, 2400, 120)]))
    .toEqual([span(540, 2400, 240)]);
});

it('closes only gaps below the limit without changing the source spans or counting pauses', () => {
  const spans = [span(0, 30), span(629, 659), span(1259, 1289)];
  const original = structuredClone(spans);
  expect(groupSessions(spans, 600)).toEqual([span(0, 659, 60), span(1259, 1289)]);
  expect(spans).toEqual(original);
});

it('discovers canonical books and reads only eligible spans without modifying history', async () => {
  const { app, db } = makeTestApp();
  await registerUser(app);
  await registerUser(app);
  const since = 1_790_000_000;
  const firmware = db.prepare(`INSERT INTO reading_sessions
    (user_id, device_id, session_id, document, started_at, ended_at, seconds, utc_offset_minutes, created_at)
    VALUES (1, 'reader', ?, ?, ?, ?, 60, 0, ?)`);
  firmware.run('a', 'mixed', since, since + 60, since);
  firmware.run('b', 'firmware', since - 1, since + 59, since);
  const alias = db.prepare('INSERT INTO document_aliases (user_id, alias, document, merge_stats, created_at) VALUES (1, ?, ?, ?, ?)');
  alias.run('joined', 'mixed', 1, since);
  alias.run('separate', 'mixed', 0, since);
  const page = db.prepare('INSERT INTO reader_history_pages VALUES (?, ?, 1, 100, ?, ?)');
  page.run(1, 'joined', since - 10, 110);
  page.run(1, 'joined', since, 10);
  page.run(1, 'joined', since + 650, 50); // still within 600s of the longest skipped timer
  page.run(1, 'joined', since + 1300, 60);
  page.run(1, 'separate', since + 1400, 60);
  page.run(1, 'pages', since, 60);
  page.run(2, 'mixed', since + 1500, 60);
  page.run(2, 'other', since + 1600, 60);

  const history = () => ['reading_sessions', 'reader_history_pages'].map(t => db.prepare(`SELECT * FROM ${t}`).all());
  const before = history();
  expect(sessionDocuments(db, 1).sort()).toEqual(['firmware', 'mixed', 'pages']);
  expect(readingSpans(db, 1, 'firmware', since, 600)).toEqual([]);
  expect(readingSpans(db, 1, 'pages', since, 600)).toEqual([]);
  const read = () => readingSpans(db, 1, 'mixed', since, 600);
  const first = read();
  expect(first).toEqual([span(since, since + 60), span(since + 1300, since + 1360)]);
  expect(read()).toEqual(first);
  expect(history()).toEqual(before);
});
