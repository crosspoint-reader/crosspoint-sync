import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { serve } from '@hono/node-server';
import { createApp } from '../dist/app.js';
import { openDatabase, migrate } from '../dist/db/db.js';

// After npm run build and a CrossInk PlatformIO simulator build:
// node test/daily-print-pages-firmware-smoke.mjs /path/to/.pio/build/simulator/program
assert.equal(process.argv.length, 3, 'Pass the CrossInk simulator executable');
const program = resolve(process.argv[2]);
const db = openDatabase(':memory:');
migrate(db);
const app = createApp(db, { basePath: '', kindleServerRegistration: false, registrationDisabled: false, authRateLimitPerMinute: 0, trustProxy: false, corsOrigins: '*' });
const username = 'page-count-fixture';
const password = 'disposable-local-fixture';
const key = createHash('md5').update(password).digest('hex');
const json = { 'content-type': 'application/json' };
const headers = { ...json, 'x-auth-user': username, 'x-auth-key': key };
const scratch = mkdtempSync(join(tmpdir(), 'daily-print-pages-fixture-'));
mkdirSync(join(scratch, 'fs_'));
const captured = [];
let userId;
const server = serve({ fetch: async (request, ...args) => {
  if (request.method === 'PUT' && new URL(request.url).pathname === '/api/v1/stats/sessions') {
    const data = await request.clone().json();
    captured.push(data);
    for (const row of data.items) {
      db.prepare('INSERT OR IGNORE INTO documents (user_id, document, title, cover_checked_at, page_count, updated_at) VALUES (?, ?, ?, 1, 400, 0)')
        .run(userId, row.document, 'Disposable offline reading fixture');
    }
  }
  return app.fetch(request, ...args);
}, hostname: '127.0.0.1', port: 0 });
await new Promise(res => server.once('listening', res));
const url = 'http://127.0.0.1:' + server.address().port;
const request = (path, options) => fetch(url + path, { headers, ...options });
const activityFor = async () => {
  const response = await request('/api/v1/stats/activity?tz=0');
  assert.equal(response.status, 200);
  return response.json();
};
try {
  assert.equal((await request('/users/create', { method: 'POST', headers: json, body: JSON.stringify({ username, password: key }) })).status, 201);
  userId = db.prepare('SELECT id FROM users WHERE username=?').get(username).id;
  const env = { ...process.env, SDL_VIDEODRIVER: 'dummy', CROSSPOINT_SIM_SD: join(scratch, 'fs_'),
    CROSSINK_SIMULATOR_SMOKE_TEST: '1', CROSSINK_STATS_TEST_SERVER: url,
    CROSSINK_STATS_TEST_USER: username, CROSSINK_STATS_TEST_PASSWORD: password, CROSSINK_STATS_TEST_DAILY_PROGRESS: '1' };
  const child = spawn(program, [], { cwd: scratch, env, stdio: ['ignore','pipe','pipe'] });
  let logs = '';
  child.stdout.on('data', b => logs += b);
  child.stderr.on('data', b => logs += b);
  const timeout = setTimeout(() => child.kill('SIGKILL'), 120_000);
  const status = await new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  clearTimeout(timeout);
  assert.equal(status, 0, logs.slice(-4000));
  assert.ok(captured.length, 'C++ sender must reach the actual server over TCP');
  const rows = captured.flatMap(b => b.items);
  const crossing = rows.find(row => row.daily_progress?.length === 2);
  assert.ok(crossing, JSON.stringify(rows));
  assert.equal(crossing.seconds, 80);
  assert.deepEqual(crossing.daily_progress, [
    { date: '2026-12-17', start_progress_permille: 100, end_progress_permille: 200 },
    { date: '2026-12-18', start_progress_permille: 200, end_progress_permille: 350 },
  ]);
  const bookResponse = await request('/api/v1/stats/books/' + crossing.document + '/activity');
  assert.equal(bookResponse.status, 200);
  const book = await bookResponse.json();
  assert.deepEqual(book.days.map(d=>[d.day,d.pages,d.seconds]), [
    ['2026-12-17',40,40],['2026-12-18',60,40],
  ]);
  const actual = await activityFor();
  const dated = actual.days.filter(d => d.pages > 0).filter(d => crossing.daily_progress.some(r=>r.date===d.day));
  const observed = dated.map(d=>[d.day,d.pages]);
  assert.deepEqual(observed, [['2026-12-17',40],['2026-12-18',60]]);
  const putProgress = async (percentage, timestamp) => {
    const response = await request('/api/v1/progress', { method: 'PUT', body: JSON.stringify({
      document: crossing.document, device: 'fixture', device_id: 'position-fixture',
      percentage, progress: '/body/DocFragment[1]/body/p[1]', timestamp,
    }) });
    assert.equal(response.status, 200, await response.text());
  };
  await putProgress(0.1, crossing.started_at - 60);
  await putProgress(0.35, crossing.ended_at + 86400);
  const withProgressSync = await activityFor();
  assert.deepEqual(withProgressSync.days.filter(d=>d.pages).map(d=>[d.day,d.pages]), observed,
    'a later regular progress sync must not add pages or move them to sync day');
  for (const payload of captured.slice()) {
    const replay = await request('/api/v1/stats/sessions', { method: 'PUT', body: JSON.stringify(payload) });
    assert.equal(replay.status, 200);
  }
  const replayed = await activityFor();
  assert.deepEqual(replayed.days, withProgressSync.days, 'replay cannot add pages');
  console.log('CrossInk → local Sync: 40/60 print pages, 40/40 reading seconds, no extra pages on sync or retry');
} finally {
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(scratch, { recursive: true, force: true });
}
