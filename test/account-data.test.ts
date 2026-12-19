import { describe, expect, it } from 'vitest';
import { ACCOUNT_TABLES } from '../src/models/account-data.js';
import { md5Hex } from '../src/auth/password.js';
import { enqueueAlignment } from '../src/connectors/abs-align.js';
import { saveAlignment } from '../src/models/audio-alignment.js';
import { adoptFilenameTwin } from '../src/models/merge.js';
import { deleteKosyncUserData } from '../src/routes/account.js';
import { seedStatsCounters } from '../src/models/stats-counters.js';
import { DOC, makeTestApp, registerUser } from './helpers.js';

async function fixture() {
  const server = makeTestApp();
  const user = await registerUser(server.app);
  const id = server.db.prepare('SELECT id FROM users WHERE username = ?').get(user.username)!.id as number;
  return { ...server, ...user, id };
}
async function seed(s: Awaited<ReturnType<typeof fixture>>) {
  await s.app.request('/syncs/progress', { method: 'PUT', headers: s.headers, body: JSON.stringify({ document: DOC, device_id: 'reader', progress: '/body/p[2]', percentage: 0.4, metadata: { title: '日本語', authors: 'Author', filename: 'book.epub' } }) });
  s.db.prepare('INSERT INTO bookmarks (user_id, document, id, updated_at) VALUES (?, ?, ?, 12)').run(s.id, DOC, 'bookmark');
  s.db.prepare('INSERT INTO clippings (user_id, document, id, text, updated_at) VALUES (?, ?, ?, ?, 12)').run(s.id, DOC, 'clip', 'A highlight');
  s.db.prepare('INSERT INTO clipping_document_watermarks (user_id, document, timestamp) VALUES (?, ?, 14)')
    .run(s.id, DOC);
  s.db.prepare('INSERT INTO stats_device_day VALUES (?, ?, ?, ?, ?)').run(s.id, 'reader', '2026-10-01', 123, 12);
  s.db.prepare('INSERT INTO stats_device_book_day VALUES (?, ?, ?, ?, ?, ?)').run(s.id, 'reader', DOC, '2026-10-01', 123, 12);
  s.db.prepare('INSERT INTO stats_device_global VALUES (?, ?, ?, ?, ?)').run(s.id, 'reader', 'Reader', '{"total_reading_time":123}', 12);
  s.db.prepare('INSERT INTO stats_device_book VALUES (?, ?, ?, ?, ?)').run(s.id, 'reader', DOC, '{"reading_time":123}', 12);
  s.db.prepare('INSERT INTO reading_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(s.id, 'reader', 'session', DOC, 10, 20, 10, 0, 20);
  s.db.prepare('INSERT INTO document_aliases VALUES (?, ?, ?, ?, ?)').run(s.id, 'opaque-id', DOC, 12, 1);
  s.db.prepare('UPDATE users SET auto_pause_days = 7, profile_slug = ?, display_name = ? WHERE id = ?').run('source-profile', 'Jane Reader', s.id);
  s.db.prepare('INSERT INTO reading_goals (user_id,year,target) VALUES (?,2026,24)').run(s.id);
  s.db.prepare('INSERT INTO reader_history_pages VALUES (?, ?, 1, 100, 1760000000, 30)').run(s.id, DOC);
  seedStatsCounters(s.db, s.id);
}
const archiveOf = async (s: Awaited<ReturnType<typeof fixture>>) => (await s.app.request('/api/v1/account/export', { headers: s.headers })).json();
const restore = (s: Awaited<ReturnType<typeof fixture>>, archive: unknown, mode = 'empty') => s.app.request('/api/v1/account/import', { method: 'POST', headers: s.headers, body: JSON.stringify({ archive, mode }) });

describe('account migration', () => {
  it('accepts older archives without separated clipping watermarks', async () => {
    const source = await fixture();
    await seed(source);
    const archive = await archiveOf(source);
    delete archive.data.clipping_document_watermarks;
    const target = await fixture();
    expect((await restore(target, archive)).status).toBe(200);
    expect(target.db.prepare('SELECT COUNT(*) AS n FROM clipping_document_watermarks WHERE user_id = ?')
      .get(target.id)).toMatchObject({ n: 0 });
    source.db.close(); target.db.close();
  });

  it('rebases imported note versions without exhausting the shared clipping clock', async () => {
    const server = await fixture();
    await seed(server);
    server.db.prepare(`UPDATE clippings SET note = 'Imported note', web_note_override = 1,
      web_note_revision = ? WHERE user_id = ? AND document = ? AND id = 'clip'`)
      .run(Number.MAX_SAFE_INTEGER - 2, server.id, DOC);
    const archive = await archiveOf(server);
    const other = await registerUser(server.app);
    const otherId = server.db.prepare('SELECT id FROM users WHERE username = ?').get(other.username)!.id as number;
    const target = { ...server, ...other, id: otherId };
    expect((await restore(target, archive)).status).toBe(200);
    expect((server.db.prepare('SELECT revision FROM clipping_sync_clock').get() as { revision: number }).revision).toBeLessThan(100);
    const read = async () => (await (await server.app.request(`/api/v1/clippings/${DOC}`, { headers: server.headers })).json()).items[0];
    for (let i = 0; i < 3; i++) {
      const before = await read();
      const saved = await server.app.request(`/api/v1/clippings/${DOC}/clip`, {
        method: 'PATCH', headers: server.headers,
        body: JSON.stringify({ note: `Fresh note ${i}`, revision: before.revision }),
      });
      expect(saved.status).toBe(200);
    }
    expect((await read()).note).toBe('Fresh note 2');
    server.db.close();
  });

  it('keeps a post-restore web note newer than protected notes from the archive', async () => {
    const source = await fixture();
    await seed(source);
    const alias = md5Hex('book.epub');
    source.db.prepare(`UPDATE clippings SET note = 'Canonical old', web_note_override = 1,
      web_note_revision = 100 WHERE user_id = ? AND document = ? AND id = 'clip'`).run(source.id, DOC);
    source.db.prepare(`INSERT INTO clippings
      (user_id, document, id, text, note, web_note_override, web_note_revision, updated_at)
      VALUES (?, ?, 'clip', 'A highlight', 'Alias old', 1, 102, 1)`).run(source.id, alias);
    const archive = await archiveOf(source);
    const target = await fixture();
    expect((await restore(target, archive)).status).toBe(200);
    const before = await (await target.app.request(`/api/v1/clippings/${DOC}`, { headers: target.headers })).json();
    const saved = await target.app.request(`/api/v1/clippings/${DOC}/clip`, {
      method: 'PATCH', headers: target.headers,
      body: JSON.stringify({ note: 'New web note', revision: before.items[0].revision }),
    });
    expect(saved.status).toBe(200);
    expect(adoptFilenameTwin(target.db, target.id, alias, 'book.epub', 1)).toBe(DOC);
    const after = await (await target.app.request(`/api/v1/clippings/${DOC}`, { headers: target.headers })).json();
    expect(after.items[0].note).toBe('New web note');
    source.db.close(); target.db.close();
  });

  it('round trips clipping credit and clears temporary delivery snapshots on replacement', async () => {
    const source = await fixture();
    source.db.prepare('INSERT INTO clippings(user_id,document,id,text,source_document,source_json,updated_at) VALUES(?,?,?,?,?,?,1)')
      .run(source.id, DOC, 'credited', 'A passage', DOC, JSON.stringify({ kind: 'article', title: 'Harbour watch', feed: 'Harbour Journal' }));
    const archive = await archiveOf(source);
    const target = await fixture();
    target.db.prepare(`INSERT INTO crosspaper_deliveries(user_id,binary_document,epub_sha256,source_sha256,filename_document,issue,filename,filesize,articles,delivered_at)
      VALUES(?,?,?,?,?,?,?,?,?,1)`).run(target.id, DOC, DOC, DOC, DOC, '2026-12-01', 'Old.epub', 1, Buffer.from('[]'));
    expect((await restore(target, archive, 'replace')).status).toBe(200);
    expect(target.db.prepare('SELECT COUNT(*) AS n FROM crosspaper_deliveries').get()!.n).toBe(0);
    expect(target.db.prepare('SELECT source_json FROM clippings').get()!.source_json).toBe(archive.data.clippings[0].source_json);
    source.db.close(); target.db.close();
  });

  it('round trips all portable tables between instances and assigns destination identity/cursors', async () => {
    const source = await fixture();
    await seed(source);
    const archive = await archiveOf(source);
    const target = await fixture();
    // Advance destination clocks beyond anything in the source.
    target.db.exec('UPDATE change_seq SET value = 900; UPDATE clipping_sync_clock SET revision = 900');
    expect((await restore(target, archive)).status).toBe(200);
    const exported = await archiveOf(target);
    expect(exported.data).toEqual(archive.data);
    expect(exported.profile.auto_pause_days).toBe(7);
    expect(exported.profile.display_name).toBe('Jane Reader');
    expect(exported.profile.username).toBe(target.username);
    expect(target.db.prepare('SELECT profile_slug FROM users').get()!.profile_slug).not.toBe('source-profile');
    expect(target.db.prepare('SELECT change_seq, server_change_seq FROM progress').get()).toEqual({ change_seq: 901, server_change_seq: 901 });
    expect(target.db.prepare('SELECT revision FROM clippings').get()!.revision).toBe(901);
    expect((await target.app.request('/users/auth', { headers: target.headers })).status).toBe(200);
    for (const table of ACCOUNT_TABLES) expect(archive.data[table].length).toBeGreaterThan(0);
  });

  it('requires explicit replacement, is repeatable, and never touches another account', async () => {
    const s = await fixture();
    await seed(s);
    const archive = await archiveOf(s);
    const other = await registerUser(s.app);
    expect((await restore(s, archive)).status).toBe(409);
    expect((await restore(s, archive, 'replace')).status).toBe(200);
    expect((await restore(s, archive, 'replace')).status).toBe(200);
    expect((await archiveOf(s)).data).toEqual(archive.data);
    const empty = await (await s.app.request('/api/v1/account/export', { headers: other.headers })).json();
    expect(empty.data.documents).toEqual([]);
    expect(JSON.stringify(archive)).not.toMatch(/key_hash|account_id|user_id|profile_slug|credential/);
    expect((await s.app.request('/api/v1/account/export')).status).toBe(401);
    expect((await s.app.request('/api/v1/account/import', { method: 'POST' })).status).toBe(401);
  });

  it.each(['version', 'owner', 'duplicate', 'cycle', 'type', 'missing', 'json'])('rejects %s errors without losing existing data', async (bad) => {
    const s = await fixture();
    await seed(s);
    const original = await archiveOf(s);
    const clock = s.db.prepare('SELECT value FROM change_seq').get();
    const archive = structuredClone(original);
    if (bad === 'version') archive.version = 99;
    if (bad === 'owner') archive.data.documents[0].user_id = 999;
    if (bad === 'duplicate') archive.data.clippings.push(archive.data.clippings[0]);
    if (bad === 'cycle') archive.data.document_aliases[0].document = 'opaque-id';
    if (bad === 'type') archive.data.progress[0].percentage = '0.4';
    if (bad === 'missing') delete archive.data.clippings;
    if (bad === 'json') archive.data.stats_device_global[0].payload = 'bad json';
    expect((await restore(s, archive, 'replace')).status).toBe(400);
    expect((await archiveOf(s)).data).toEqual(original.data);
    expect(s.db.prepare('SELECT value FROM change_seq').get()).toEqual(clock);
  });
});

it('deletes a user whose audiobook has an alignment and a queued job', async () => {
  const s = await fixture();
  // Enqueue first: a saved alignment makes enqueueAlignment a no-op, which
  // would leave this test asserting on an empty jobs table.
  enqueueAlignment(s.db, s.id, 'audiobookshelf', 'li_1', DOC);
  saveAlignment(s.db, s.id, 'audiobookshelf', 'li_1', DOC, {
    durationMs: 1_000, spineLengths: [10], samples: [[0, 0], [10, 1_000]], words: 1, coverage: 1, source: 'test',
  });
  expect(s.db.prepare('SELECT COUNT(*) AS n FROM audio_alignment').get()).toEqual({ n: 1 });
  expect(s.db.prepare('SELECT COUNT(*) AS n FROM audio_align_jobs').get()).toEqual({ n: 1 });
  // Both tables reference users(id): leaving either behind aborts the delete.
  deleteKosyncUserData(s.db, s.id, s.username);
  expect(s.db.prepare('SELECT COUNT(*) AS n FROM audio_alignment').get()).toEqual({ n: 0 });
  expect(s.db.prepare('SELECT COUNT(*) AS n FROM audio_align_jobs').get()).toEqual({ n: 0 });
  expect(s.db.prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').get(s.id)).toEqual({ n: 0 });
});
