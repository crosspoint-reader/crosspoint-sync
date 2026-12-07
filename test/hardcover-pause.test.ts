import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { autoPause, setAutoPauseDays } from '../src/models/pause.js';
import { backfillConnector } from '../src/connectors/fanout.js';
import { claimReady, enqueue } from '../src/connectors/queue.js';
import { drainQueue } from '../src/connectors/runner.js';
import { getMatch, getMatchSnapshot, saveMatch, seedSidecarMatches, setMatchSnapshot, upsertAccount } from '../src/connectors/store.js';
import type { HttpTransport } from '../src/connectors/types.js';

const DAY = 86400;
const START = Date.parse('2026-09-01T12:00:00Z') / 1000;
const advance = (days: number) => vi.setSystemTime((START + days * DAY) * 1000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  advance(0);
  vi.stubEnv('TOKEN_ENC_KEY', 'a'.repeat(64));
  resetEncryptionKeyCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetEncryptionKeyCache();
});

async function reader(source: 'manual' | 'auto' = 'manual') {
  const { app, db } = makeTestApp();
  const { headers, username } = await registerUser(app);
  const userId = (db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number }).id;
  upsertAccount(db, userId, 'hardcover', { token: 'test-token' }, 'Gummy');
  saveMatch(db, userId, 'hardcover', DOC, { externalId: '42', confidence: 1 }, source);
  const remote = {
    status: 2,
    read: { id: 9, started_at: '2026-08-20' as string | null, finished_at: null as string | null, progress_pages: 80,
      edition: { id: 7, pages: 200 } },
    statusWrites: [] as number[],
    readWrites: 0,
    failure: null as 'empty' | 'error' | '429' | null,
    duringLookup: undefined as (() => void) | undefined,
    duringStatus: undefined as (() => void) | undefined,
    duringDelete: undefined as (() => void) | undefined,
    resumeCreatesRead: false,
    resumeClosesRead: false,
    resumeEdition: undefined as { id: number; pages: number } | undefined,
    failOpenReadOnce: false,
    noOpenReads: false,
    olderRead: undefined as { id: number; started_at: string | null; finished_at: string | null; progress_pages: number; edition: { id: number; pages: number } } | undefined,
  };
  const http: HttpTransport = async (_url, init) => {
    const { query, variables: v } = JSON.parse(init.body!);
    let body: unknown;
    if (query.includes('query OpenRead') && remote.failOpenReadOnce) {
      remote.failOpenReadOnce = false;
      return { status: 200, json: async () => ({}), text: async () => '{}' };
    }
    if (query.includes('query Ctx') || query.includes('query OpenRead')) {
      remote.duringLookup?.();
      remote.duringLookup = undefined;
      body = { data: { me: [{ user_books: [{ id: 5, status_id: remote.status,
        edition: remote.read.edition, user_book_reads: remote.noOpenReads ? [] : [remote.read, ...(remote.olderRead ? [remote.olderRead] : [])] }] }],
        editions: [remote.read.edition, ...(remote.olderRead ? [remote.olderRead.edition] : [])] } };
    } else if (query.includes('mutation UpdStatus')) {
      if (remote.failure === '429') return { status: 429, json: async () => ({}), text: async () => '' };
      if (remote.failure === 'empty') body = {};
      else if (remote.failure === 'error') body = { data: { update_user_book: { error: 'status refused', user_book: null } } };
      else {
        if (remote.resumeCreatesRead && remote.status === 4 && v.statusId === 2) {
          remote.olderRead = remote.read;
          remote.read = { ...remote.read, id: 10, started_at: new Date().toISOString().slice(0, 10), progress_pages: 0,
            edition: remote.resumeEdition ?? remote.read.edition };
        }
        if (remote.resumeClosesRead && remote.status === 4 && v.statusId === 2) remote.noOpenReads = true;
        remote.status = v.statusId;
        remote.statusWrites.push(v.statusId);
        const duringStatus = remote.duringStatus;
        remote.duringStatus = undefined;
        duringStatus?.();
        body = { data: { update_user_book: { user_book: { id: 5 } } } };
      }
    } else if (query.includes('mutation UpdRead') || query.includes('mutation InsRead')) {
      const inserting = query.includes('mutation InsRead');
      if (inserting) {
        expect(v.id).toBe(5);
        remote.read.id = 11;
        remote.noOpenReads = false;
      }
      const target = inserting || v.id === remote.read.id ? remote.read
        : v.id === remote.olderRead?.id ? remote.olderRead : undefined;
      if (!target) throw new Error(`Unknown read ${v.id}`);
      remote.readWrites++;
      target.progress_pages = v.pages;
      target.started_at = v.startedAt;
      target.finished_at = v.finishedAt;
      target.edition = [remote.read.edition, remote.olderRead?.edition, remote.resumeEdition]
        .find((e) => e?.id === v.editionId) ?? target.edition;
      body = { data: { [inserting ? 'insert_user_book_read' : 'update_user_book_read']: { user_book_read: { id: target.id } } } };
    } else if (query.includes('mutation DelRead')) {
      remote.olderRead = undefined;
      const duringDelete = remote.duringDelete;
      remote.duringDelete = undefined;
      duringDelete?.();
      body = { data: { delete_user_book_read: { id: v.id } } };
    } else {
      throw new Error(`Unexpected Hardcover operation: ${query}`);
    }
    return { status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const push = async (percentage: number, hardcoverId?: string) => {
    const res = await app.request('/syncs/progress', { method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: `/body/p[${percentage * 100}]`, percentage,
        device: 'reader', device_id: 'reader', metadata: { title: 'Dune', authors: 'Frank Herbert', hardcover_id: hardcoverId } }) });
    expect(res.status).toBe(200);
  };
  const drain = () => drainQueue(db, http, 20);
  const setStatus = async (status: string | null) => {
    const res = await app.request(`/api/v1/documents/${DOC}/status`, { method: 'PUT', headers, body: JSON.stringify({ status }) });
    expect(res.status).toBe(200);
  };
  await push(0.4);
  await drain();
  remote.statusWrites = [];
  remote.readWrites = 0;
  return { app, db, headers, userId, remote, push, drain, setStatus };
}

describe('Hardcover automatic pause syncing', () => {
  it('queues the daily pause once and preserves pages and reading dates', async () => {
    const r = await reader();
    advance(31);
    expect(autoPause(r.db)).toBe(1);
    expect(claimReady(r.db, 20)).toHaveLength(1);
    expect(autoPause(r.db)).toBe(0);
    await r.drain();
    expect(r.remote.status).toBe(4);
    expect(r.remote.statusWrites).toEqual([4]);
    expect(r.remote.readWrites).toBe(0);
    expect(r.remote.read).toMatchObject({ progress_pages: 80, started_at: '2026-08-20', finished_at: null });
  });

  it('queues pauses triggered by a lazy progress read', async () => {
    const r = await reader();
    advance(31);
    await r.app.request(`/syncs/progress/${DOC}`, { headers: r.headers });
    await r.drain();
    expect(r.remote.status).toBe(4);
  });

  it('resumes when reading advances without starting another read', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    expect(r.remote.status).toBe(4);
    advance(32);
    await r.push(0.5);
    await r.drain();
    expect(r.remote.status).toBe(2);
    expect(r.remote.read).toMatchObject({ id: 9, progress_pages: 100, started_at: '2026-08-20', finished_at: null });
  });

  it('keeps unchanged device syncs paused', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.status = 4;
    await r.push(0.4);
    await r.drain();
    expect(r.remote.status).toBe(4);
    expect(r.remote.readWrites).toBe(0);
  });

  it('does not let delayed progress or completion undo a local pause', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.status = 4;
    enqueue(r.db, r.userId, 'hardcover', { kind: 'finished', document: DOC, percentage: 1, timestamp: START });
    await r.drain();
    expect(r.remote.status).toBe(4);
    expect(r.remote.readWrites).toBe(0);
  });

  it('does not let a delayed pause re-pause a resumed book', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    r.remote.failure = '429';
    await r.drain();
    advance(32);
    r.remote.failure = null;
    await r.push(0.5);
    await r.drain();
    advance(33);
    await r.drain();
    expect(r.remote.status).toBe(2);
    expect(r.remote.statusWrites).not.toContain(4);
    expect(r.remote.read.progress_pages).toBe(100);
  });

  it.each([0, 60])('resumes after the inactivity setting changes to %i days', async (days) => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    expect(r.remote.status).toBe(4);
    setAutoPauseDays(r.db, r.userId, days);
    await r.drain();
    expect(r.remote.status).toBe(2);
    expect(r.remote.readWrites).toBe(0);
  });

  it('backfills an already paused book through Sync now', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    r.db.prepare('DELETE FROM connector_queue').run();
    expect(backfillConnector(r.db, r.userId, 'hardcover')).toBe(1);
    await r.drain();
    expect(r.remote.status).toBe(4);
    expect(r.remote.readWrites).toBe(0);
  });

  it('rechecks local state after the Hardcover lookup', async () => {
    const r = await reader();
    advance(31);
    enqueue(r.db, r.userId, 'hardcover', { kind: 'progress', document: DOC, percentage: 0.4, timestamp: START });
    r.remote.duringLookup = () => { autoPause(r.db); };
    await r.drain();
    expect(r.remote.status).toBe(4);
    expect(r.remote.readWrites).toBe(0);
  });

  it.each(['empty', 'error', '429'] as const)('does not acknowledge a %s pause status write', async (failure) => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    r.remote.failure = failure;
    await r.drain();
    const row = r.db.prepare("SELECT status, last_error FROM connector_queue WHERE kind = 'status'").get() as any;
    expect(row).toBeDefined();
    expect(row.status).not.toBe('done');
    expect(row.last_error).toBeTruthy();
    expect(r.remote.readWrites).toBe(0);
  });

  it('does not downgrade a book already Read on Hardcover', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    r.remote.status = 3;
    await r.drain();
    expect(r.remote.status).toBe(3);
    expect(r.remote.statusWrites).toEqual([]);
    expect(r.remote.readWrites).toBe(0);
  });

  it('ignores a delayed completion after resuming a paused book', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    advance(32);
    await r.push(0.5);
    await r.drain();
    enqueue(r.db, r.userId, 'hardcover', { kind: 'finished', document: DOC, percentage: 1, timestamp: START });
    await r.drain();
    expect(r.remote.status).toBe(2);
    expect(r.remote.read.progress_pages).toBe(100);
    expect(r.remote.read.finished_at).toBeNull();
  });

  it('retries a same-second resume during a pause write', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    r.remote.duringStatus = () => setAutoPauseDays(r.db, r.userId, 0);
    await r.drain();
    const row = r.db.prepare("SELECT status FROM connector_queue WHERE kind = 'status'").get() as any;
    expect(row.status).toBe('pending');
    advance(32);
    await r.drain();
    expect(r.remote.status).toBe(2);
  });

  it('preserves progress and start date if Hardcover creates a fresh read on resume', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.resumeCreatesRead = true;
    setAutoPauseDays(r.db, r.userId, 0);
    await r.drain();
    expect(r.remote.status).toBe(2);
    expect(r.remote.read).toMatchObject({ progress_pages: 80, started_at: '2026-08-20', finished_at: null });
  });


  it('does not land a stale completion while a newer automatic pause is being queued', async () => {
    const r = await reader();
    advance(31);
    enqueue(r.db, r.userId, 'hardcover', { kind: 'finished', document: DOC, percentage: 1, timestamp: START });
    r.remote.duringStatus = () => { autoPause(r.db); };
    await r.drain();
    autoPause(r.db);
    await r.drain();
    expect(r.remote.status).toBe(4);
    expect(r.remote.statusWrites).not.toContain(3);
  });

  it('restores a zero-page read start date after the resume lookup fails', async () => {
    const r = await reader();
    r.remote.read.progress_pages = 0;
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.resumeCreatesRead = true;
    r.remote.failOpenReadOnce = true;
    setAutoPauseDays(r.db, r.userId, 0);
    await r.drain();
    expect((r.db.prepare("SELECT status FROM connector_queue WHERE kind = 'status'").get() as any).status).toBe('pending');
    advance(32);
    await r.drain();
    expect(r.remote.read).toMatchObject({ progress_pages: 0, started_at: '2026-08-20', finished_at: null });
  });

  it('keeps a same-second status change during duplicate cleanup pending', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.resumeCreatesRead = true;
    setAutoPauseDays(r.db, r.userId, 0);
    r.remote.duringDelete = () => setAutoPauseDays(r.db, r.userId, 30);
    await r.drain();
    expect((r.db.prepare("SELECT status FROM connector_queue WHERE kind = 'status'").get() as any).status).toBe('pending');
    advance(32);
    await r.drain();
    expect(r.remote.status).toBe(4);
  });

  it.each([0, 80])('preserves the original start date through an intervening progress push after a failed resume lookup (%i pages)', async (pages) => {
    const r = await reader();
    r.remote.read.progress_pages = pages;
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.resumeCreatesRead = true;
    r.remote.failOpenReadOnce = true;
    setAutoPauseDays(r.db, r.userId, 0);
    await r.drain();
    await r.push(0.5);
    await r.drain();
    expect(r.remote.olderRead).toBeUndefined();
    expect(r.remote.read).toMatchObject({ progress_pages: 100, started_at: '2026-08-20', finished_at: null });
    advance(32);
    await r.drain();
    expect(r.remote.read).toMatchObject({ progress_pages: 100, started_at: '2026-08-20', finished_at: null });
  });

  it('leaves unrelated open reads alone when a status event finds Hardcover already Reading', async () => {
    const r = await reader();
    r.remote.olderRead = { ...r.remote.read, id: 8, started_at: '2025-01-01', progress_pages: 20 };
    enqueue(r.db, r.userId, 'hardcover', { kind: 'status', document: DOC, timestamp: START });
    await r.drain();
    expect(r.remote.readWrites).toBe(0);
    expect(r.remote.read).toMatchObject({ id: 9, progress_pages: 80, started_at: '2026-08-20' });
    expect(r.remote.olderRead).toMatchObject({ id: 8, progress_pages: 20, started_at: '2025-01-01' });
  });

  it('preserves pending resume recovery when an auto match gains the same sidecar target', async () => {
    const r = await reader('auto');
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.resumeCreatesRead = true;
    r.remote.failOpenReadOnce = true;
    setAutoPauseDays(r.db, r.userId, 0);
    await r.drain();
    await r.push(0.4, '42');
    expect(getMatch(r.db, r.userId, 'hardcover', DOC)?.source).toBe('sidecar');
    advance(32);
    await r.drain();
    expect((r.db.prepare("SELECT status FROM connector_queue WHERE kind = 'status'").get() as any).status).toBe('done');
    expect(r.remote.read).toMatchObject({ progress_pages: 80, started_at: '2026-08-20', finished_at: null });
  });

  it('clears pending resume recovery when a sidecar points to a different target', async () => {
    const r = await reader('auto');
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.resumeCreatesRead = true;
    r.remote.failOpenReadOnce = true;
    setAutoPauseDays(r.db, r.userId, 0);
    await r.drain();
    expect(getMatchSnapshot(r.db, r.userId, 'hardcover', '42')).toMatchObject({ id: 9, started_at: '2026-08-20' });
    seedSidecarMatches(r.db, r.userId, DOC, { hardcover: '43' }, () => true);
    expect(getMatchSnapshot(r.db, r.userId, 'hardcover', '43')).toBeNull();
  });

  it('keeps resetting Spotify snapshots when the same match is saved again', async () => {
    const r = await reader();
    saveMatch(r.db, r.userId, 'spotify', DOC, { externalId: 'a1', confidence: 1 }, 'auto');
    setMatchSnapshot(r.db, r.userId, 'spotify', 'a1', { chapterId: 'c1', positionMs: 1200 });
    saveMatch(r.db, r.userId, 'spotify', DOC, { externalId: 'a1', confidence: 1 }, 'sidecar');
    expect(getMatchSnapshot(r.db, r.userId, 'spotify', 'a1')).toBeNull();
  });

  it.each([
    ['2026-08-20', '2026-08-20'],
    [null, '2026-10-02'],
  ])('inserts a recovered read using start date %s, falling back only when absent', async (startedAt, expected) => {
    const r = await reader();
    r.remote.read.started_at = startedAt;
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.resumeCreatesRead = true;
    r.remote.failOpenReadOnce = true;
    setAutoPauseDays(r.db, r.userId, 0);
    await r.drain();
    r.remote.noOpenReads = true;
    advance(32);
    await r.drain();
    expect((r.db.prepare("SELECT status FROM connector_queue WHERE kind = 'status'").get() as any).status).toBe('done');
    expect(r.remote.read).toMatchObject({ id: 11, progress_pages: 80, started_at: expected, finished_at: null });
  });

  it('still backfills progress when the local status changed after the last read', async () => {
    const r = await reader();
    advance(2);
    await r.setStatus('reading');
    r.db.prepare('DELETE FROM connector_queue').run();
    r.remote.read.progress_pages = 0;
    expect(backfillConnector(r.db, r.userId, 'hardcover')).toBe(1);
    await r.drain();
    expect(r.remote.read.progress_pages).toBe(80);
  });

  it('resumes through Sync now when the inactivity setting changed while nothing was queued', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    expect(r.remote.status).toBe(4);
    setAutoPauseDays(r.db, r.userId, 0);
    r.db.prepare('DELETE FROM connector_queue').run();
    expect(backfillConnector(r.db, r.userId, 'hardcover')).toBe(1);
    await r.drain();
    expect(r.remote.status).toBe(2);
  });

  it('lands the pages and finish date when a paused book is finished', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    expect(r.remote.status).toBe(4);
    advance(32);
    await r.push(1);
    await r.drain();
    expect(r.remote.status).toBe(3);
    expect(r.remote.read).toMatchObject({ progress_pages: 200, finished_at: '2026-10-03' });
  });

  it('pauses a book merged into another document after the pause was queued', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    r.db.prepare(`UPDATE connector_queue SET payload = json_set(payload, '$.document', 'merged-away') WHERE kind = 'status'`).run();
    await r.drain();
    expect(r.remote.status).toBe(4);
  });

  it('retries a progress-driven resume whose read lookup is not confirmed', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    setAutoPauseDays(r.db, r.userId, 0);
    r.db.prepare('DELETE FROM connector_queue').run();
    r.remote.resumeCreatesRead = true;
    r.remote.failOpenReadOnce = true;
    enqueue(r.db, r.userId, 'hardcover', { kind: 'progress', document: DOC, percentage: 0.5, timestamp: START + 32 * DAY });
    await r.drain();
    expect((r.db.prepare("SELECT status FROM connector_queue WHERE kind = 'progress'").get() as any).status).toBe('pending');
    advance(33);
    await r.drain();
    expect(r.remote.olderRead).toBeUndefined();
    expect(r.remote.read).toMatchObject({ id: 10, progress_pages: 100, started_at: '2026-08-20', finished_at: null });
  });

  it('keeps the original edition when progress lands before a failed resume is repaired', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.resumeCreatesRead = true;
    r.remote.resumeEdition = { id: 8, pages: 400 };
    r.remote.failOpenReadOnce = true;
    setAutoPauseDays(r.db, r.userId, 0);
    await r.drain();
    await r.push(0.5);
    await r.drain();
    expect(r.remote.read).toMatchObject({ progress_pages: 100, edition: { id: 7, pages: 200 }, started_at: '2026-08-20' });
  });

  it('syncs a manual pause and a manual resume', async () => {
    const r = await reader();
    await r.setStatus('paused');
    await r.drain();
    expect(r.remote.status).toBe(4);
    await r.setStatus(null);
    await r.drain();
    expect(r.remote.status).toBe(2);
    expect(r.remote.read).toMatchObject({ id: 9, progress_pages: 80, started_at: '2026-08-20' });
  });

  it('starts a read with the saved pages and start date when resuming leaves no open read', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.resumeClosesRead = true;
    setAutoPauseDays(r.db, r.userId, 0);
    await r.drain();
    expect(r.remote.status).toBe(2);
    expect(r.remote.read).toMatchObject({ id: 11, progress_pages: 80, started_at: '2026-08-20', finished_at: null });
  });

  it('resumes a book marked Reading by hand near its end', async () => {
    const r = await reader();
    r.db.prepare('UPDATE progress SET percentage = 0.985').run();
    await r.setStatus('paused');
    await r.drain();
    expect(r.remote.status).toBe(4);
    await r.setStatus('reading');
    await r.drain();
    expect(r.remote.status).toBe(2);
  });

  it('does not move a book back to Currently Reading while repairing a resume', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.resumeCreatesRead = true;
    r.remote.failOpenReadOnce = true;
    setAutoPauseDays(r.db, r.userId, 0);
    await r.drain();
    r.remote.status = 1;
    r.remote.statusWrites = [];
    advance(32);
    await r.drain();
    expect(r.remote.status).toBe(1);
    expect(r.remote.statusWrites).toEqual([]);
  });

  it('forgets a pending resume once the book is moved to another shelf', async () => {
    const r = await reader();
    advance(31);
    autoPause(r.db);
    await r.drain();
    r.remote.resumeCreatesRead = true;
    r.remote.failOpenReadOnce = true;
    setAutoPauseDays(r.db, r.userId, 0);
    await r.drain();
    expect(getMatchSnapshot(r.db, r.userId, 'hardcover', '42')).not.toBeNull();
    r.remote.status = 5;
    advance(32);
    await r.drain();
    expect(r.remote.status).toBe(5);
    expect(getMatchSnapshot(r.db, r.userId, 'hardcover', '42')).toBeNull();
  });

});
