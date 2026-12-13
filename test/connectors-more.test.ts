import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { SAVE_CREDENTIAL, type HttpTransport } from '../src/connectors/types.js';
import { drainQueue } from '../src/connectors/runner.js';
import { claimReady } from '../src/connectors/queue.js';
import { kosyncConnector, baseUrl } from '../src/connectors/kosync.js';
import { bookfusionConnector, extractBooks } from '../src/connectors/bookfusion.js';
import { hardcoverConnector, _resetHardcoverLimits } from '../src/connectors/hardcover.js';
import { audiobookshelfConnector, baseUrl as absBaseUrl } from '../src/connectors/audiobookshelf.js';
import { bookorbitConnector } from '../src/connectors/bookorbit.js';
import { pollConnector } from '../src/connectors/fanin.js';
import { getMatch, saveMatch } from '../src/connectors/store.js';

function fakeTransport() {
  const calls: { url: string; method: string; body?: string }[] = [];
  const handlers: { match: string; status: number; body: unknown }[] = [];
  const t: HttpTransport = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    const h = [...handlers].reverse().find((x) => url.includes(x.match) || (init.body ?? '').includes(x.match));
    const status = h?.status ?? 200;
    const body = h?.body ?? {};
    return { status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), json: async () => body };
  };
  return { transport: t, calls, on: (m: string, s: number, b: unknown) => handlers.push({ match: m, status: s, body: b }) };
}

const KEY = { TOKEN_ENC_KEY: 'a'.repeat(64) };
beforeEach(() => { Object.assign(process.env, KEY); resetEncryptionKeyCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); });

describe('kosync mirror connector (unit)', () => {
  it('normalizes server URLs', () => {
    expect(baseUrl('sync.koreader.rocks:443')).toBe('https://sync.koreader.rocks:443');
    expect(baseUrl('https://x.com/')).toBe('https://x.com');
  });

  it('matches by identity (no network, same document hash)', async () => {
    const fake = fakeTransport();
    const m = await kosyncConnector.match({ server: 's', username: 'u', password: 'p' }, { document: DOC, title: null, author: null, filename: null }, fake.transport);
    expect(m).toEqual({ externalId: DOC, confidence: 1 });
    expect(fake.calls).toHaveLength(0);
  });

  it('validate hits /users/auth with x-auth headers', async () => {
    const fake = fakeTransport();
    fake.on('/users/auth', 200, {});
    const v = await kosyncConnector.validate({ server: 'srv.test', username: 'u', password: 'p' }, fake.transport);
    expect(v.ok).toBe(true);
    expect(fake.calls[0].url).toContain('/users/auth');
  });

  it('sends Basic auth only to Calibre-Web /kosync servers', async () => {
    const seen: Record<string, string>[] = [];
    const t: HttpTransport = async (_url, init) => {
      seen.push(init.headers as Record<string, string>);
      return { status: 200, text: async () => '{}', json: async () => ({}) };
    };
    await kosyncConnector.validate({ server: 'cwa.test/kosync/', username: 'u', password: 'p' }, t);
    await kosyncConnector.validate({ server: 'srv.test', username: 'u', password: 'p' }, t);
    expect(seen[0].authorization).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);
    expect(seen[1].authorization).toBeUndefined();
  });

  it('push forwards progress string + position to the target', async () => {
    const fake = fakeTransport();
    fake.on('/syncs/progress', 200, {});
    const r = await kosyncConnector.push(
      { server: 'srv.test', username: 'u', password: 'p' },
      { externalId: DOC, confidence: 1 },
      { kind: 'progress', document: DOC, percentage: 0.4, progress: '/body/p[1]', position: { pctQ: 400000 }, timestamp: 1 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    const body = JSON.parse(fake.calls[0].body!);
    expect(body).toMatchObject({ document: DOC, progress: '/body/p[1]', percentage: 0.4, position: { pctQ: 400000 } });
  });
});

describe('kosync mirror fan-in (end to end)', () => {
  it('a device progress request picks up a newer place from the mirror, but not our own push', async () => {
    const fake = fakeTransport();
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/connectors/kosync', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { server: 'mirror.test', username: 'u', password: 'p' } }),
    });
    const remote = { document: DOC, progress: '/body/p[9]', percentage: 0.7, device: 'KOReader', device_id: 'kobo', timestamp: 1790000000 };
    fake.on(`/syncs/progress/${DOC}`, 200, remote);
    const get = async () => (await app.request(`/syncs/progress/${DOC}`, { headers })).json();
    expect(await get()).toMatchObject({ progress: '/body/p[9]', percentage: 0.7, device_id: 'kosync', timestamp: 1790000000 });
    // Nothing goes back to the server it came from.
    expect(claimReady(db, 10)).toHaveLength(0);
    // Our own mirrored push, however new, is not a remote change.
    fake.on(`/syncs/progress/${DOC}`, 200, { ...remote, progress: '/body/p[20]', percentage: 0.9, device_id: 'crosspoint-sync-mirror', timestamp: 1790000500 });
    expect(await get()).toMatchObject({ progress: '/body/p[9]', percentage: 0.7 });
    // An older remote place never replaces ours, and an unknown book is an empty object.
    fake.on(`/syncs/progress/${DOC}`, 200, { ...remote, percentage: 0.1, timestamp: 1780000000 });
    expect(await get()).toMatchObject({ percentage: 0.7 });
    fake.on(`/syncs/progress/${DOC}`, 200, {});
    expect(await get()).toMatchObject({ percentage: 0.7 });
    // A mirror asking us does not make us ask our mirrors.
    const before = fake.calls.length;
    await app.request(`/syncs/progress/${DOC}`, { headers: { ...headers, 'x-crosspoint-mirror': '1' } });
    expect(fake.calls).toHaveLength(before);
  });
});

describe('kosync mirror fan-out (end to end)', () => {
  it('explains an unreachable server instead of "fetch failed"', async () => {
    const { app } = makeTestApp({}, { connectorTransport: async () => { throw new TypeError('fetch failed'); } });
    const { headers } = await registerUser(app);
    const link = await app.request('/api/v1/connectors/kosync', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { server: 'http://nas.local:8143', username: 'u', password: 'p' } }),
    });
    expect(link.status).toBe(400);
    expect(((await link.json()) as { message: string }).message).toMatch(/home network/);
  });

  it('a device progress push enqueues + delivers to the mirror', async () => {
    const fake = fakeTransport();
    fake.on('/users/auth', 200, {}); // validate on link
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    // Link an external kosync mirror.
    const link = await app.request('/api/v1/connectors/kosync', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { server: 'mirror.test', username: 'u', password: 'p' } }),
    });
    expect(link.status).toBe(200);
    // Device pushes progress.
    await app.request('/syncs/progress', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        document: DOC, progress: '/body/p[2]', percentage: 0.5, device_id: 'd1',
        metadata: { title: 'Piranesi', authors: 'Susanna Clarke', filename: 'piranesi.epub' },
      }),
    });
    expect(claimReady(db, 10).length).toBeGreaterThan(0);
    fake.on('/syncs/progress', 200, {});
    await drainQueue(db, fake.transport, 10);
    // A mirror PUT to the target server happened, carrying the book's metadata (#50).
    const put = fake.calls.find((c) => c.url.includes('mirror.test') && c.url.includes('/syncs/progress') && c.method === 'PUT');
    expect(JSON.parse(put!.body!).metadata).toEqual({ title: 'Piranesi', authors: 'Susanna Clarke', filename: 'piranesi.epub' });
    const target = makeTestApp();
    const targetUser = await registerUser(target.app);
    const received = await target.app.request('/syncs/progress', { method: 'PUT', headers: targetUser.headers, body: put!.body! });
    expect(received.status).toBe(200);
    const library = await (await target.app.request('/api/v1/progress', { headers: targetUser.headers })).json() as { items: Record<string, unknown>[] };
    expect(library.items).toEqual([expect.objectContaining({ title: 'Piranesi', author: 'Susanna Clarke', filename: 'piranesi.epub' })]);
    expect(claimReady(db, 10)).toHaveLength(0);
  });

  it('offers a second server once the first is linked, and pushes to both', async () => {
    const fake = fakeTransport();
    fake.on('/users/auth', 200, {});
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const ids = async () => ((await (await app.request('/api/v1/connectors', { headers })).json()) as { connectors: { id: string }[] })
      .connectors.map((c) => c.id).filter((id) => id.startsWith('kosync'));
    expect(await ids()).toEqual(['kosync']);
    const link = (id: string, server: string) => app.request(`/api/v1/connectors/${id}`, {
      method: 'PUT', headers, body: JSON.stringify({ credential: { server, username: 'u', password: 'p' } }),
    });
    expect((await link('kosync', 'komga.test')).status).toBe(200);
    expect(await ids()).toEqual(['kosync', 'kosync-2']);
    expect((await link('kosync-2', 'books.test')).status).toBe(200);
    expect(await ids()).toEqual(['kosync', 'kosync-2', 'kosync-3']);
    const names = ((await (await app.request('/api/v1/connectors', { headers })).json()) as { connectors: { id: string; name: string }[] })
      .connectors.filter((c) => c.id.startsWith('kosync')).map((c) => c.name);
    expect(names).toEqual(['Another KOSync server', 'KOSync server 2', 'KOSync server 3']);
    await app.request('/syncs/progress', {
      method: 'PUT', headers, body: JSON.stringify({ document: DOC, progress: '/body/p[2]', percentage: 0.5, device_id: 'd1' }),
    });
    fake.on('/syncs/progress', 200, {});
    await drainQueue(db, fake.transport, 10);
    const puts = fake.calls.filter((c) => c.url.includes('/syncs/progress') && c.method === 'PUT').map((c) => new URL(c.url).host);
    expect(puts.sort()).toEqual(['books.test', 'komga.test']);
    // The same server is not linked twice.
    const dup = await link('kosync-3', 'https://komga.test/');
    expect(dup.status).toBe(400);
    // Unlinking the first leaves one free slot, not two.
    await app.request('/api/v1/connectors/kosync', { method: 'DELETE', headers });
    expect(await ids()).toEqual(['kosync', 'kosync-2']);
  });
});

describe('audiobookshelf connector', () => {
  const CRED = { server: 'abs.test', token: 'k' };

  it('normalizes server URLs', () => {
    expect(absBaseUrl('abs.test')).toBe('https://abs.test');
    expect(absBaseUrl('http://abs.test/')).toBe('http://abs.test');
  });

  it('validates via /api/me', async () => {
    const fake = fakeTransport();
    fake.on('/api/me', 200, { username: 'julia' });
    const v = await audiobookshelfConnector.validate(CRED, fake.transport);
    expect(v.ok).toBe(true);
    expect(v.accountLabel).toContain('julia');
  });

  it('matches a book by title/author across book libraries', async () => {
    const fake = fakeTransport();
    fake.on('/api/libraries', 200, { libraries: [{ id: 'lib1', mediaType: 'book' }, { id: 'pods', mediaType: 'podcast' }] });
    fake.on('/search', 200, {
      book: [{ libraryItem: { id: 'li_1', media: { duration: 36000, metadata: { title: 'Foundryside', authorName: 'Robert Jackson Bennett' } } } }],
    });
    const m = await audiobookshelfConnector.match(CRED, { document: 'd', title: 'Foundryside', author: 'Robert Jackson Bennett', filename: null }, fake.transport);
    expect(m?.externalId).toBe('li_1');
    expect(m?.externalEdition).toBe('36000'); // duration cached
    // Only the book library was searched, not the podcast one.
    expect(fake.calls.filter((c) => c.url.includes('/search'))).toHaveLength(1);
  });

  it('push maps percentage to currentTime = pct * duration', async () => {
    const fake = fakeTransport();
    fake.on('/api/me/progress/li_1', 200, {});
    const r = await audiobookshelfConnector.push(
      CRED,
      { externalId: 'li_1', externalEdition: '36000', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.5, timestamp: 1 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    const call = fake.calls.find((c) => c.url.includes('/api/me/progress/li_1'));
    expect(call?.method).toBe('PATCH');
    const body = JSON.parse(call!.body!);
    // In-progress: send progress + currentTime, and OMIT isFinished (ABS ignores
    // `progress` when isFinished:false is present).
    expect(body).toMatchObject({ progress: 0.5, currentTime: 18000, duration: 36000 });
    expect(body.isFinished).toBeUndefined();
  });

  it('fetches item duration when not cached on the match', async () => {
    const fake = fakeTransport();
    fake.on('/api/items/li_1', 200, { media: { duration: 1000 } });
    fake.on('/api/me/progress/li_1', 200, {});
    const r = await audiobookshelfConnector.push(
      CRED,
      { externalId: 'li_1', externalEdition: null, confidence: 1 },
      { kind: 'finished', document: 'd', percentage: 1, timestamp: 1 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    const body = JSON.parse(fake.calls.find((c) => c.url.includes('/api/me/progress/li_1'))!.body!);
    expect(body).toMatchObject({ currentTime: 1000, duration: 1000, isFinished: true });
  });

  it('still updates progress when no duration can be resolved', async () => {
    const fake = fakeTransport();
    // Item lookup returns no duration and no audio files.
    fake.on('/api/items/li_1', 200, { media: {} });
    fake.on('/api/me/progress/li_1', 200, {});
    const r = await audiobookshelfConnector.push(
      CRED,
      { externalId: 'li_1', externalEdition: null, confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.42, timestamp: 1 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    const call = fake.calls.find((c) => c.url.includes('/api/me/progress/li_1'));
    expect(call?.method).toBe('PATCH');
    const body = JSON.parse(call!.body!);
    // Sends the progress fraction directly; omits currentTime/duration and
    // isFinished (ABS drops `progress` if isFinished:false is present).
    expect(body).toMatchObject({ progress: 0.42 });
    expect(body.duration).toBeUndefined();
    expect(body.currentTime).toBeUndefined();
    expect(body.isFinished).toBeUndefined();
  });

  it('resolveEdition fetches and stringifies the item duration', async () => {
    const fake = fakeTransport();
    fake.on('/api/items/li_1', 200, { media: { duration: 7200 } });
    const ed = await audiobookshelfConnector.resolveEdition!(CRED, 'li_1', fake.transport);
    expect(ed).toBe('7200');
  });

  it('sums audio file durations when media.duration is absent', async () => {
    const fake = fakeTransport();
    fake.on('/api/items/li_1', 200, { media: { audioFiles: [{ duration: 600 }, { duration: 400 }] } });
    fake.on('/api/me/progress/li_1', 200, {});
    const r = await audiobookshelfConnector.push(
      CRED,
      { externalId: 'li_1', externalEdition: null, confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.5, timestamp: 1 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    const body = JSON.parse(fake.calls.find((c) => c.url.includes('/api/me/progress/li_1'))!.body!);
    expect(body).toMatchObject({ currentTime: 500, duration: 1000, progress: 0.5 });
  });
});

describe('audiobookshelf fan-in (audiobook -> ebook)', () => {
  const CRED = { server: 'abs.test', token: 'k' };

  it('pullProgress returns the book position only when newer than ours', async () => {
    const fake = fakeTransport();
    fake.on('/api/me/progress/li_1', 200, { libraryItemId: 'li_1', progress: 0.6, isFinished: false, lastUpdate: 2000 });
    const m = { externalId: 'li_1', externalEdition: null, confidence: 1 };
    expect(await audiobookshelfConnector.pullProgress!(CRED, m, fake.transport, 1000))
      .toEqual({ externalId: 'li_1', percentage: 0.6, finished: false, updatedAtMs: 2000 });
    expect(await audiobookshelfConnector.pullProgress!(CRED, m, fake.transport, 2000)).toBeNull();
  });

  it('opening a book you listened to since matches on demand and returns the audiobook position', async () => {
    const fake = fakeTransport();
    fake.on('/api/me', 200, { username: 'julia' });
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/syncs/progress', {
      method: 'PUT', headers, body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.1, device_id: 'reader' }),
    });
    await app.request('/api/v1/documents', {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ document: DOC, title: 'Foundryside', author: 'Robert Jackson Bennett' }] }),
    });
    await app.request('/api/v1/connectors/audiobookshelf', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { server: 'abs.test', token: 'k' } }),
    });
    // Listened in ABS after the device last synced; no match exists yet.
    fake.on('/api/me/items-in-progress', 200, { libraryItems: [{ id: 'li_1', media: { duration: 1000, metadata: { title: 'Foundryside', authorName: 'Robert Jackson Bennett' } } }] });
    fake.on('/api/me/progress/li_1', 200, { libraryItemId: 'li_1', duration: 1000, currentTime: 550, progress: 0.55, isFinished: false, lastUpdate: Date.now() + 5000 });
    const got = await (await app.request(`/syncs/progress/${DOC}`, { headers })).json();
    expect(got.percentage).toBe(0.55);
    expect(fake.calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('poller writes the audiobook position to canonical progress and fans out to others (not ABS)', async () => {
    const fake = fakeTransport();
    fake.on('/api/me', 200, { username: 'julia' });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const userId = 1;
    // Link ABS and a second write connector (kosync mirror) to receive fan-out.
    await app.request('/api/v1/connectors/audiobookshelf', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { server: 'abs.test', token: 'k' } }),
    });
    fake.on('/users/auth', 200, {});
    await app.request('/api/v1/connectors/kosync', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { server: 'mirror.test', username: 'u', password: 'p' } }),
    });
    // Pre-seed the ABS match: our DOC <-> ABS library item li_1.
    saveMatch(db, userId, 'audiobookshelf', DOC, { externalId: 'li_1', confidence: 1 }, 'manual');
    // Device is at 20%; ABS (audiobook) advanced to 60%.
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.2, device_id: 'reader' }),
    });
    fake.on('/api/me/progress/li_1', 200, { libraryItemId: 'li_1', progress: 0.6, isFinished: false, lastUpdate: Date.now() + 5000 });
    // Clear whatever the device's own 0.2% sync queued, so we only observe fan-in.
    db.prepare('DELETE FROM connector_queue').run();

    const applied = await pollConnector(db, userId, 'audiobookshelf', fake.transport);
    expect(applied).toBe(1);

    // Canonical progress now reflects the audiobook position (newest wins).
    const got = await (await app.request(`/syncs/progress/${DOC}`, { headers })).json();
    expect(got.percentage).toBe(0.6);
    expect(got.device_id).toBe('audiobookshelf');

    // Fan-out queued to the OTHER connector (kosync mirror), not back to ABS.
    const queued = db.prepare('SELECT connector_id FROM connector_queue WHERE user_id = ?').all(userId) as { connector_id: string }[];
    const targets = queued.map((q) => q.connector_id);
    expect(targets).toContain('kosync');
    expect(targets).not.toContain('audiobookshelf');
  });

  it('maps a percentage-only fan-in to a nearby real device position, and never a far one', async () => {
    const fake = fakeTransport();
    fake.on('/api/me', 200, { username: 'julia' });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const userId = 1;
    await app.request('/api/v1/connectors/audiobookshelf', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { server: 'abs.test', token: 'k' } }),
    });
    saveMatch(db, userId, 'audiobookshelf', DOC, { externalId: 'li_1', confidence: 1 }, 'manual');
    // A real KOReader device pushed an xpointer at ~38%; ABS advances to 62%.
    const XPOINTER = '/body/DocFragment[11]/body/div[1]/p[3]';
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: XPOINTER, percentage: 0.38, device_id: 'kindle' }),
    });
    fake.on('/api/me/progress/li_1', 200, { libraryItemId: 'li_1', progress: 0.62, isFinished: false, lastUpdate: Date.now() + 8000 });
    db.prepare('DELETE FROM connector_queue').run();

    const applied = await pollConnector(db, userId, 'audiobookshelf', fake.transport);
    expect(applied).toBe(1);

    // 38% is too far from 62% to stand in: the percentage goes out alone, so the
    // reader opens 62% instead of reading its own old spot as "already synced".
    let got = await (await app.request(`/syncs/progress/${DOC}`, { headers })).json();
    expect(got.percentage).toBe(0.62);
    expect(got.progress).toBe('audiobookshelf:620000');

    // A real position right next to the audiobook's is borrowed, so stock KOReader can seek to it.
    const NEAR = '/body/DocFragment[20]/body/p[7]';
    await app.request('/syncs/progress', {
      method: 'PUT', headers, body: JSON.stringify({ document: DOC, progress: NEAR, percentage: 0.652, device_id: 'kindle' }),
    });
    // Times are whole seconds: keep the audiobook's row the newest even if the clock ticked over.
    db.prepare("UPDATE progress SET updated_at = updated_at - 60 WHERE device_id = 'kindle'").run();
    fake.on('/api/me/progress/li_1', 200, { libraryItemId: 'li_1', progress: 0.655, isFinished: false, lastUpdate: Date.now() + 9000 });
    expect(await pollConnector(db, userId, 'audiobookshelf', fake.transport)).toBe(1);
    got = await (await app.request(`/syncs/progress/${DOC}`, { headers })).json();
    expect(got.percentage).toBe(0.655);
    expect(got.progress).toBe(NEAR);
  });

  it('a migration repairs stored rows that borrowed a far position', async () => {
    const { db } = makeTestApp();
    db.prepare("INSERT INTO users (id, username, key_hash, created_at) VALUES (1, 'u', 'x', 0)").run();
    const FAR = '/body/DocFragment[42]/body/p[1]';
    const NEAR = '/body/DocFragment[10]/body/p[1]';
    const row = db.prepare('INSERT INTO progress (user_id, document, device_id, device, percentage, progress, updated_at) VALUES (1, ?, ?, ?, ?, ?, 0)');
    const sample = db.prepare('INSERT INTO progress_samples (user_id, document, pct_bucket, percentage, progress, updated_at) VALUES (1, ?, ?, ?, ?, 0)');
    // The reader was at 47.1%; Spotify's 56.9% borrowed that location. Another book borrowed a nearby one.
    sample.run('a'.repeat(32), 471, 0.471218, FAR);
    row.run('a'.repeat(32), 'crosspoint-reader', 'CrossPoint', 0.471218, FAR);
    row.run('a'.repeat(32), 'spotify', 'Spotify', 0.568571, FAR);
    sample.run('b'.repeat(32), 200, 0.2, NEAR);
    row.run('b'.repeat(32), 'audiobookshelf', 'Audiobookshelf', 0.203, NEAR);
    db.exec(readFileSync(new URL('../migrations/0022_unborrow_far_positions.sql', import.meta.url), 'utf8'));
    const get = (doc: string, dev: string) => (db.prepare('SELECT progress FROM progress WHERE document = ? AND device_id = ?').get(doc, dev) as { progress: string }).progress;
    expect(get('a'.repeat(32), 'spotify')).toBe('spotify:568571');
    expect(get('a'.repeat(32), 'crosspoint-reader')).toBe(FAR);
    expect(get('b'.repeat(32), 'audiobookshelf')).toBe(NEAR);
  });

  it('epsilon-suppresses an echo of our own pushed value', async () => {
    const fake = fakeTransport();
    fake.on('/api/me', 200, { username: 'julia' });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const userId = 1;
    await app.request('/api/v1/connectors/audiobookshelf', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { server: 'abs.test', token: 'k' } }),
    });
    saveMatch(db, userId, 'audiobookshelf', DOC, { externalId: 'li_1', confidence: 1 }, 'manual');
    // Our stored progress is 0.40; ABS reports 0.401 (an echo of what we pushed).
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.4, device_id: 'reader' }),
    });
    fake.on('/api/me/progress/li_1', 200, { libraryItemId: 'li_1', progress: 0.401, isFinished: false, lastUpdate: Date.now() + 9000 });
    const applied = await pollConnector(db, userId, 'audiobookshelf', fake.transport);
    expect(applied).toBe(0); // within epsilon -> ignored
  });

  it('applies a small listening move exactly, without borrowing a page the reader already passed', async () => {
    const fake = fakeTransport();
    fake.on('/api/me', 200, { username: 'julia' });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const userId = 1;
    await app.request('/api/v1/connectors/audiobookshelf', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { server: 'abs.test', token: 'k' } }),
    });
    saveMatch(db, userId, 'audiobookshelf', DOC, { externalId: 'li_1', confidence: 1 }, 'manual');
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: '/body/DocFragment[9]/body/p[3]/text().0', percentage: 0.4, device_id: 'crosspoint-reader-1' }),
    });
    // Our own push coming back exactly is an echo.
    fake.on('/api/me/progress/li_1', 200, { libraryItemId: 'li_1', duration: 1000, currentTime: 400, progress: 0.4, isFinished: false, lastUpdate: Date.now() + 5000 });
    expect(await pollConnector(db, userId, 'audiobookshelf', fake.transport)).toBe(0);
    // A couple of minutes of listening is a real move, even though it is under half a percent.
    fake.on('/api/me/progress/li_1', 200, { libraryItemId: 'li_1', duration: 1000, currentTime: 402, progress: 0.402, isFinished: false, lastUpdate: Date.now() + 9000 });
    expect(await pollConnector(db, userId, 'audiobookshelf', fake.transport)).toBe(1);
    const got = await (await app.request(`/syncs/progress/${DOC}`, { headers })).json();
    expect(got.percentage).toBe(0.402);
    expect(got.progress).toBe('audiobookshelf:402000');
  });
});

describe('candidates-first matching + metadata backfill', () => {
  async function linkHardcover(app: ReturnType<typeof makeTestApp>['app'], headers: Record<string, string>, fake: ReturnType<typeof fakeTransport>) {
    fake.on('username', 200, { data: { me: [{ username: 'julia' }] } });
    const r = await app.request('/api/v1/connectors/hardcover', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { token: 'hc' } }),
    });
    expect(r.status).toBe(200);
  }

  it('matches from the "currently reading" list before catalog search', async () => {
    const fake = fakeTransport();
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await linkHardcover(app, headers, fake);
    await app.request('/api/v1/documents', {
      method: 'PUT', headers,
      body: JSON.stringify({ items: [{ document: DOC, title: 'Foundryside', author: 'Robert Jackson Bennett' }] }),
    });
    // Currently-reading has the right book (id 99); search would return a wrong one.
    fake.on('CurrentlyReading', 200, { data: { me: [{ user_books: [{ book: { id: 99, title: 'Foundryside', contributions: [{ author: { name: 'Robert Jackson Bennett' } }] } }] }] } });
    fake.on('Search', 200, { data: { search: { results: [{ document: { id: 1, title: 'Something Else' } }] } } });

    const res = await app.request(`/api/v1/connectors/hardcover/rematch/${DOC}`, { method: 'POST', headers });
    expect(res.status).toBe(200);
    expect((await res.json()).match.externalId).toBe('99');
    // It resolved from currently-reading, so no Search call was made.
    expect(fake.calls.some((c) => c.body?.includes('query Search'))).toBe(false);
  });

  it('a manual match backfills the book title for a metadata-less document', async () => {
    const fake = fakeTransport();
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await linkHardcover(app, headers, fake);
    // Sync progress with NO metadata -> documents has no title.
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.3, device_id: 'd1' }),
    });
    let docs = await (await app.request('/api/v1/documents', { headers })).json();
    expect(docs.items.find((d: { document: string }) => d.document === DOC)?.title ?? null).toBeNull();

    // Manually match to a Hardcover record with a title -> backfills metadata.
    const set = await app.request(`/api/v1/connectors/hardcover/matches/${DOC}`, {
      method: 'PUT', headers,
      body: JSON.stringify({ external_id: '42', title: 'Foundryside', author: 'Robert Jackson Bennett' }),
    });
    expect(set.status).toBe(200);
    docs = await (await app.request('/api/v1/documents', { headers })).json();
    const row = docs.items.find((d: { document: string }) => d.document === DOC);
    expect(row.title).toBe('Foundryside');
    expect(row.author).toBe('Robert Jackson Bennett');
  });

  it('review endpoint lists synced books with match state', async () => {
    const fake = fakeTransport();
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await linkHardcover(app, headers, fake);
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.3, device_id: 'd1', metadata: { title: 'Foundryside', authors: 'RJB' } }),
    });
    const review = await (await app.request('/api/v1/connectors/hardcover/review', { headers })).json();
    expect(review.books).toHaveLength(1);
    expect(review.books[0]).toMatchObject({ document: DOC, title: 'Foundryside', matched: false });
  });

  it("lists one book's match at each linked service, and a manual pick shows up", async () => {
    const fake = fakeTransport();
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await linkHardcover(app, headers, fake);
    let r = await (await app.request(`/api/v1/documents/${DOC}/matches`, { headers })).json();
    expect(r.services).toEqual([expect.objectContaining({ id: 'hardcover', matched: false })]);
    await app.request(`/api/v1/connectors/hardcover/matches/${DOC}`, {
      method: 'PUT', headers, body: JSON.stringify({ external_id: '42', external_edition: '7', title: 'Foundryside' }),
    });
    r = await (await app.request(`/api/v1/documents/${DOC}/matches`, { headers })).json();
    expect(r.services[0]).toMatchObject({ id: 'hardcover', matched: true, external_id: '42', source: 'manual' });
  });
});

describe('backfill / "Sync now"', () => {
  it('enqueues existing progress for a newly linked connector', async () => {
    const fake = fakeTransport();
    fake.on('/users/auth', 200, {});
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    for (const [doc, pct] of [
      ['a'.repeat(32), 0.4],
      ['b'.repeat(32), 0.99],
    ] as const) {
      await app.request('/syncs/progress', {
        method: 'PUT',
        headers,
        body: JSON.stringify({ document: doc, progress: 'p', percentage: pct, device_id: 'd1' }),
      });
    }
    await app.request('/api/v1/connectors/kosync', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { server: 'mirror.test', username: 'u', password: 'p' } }),
    });
    expect(claimReady(db, 10)).toHaveLength(0);
    const res = await app.request('/api/v1/connectors/kosync/sync', { method: 'POST', headers });
    expect(res.status).toBe(200);
    expect((await res.json()).queued).toBe(2);
    expect(claimReady(db, 10)).toHaveLength(2);
    fake.on('/syncs/progress', 200, {});
    await drainQueue(db, fake.transport, 10);
    expect(fake.calls.filter((c) => c.url.includes('mirror.test') && c.method === 'PUT')).toHaveLength(2);
  });

  it('sync on an unlinked connector is a 400', async () => {
    const fake = fakeTransport();
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const res = await app.request('/api/v1/connectors/kosync/sync', { method: 'POST', headers });
    expect(res.status).toBe(400);
  });
});

describe('hardcover progress push', () => {
  it('adds the book and starts a dated read when it is not on a shelf', async () => {
    const fake = fakeTransport();
    fake.on('Ctx', 200, {
      data: {
        me: [{ user_books: [] }],
        books_by_pk: { default_ebook_edition: { id: 5, pages: 400 }, default_physical_edition: null },
        editions: [],
      },
    });
    fake.on('SetStatus', 200, { data: { insert_user_book: { user_book: { id: 10 } } } });
    fake.on('InsRead', 200, {
      data: { insert_user_book_read: { error: null, user_book_read: { id: 99 } } },
    });

    const r = await hardcoverConnector.push(
      { token: 't' },
      { externalId: '42', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.5, timestamp: 1_754_000_000 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    const status = fake.calls.find((c) => c.body?.includes('SetStatus'));
    expect(status!.body).toContain('"statusId":2'); // Currently Reading
    const readCall = fake.calls.find((c) => c.body?.includes('InsRead'));
    expect(readCall!.body).toContain('"pages":200');
    expect(readCall!.body).toContain('"editionId":5');
    expect(readCall!.body).toContain('"startedAt":"2025-07-31"'); // dated read
  });

  it('does NOT re-mark status when the book is already Currently Reading', async () => {
    const fake = fakeTransport();
    fake.on('Ctx', 200, {
      data: {
        me: [{
          user_books: [{
            id: 10, status_id: 2, edition: { id: 5, pages: 300 },
            user_book_reads: [{ id: 77, started_at: '2026-08-08', finished_at: null, edition: { id: 5, pages: 300 } }],
          }],
        }],
        books_by_pk: {}, editions: [],
      },
    });
    fake.on('UpdRead', 200, { data: { update_user_book_read: { error: null, user_book_read: { id: 77 } } } });

    const r = await hardcoverConnector.push(
      { token: 't' },
      { externalId: '42', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.5, timestamp: 1_754_000_000 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    // The whole point: no status mutation of any kind when already reading.
    expect(fake.calls.some((c) => c.body?.includes('SetStatus'))).toBe(false);
    expect(fake.calls.some((c) => c.body?.includes('UpdStatus'))).toBe(false);
    // The existing read is updated in place, and its start date is passed back
    // unchanged (Hardcover's read mutation replaces the record, so omitting
    // started_at would wipe it).
    const upd = fake.calls.find((c) => c.body?.includes('UpdRead'));
    expect(upd!.body).toContain('"id":77');
    expect(upd!.body).toContain('"pages":150');
    expect(upd!.body).toContain('"startedAt":"2026-08-08"'); // preserved, not wiped
  });

  it('backfills a start date when the open read has none', async () => {
    const fake = fakeTransport();
    fake.on('Ctx', 200, {
      data: {
        me: [{
          user_books: [{
            id: 10, status_id: 2, edition: { id: 5, pages: 300 },
            user_book_reads: [{ id: 77, started_at: null, finished_at: null, edition: { id: 5, pages: 300 } }],
          }],
        }],
        books_by_pk: {}, editions: [],
      },
    });
    fake.on('UpdRead', 200, { data: { update_user_book_read: { error: null, user_book_read: { id: 77 } } } });

    const r = await hardcoverConnector.push(
      { token: 't' },
      { externalId: '42', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.5, timestamp: 1_754_000_000 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    const upd = fake.calls.find((c) => c.body?.includes('UpdRead'));
    expect(upd!.body).toContain('"id":77');
    expect(upd!.body).toContain('"startedAt":"2025-07-31"'); // backfilled
  });

  it('finishing a reading book advances status to Read and updates the read', async () => {
    const fake = fakeTransport();
    fake.on('Ctx', 200, {
      data: {
        me: [{
          user_books: [{
            id: 10, status_id: 2, edition: { id: 5, pages: 300 },
            user_book_reads: [{ id: 77, started_at: '2026-08-08', finished_at: null, edition: { id: 5, pages: 300 } }],
          }],
        }],
        books_by_pk: {}, editions: [],
      },
    });
    fake.on('UpdStatus', 200, { data: { update_user_book: { user_book: { id: 10 } } } });
    fake.on('OpenRead', 200, {
      data: { me: [{ user_books: [{ user_book_reads: [{ id: 77, started_at: '2026-08-08', finished_at: null, edition: { id: 5, pages: 300 } }] }] }] },
    });
    fake.on('UpdRead', 200, { data: { update_user_book_read: { error: null, user_book_read: { id: 77 } } } });

    const r = await hardcoverConnector.push(
      { token: 't' },
      { externalId: '42', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 1, timestamp: 1_754_000_000 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    const st = fake.calls.find((c) => c.body?.includes('UpdStatus'));
    expect(st!.body).toContain('"statusId":3'); // Read
    const upd = fake.calls.find((c) => c.body?.includes('UpdRead'));
    expect(upd!.body).toContain('"pages":300');
    expect(upd!.body).toContain('"finishedAt":"2025-07-31"'); // read closed
  });

  it('does not add another read when an already-Read book syncs again', async () => {
    const fake = fakeTransport();
    fake.on('Ctx', 200, {
      data: {
        me: [{ user_books: [{ id: 10, status_id: 3, edition: { id: 5, pages: 300 }, user_book_reads: [] }] }],
        books_by_pk: {}, editions: [],
      },
    });
    const r = await hardcoverConnector.push(
      { token: 't' },
      { externalId: '42', confidence: 1 },
      { kind: 'finished', document: 'd', percentage: 1, timestamp: 1_754_000_000 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    expect(fake.calls.some((c) => /InsRead|UpdRead|UpdStatus/.test(c.body ?? ''))).toBe(false);
  });

  it('updates Hardcover\'s auto-created read after a status change instead of inserting a duplicate', async () => {
    const fake = fakeTransport();
    // Book is "want to read" (status 1) with no open read yet.
    fake.on('Ctx', 200, {
      data: {
        me: [{ user_books: [{ id: 10, status_id: 1, edition: { id: 5, pages: 300 }, user_book_reads: [] }] }],
        books_by_pk: {}, editions: [],
      },
    });
    fake.on('UpdStatus', 200, { data: { update_user_book: { user_book: { id: 10 } } } });
    // After we set it to reading, Hardcover auto-created read 555.
    fake.on('OpenRead', 200, {
      data: { me: [{ user_books: [{ user_book_reads: [{ id: 555, started_at: null, finished_at: null, edition: { id: 5, pages: 300 } }] }] }] },
    });
    fake.on('UpdRead', 200, { data: { update_user_book_read: { error: null, user_book_read: { id: 555 } } } });

    const r = await hardcoverConnector.push(
      { token: 't' },
      { externalId: '42', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.5, timestamp: 1_754_000_000 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    // We advance status and then UPDATE the auto-created read - never insert one.
    expect(fake.calls.some((c) => c.body?.includes('UpdStatus'))).toBe(true);
    expect(fake.calls.some((c) => c.body?.includes('InsRead'))).toBe(false);
    const upd = fake.calls.find((c) => c.body?.includes('UpdRead'));
    expect(upd!.body).toContain('"id":555');
    expect(upd!.body).toContain('"pages":150');
  });

  it('updates the NEWEST open read and deletes older duplicates', async () => {
    const fake = fakeTransport();
    fake.on('Ctx', 200, {
      data: {
        me: [{
          user_books: [{
            id: 10, status_id: 2, edition: { id: 5, pages: 468 },
            user_book_reads: [
              { id: 7001559, started_at: '2026-10-02', finished_at: null, edition: { id: 5, pages: 468 } },
              { id: 7001557, started_at: '2026-10-02', finished_at: null, edition: { id: 5, pages: 468 } },
            ],
          }],
        }],
        books_by_pk: {}, editions: [],
      },
    });
    fake.on('UpdRead', 200, { data: { update_user_book_read: { error: null, user_book_read: { id: 7001559 } } } });
    fake.on('DelRead', 200, { data: { delete_user_book_read: { id: 7001557 } } });

    const r = await hardcoverConnector.push(
      { token: 't' },
      { externalId: '42', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.227, timestamp: 1_754_000_000 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    const upd = fake.calls.find((c) => c.body?.includes('UpdRead'));
    expect(upd!.body).toContain('"id":7001559'); // the one the UI shows
    const del = fake.calls.find((c) => c.body?.includes('DelRead'));
    expect(del!.body).toContain('"id":7001557'); // the orphaned duplicate
  });

  it('retries when Hardcover returns 200 with an empty body (silent throttle)', async () => {
    const fake = fakeTransport();
    fake.on('Ctx', 200, {
      data: {
        me: [{
          user_books: [{
            id: 10, status_id: 2, edition: { id: 5, pages: 300 },
            user_book_reads: [{ id: 77, started_at: '2026-08-08', finished_at: null, edition: { id: 5, pages: 300 } }],
          }],
        }],
        books_by_pk: {}, editions: [],
      },
    });
    fake.on('UpdRead', 200, {}); // 200, no errors, no data - the write did not happen
    const r = await hardcoverConnector.push(
      { token: 't' },
      { externalId: '42', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.5, timestamp: 1_754_000_000 },
      fake.transport
    );
    expect(r.ok).toBe(false);
    expect(!r.ok && r.retryable).toBe(true);
  });

  it('still succeeds (status only) when no edition has a page count', async () => {
    const fake = fakeTransport();
    fake.on('Ctx', 200, { data: { me: [{ user_books: [] }], books_by_pk: {}, editions: [] } });
    fake.on('SetStatus', 200, { data: { insert_user_book: { user_book: { id: 10 } } } });
    const r = await hardcoverConnector.push(
      { token: 't' },
      { externalId: '42', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.5, timestamp: 1 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    expect(r.ok && r.note).toMatch(/page count/);
    expect(
      fake.calls.some((c) => c.body?.includes('InsRead') || c.body?.includes('UpdRead'))
    ).toBe(false);
  });

  it('falls back to any book edition with a page count (not just the default)', async () => {
    const fake = fakeTransport();
    // No user edition, no default editions - but the book has a paged edition.
    fake.on('Ctx', 200, {
      data: {
        me: [{ user_books: [{ id: 10, status_id: 2, edition: null, user_book_reads: [{ id: 77, started_at: '2026-08-01', finished_at: null, edition: null }] }] }],
        books_by_pk: { default_ebook_edition: null, default_physical_edition: null },
        editions: [{ id: 900, pages: 500 }],
      },
    });
    fake.on('UpdRead', 200, { data: { update_user_book_read: { error: null, user_book_read: { id: 77 } } } });

    const r = await hardcoverConnector.push(
      { token: 't' },
      { externalId: '42', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.5, timestamp: 1_754_000_000 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    const upd = fake.calls.find((c) => c.body?.includes('UpdRead'));
    expect(upd!.body).toContain('"editionId":900');
    expect(upd!.body).toContain('"pages":250'); // 50% of 500
  });
});

describe('bookfusion connector', () => {
  it('extractBooks handles the search payload', () => {
    const hits = extractBooks({ books: [{ id: 7, title: 'Foundryside', authors: [{ name: 'Robert Jackson Bennett' }] }] });
    expect(hits).toEqual([{ externalId: '7', title: 'Foundryside', author: 'Robert Jackson Bennett' }]);
  });

  it('device-code begin + poll yields a credential', async () => {
    const fake = fakeTransport();
    fake.on('/api/user/auth/device', 200, { device_code: 'DC', user_code: 'WXYZ', verification_uri: 'https://bookfusion.com/link', interval: 1, expires_in: 900 });
    const start = await bookfusionConnector.beginLink!(fake.transport);
    expect(start).toMatchObject({ deviceCode: 'DC', userCode: 'WXYZ' });

    fake.on('/api/user/auth/token', 200, { error: 'authorization_pending' });
    expect((await bookfusionConnector.pollLink!('DC', fake.transport)).status).toBe('pending');
    fake.on('/api/user/auth/token', 200, { access_token: 'BF-TOKEN' });
    const done = await bookfusionConnector.pollLink!('DC', fake.transport);
    expect(done.status).toBe('ok');
    expect(done.credential).toEqual({ access_token: 'BF-TOKEN' });
  });

  it('link/begin + link/poll endpoints link the account', async () => {
    const fake = fakeTransport();
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    fake.on('/api/user/auth/device', 200, { device_code: 'DC', user_code: 'WXYZ', verification_uri: 'https://bookfusion.com/link' });
    const begin = await app.request('/api/v1/connectors/bookfusion/link/begin', { method: 'POST', headers });
    expect(begin.status).toBe(200);
    const { device_code } = await begin.json();

    fake.on('/api/user/auth/token', 200, { access_token: 'BF-TOKEN' });
    fake.on('/api/user/books/search', 200, {}); // validate
    const poll = await app.request('/api/v1/connectors/bookfusion/link/poll', {
      method: 'POST',
      headers,
      body: JSON.stringify({ device_code }),
    });
    expect(poll.status).toBe(200);
    expect((await poll.json()).linked).toBe(true);

    const list = await (await app.request('/api/v1/connectors', { headers })).json();
    expect(list.connectors.find((c: { id: string }) => c.id === 'bookfusion').linked).toBe(true);
  });

  it('rejects device-link begin over non-loopback HTTP', async () => {
    const fake = fakeTransport();
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    fake.on('/api/user/auth/device', 200, {
      device_code: 'DC', user_code: 'WXYZ', verification_uri: 'https://bookfusion.com/link',
    });

    const begin = await app.request(
      'http://sync.example.com/api/v1/connectors/bookfusion/link/begin',
      { method: 'POST', headers }
    );

    expect(begin.status).toBe(400);
    expect(await begin.json()).toMatchObject({ message: expect.stringContaining('HTTPS') });
    expect(fake.calls).toHaveLength(0);
  });

  it('rejects device-link poll over non-loopback HTTP without storing the credential', async () => {
    const fake = fakeTransport();
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    fake.on('/api/user/auth/token', 200, { access_token: 'BF-TOKEN' });
    fake.on('/api/user/books/search', 200, {});

    const poll = await app.request(
      'http://sync.example.com/api/v1/connectors/bookfusion/link/poll',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ device_code: 'DC' }),
      }
    );

    expect(poll.status).toBe(400);
    expect(await poll.json()).toMatchObject({ message: expect.stringContaining('HTTPS') });
    expect(fake.calls).toHaveLength(0);
    const list = await (await app.request('/api/v1/connectors', { headers })).json();
    expect(list.connectors.find((c: { id: string }) => c.id === 'bookfusion').linked).toBe(false);
  });

  it('push maps 0..1 to 0..100 reading_position', async () => {
    const fake = fakeTransport();
    fake.on('/reading_position', 200, {});
    const r = await bookfusionConnector.push(
      { access_token: 't' },
      { externalId: '7', confidence: 1 },
      { kind: 'progress', document: DOC, percentage: 0.25, timestamp: 1 },
      fake.transport
    );
    expect(r.ok).toBe(true);
    expect(JSON.parse(fake.calls[0].body!).percentage).toBe(25);
  });
});

describe('hardcover connector (unit)', () => {
  it('lets a small burst through at once, then paces requests on one key (#158)', async () => {
    vi.stubEnv('HARDCOVER_REFILL_MS', '1200');
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const { hardcoverConnector: hc } = await import('../src/connectors/hardcover.js');
      const sent: [string, number][] = [];
      const http: HttpTransport = async (_url, init) => {
        sent.push([init.headers?.authorization ?? '', Date.now()]);
        return { status: 200, json: async () => ({ data: { me: [{ username: 'x' }] } }), text: async () => '' };
      };
      const start = Date.now();
      const calls = [...Array.from({ length: 8 }, () => hc.validate({ token: 'a' }, http)), hc.validate({ token: 'b' }, http)];
      await vi.runAllTimersAsync();
      await Promise.all(calls);
      const at = (key: string) => sent.filter(([k]) => k === `Bearer ${key}`).map(([, t]) => t - start);
      // The longest push (six requests) goes out without waiting; a backlog is paced.
      expect(at('a')).toEqual([0, 0, 0, 0, 0, 0, 1200, 2400]);
      expect(at('b')).toEqual([0]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('after a 429 sends nothing on that key until Hardcover\'s reset time', async () => {
    vi.stubEnv('HARDCOVER_REFILL_MS', '1200');
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const { hardcoverConnector: hc } = await import('../src/connectors/hardcover.js');
      let sent = 0;
      let status = 429;
      const http: HttpTransport = async () => {
        sent++;
        return {
          status,
          headers: { get: (name: string) => (name === 'ratelimit-reset' ? '20' : null) },
          json: async () => (status === 200 ? { data: { me: [{ username: 'x' }] } } : {}),
          text: async () => '',
        };
      };
      expect(await hc.validate({ token: 'c' }, http)).toMatchObject({ ok: false });
      expect(sent).toBe(1);
      // Within the reset window the request is answered as rate limited without reaching Hardcover.
      expect(await hc.validate({ token: 'c' }, http)).toMatchObject({ ok: false, error: 'rate limited' });
      expect(sent).toBe(1);
      expect(await hc.busyUntil!({ token: 'c' }, { kind: 'progress', document: 'd', timestamp: 0 }, http))
        .toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) + 20);
      status = 200;
      vi.advanceTimersByTime(21_000);
      const ok = hc.validate({ token: 'c' }, http);
      await vi.runAllTimersAsync();
      expect(await ok).toMatchObject({ ok: true });
      expect(sent).toBe(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('admits a push only when the bucket already holds every request it can make', async () => {
    vi.stubEnv('HARDCOVER_REFILL_MS', '1200');
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const { hardcoverConnector: hc } = await import('../src/connectors/hardcover.js');
      const http: HttpTransport = async () =>
        ({ status: 200, json: async () => ({ data: { me: [{ username: 'x' }] } }), text: async () => '' });
      const quote = { kind: 'highlight', document: 'd', timestamp: 0 } as const;
      const progress = { kind: 'progress', document: 'd', timestamp: 0 } as const;
      const spend = async (token: string, n: number) => {
        for (let i = 0; i < n; i++) await hc.validate({ token }, http);
      };
      // A new book's first progress push can make six requests: it waits for a full bucket.
      expect(await hc.busyUntil!({ token: 'u' }, progress, http, false)).toBeNull();
      await spend('u', 1);
      expect(await hc.busyUntil!({ token: 'u' }, progress, http, false)).not.toBeNull();
      expect(await hc.busyUntil!({ token: 'u' }, progress, http, true)).toBeNull();
      // A matched quote goes while one slot is free, and is put off rather than sleeping once none is.
      await spend('u', 4);
      expect(await hc.busyUntil!({ token: 'u' }, quote, http, true)).toBeNull();
      expect(await hc.busyUntil!({ token: 'u' }, progress, http, true)).not.toBeNull();
      await spend('u', 1);
      expect(await hc.busyUntil!({ token: 'u' }, quote, http, true)).not.toBeNull();
      vi.advanceTimersByTime(1200);
      expect(await hc.busyUntil!({ token: 'u' }, quote, http, true)).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('skips duplicate-read cleanup the budget cannot cover instead of waiting for it', async () => {
    vi.stubEnv('HARDCOVER_REFILL_MS', '1200');
    try {
      const fake = fakeTransport();
      const reads = Array.from({ length: 7 }, (_, i) =>
        ({ id: 80 - i, started_at: '2026-08-08', finished_at: null, edition: { id: 5, pages: 300 } }));
      fake.on('Ctx', 200, {
        data: {
          me: [{ user_books: [{ id: 10, status_id: 2, edition: { id: 5, pages: 300 }, user_book_reads: reads }] }],
          books_by_pk: {}, editions: [],
        },
      });
      fake.on('UpdRead', 200, { data: { update_user_book_read: { error: null, user_book_read: { id: 80 } } } });
      fake.on('DelRead', 200, { data: { delete_user_book_read: { id: 1 } } });
      const started = Date.now();
      const r = await hardcoverConnector.push(
        { token: 'dup-token' },
        { externalId: '42', confidence: 1 },
        { kind: 'progress', document: 'd', percentage: 0.5, timestamp: 1_754_000_000 },
        fake.transport
      );
      expect(r.ok).toBe(true);
      expect(Date.now() - started).toBeLessThan(1000);
      // Ctx and UpdRead leave four of six slots: four duplicates go now, the other two next push.
      expect(fake.calls.filter((c) => c.body?.includes('DelRead'))).toHaveLength(4);
    } finally {
      vi.unstubAllEnvs();
      _resetHardcoverLimits();
    }
  });

  it('reads the reset time from ratelimit-reset or retry-after', async () => {
    const { resetSeconds } = await import('../src/connectors/hardcover.js');
    const h = (v: Record<string, string>) => ({ get: (n: string) => v[n] ?? null });
    const now = Date.UTC(2026, 11, 1, 12, 0, 0);
    expect(resetSeconds(h({ 'ratelimit-reset': '12' }), now)).toBe(12);
    expect(resetSeconds(h({ 'retry-after': '7' }), now)).toBe(7);
    expect(resetSeconds(h({ 'ratelimit-reset': String(now / 1000 + 40) }), now)).toBe(40);
    expect(resetSeconds(h({ 'retry-after': new Date(now + 15_000).toUTCString() }), now)).toBe(15);
    expect(resetSeconds(h({}), now)).toBe(30);
    expect(resetSeconds(undefined, now)).toBe(30);
    expect(resetSeconds(h({ 'retry-after': '99999' }), now)).toBe(300);
  });

  it('a rate-limited search fails the lookup instead of leaving the book unmatched', async () => {
    const fake = fakeTransport();
    fake.on('Search', 429, {});
    await expect(hardcoverConnector.match({ token: 't' }, { title: 'Dune', author: 'Frank Herbert' }, fake.transport))
      .rejects.toThrow('rate limited');
  });

  it('validate fails when the API accepts the request but returns no account', async () => {
    const fake = fakeTransport();
    fake.on('me', 200, { data: { me: [] } });
    const r = await hardcoverConnector.validate({ token: 'looks-plausible' }, fake.transport);
    expect(r.ok).toBe(false);
  });

  it('push surfaces GraphQL errors from the context query instead of silently succeeding', async () => {
    const fake = fakeTransport();
    fake.on('Ctx', 200, { errors: [{ message: 'invalid token format' }] });
    const r = await hardcoverConnector.push(
      { token: 't' },
      { externalId: '42', confidence: 1 },
      { kind: 'progress', document: DOC, percentage: 0.5, timestamp: 1 },
      fake.transport
    );
    expect(r.ok).toBe(false);
    expect(r.error).toBe('invalid token format');
  });

  // #148: Hardcover creates the quote but returns no journal row, and each retry posted a copy.
  const quote = (transport: HttpTransport) =>
    hardcoverConnector.push(
      { token: 't' },
      { externalId: '42', confidence: 1 },
      { kind: 'highlight', document: DOC, timestamp: 1, highlight: { text: 'a line' } },
      transport
    );

  it.each([
    ['a null journal row', { data: { insert_reading_journal: { reading_journal: null } } }],
    ['an empty body', {}],
  ])('does not resend a quote when Hardcover answers 200 with %s', async (_label, body) => {
    const fake = fakeTransport();
    fake.on('InsQuote', 200, body);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = await quote(fake.transport);
      expect(r.ok).toBe(true);
      expect(fake.calls.filter((c) => c.body?.includes('InsQuote'))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    [429, true],
    [408, true],
    [413, false],
  ])('fails a quote that got HTTP %i (retryable: %s)', async (status, retryable) => {
    const fake = fakeTransport();
    fake.on('InsQuote', status, {});
    const r = await quote(fake.transport);
    expect(r).toMatchObject({ ok: false, retryable });
  });
});

describe('bookorbit connector', () => {
  // Sessions are cached per server+user, so each test uses its own username.
  const cred = (username: string) => ({ server: 'orbit.test', username, password: 'pw' });
  const LOGIN = { accessToken: 'at', refreshToken: 'rt', accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString() };
  const KEY = 'bok_' + 'a'.repeat(49);

  it('authenticates every request with an API key instead of logging in', async () => {
    const fake = fakeTransport();
    const headers: Record<string, string>[] = [];
    const t: HttpTransport = (url, init) => { headers.push(init.headers ?? {}); return fake.transport(url, init); };
    fake.on('/auth/me', 200, { username: 'reader' });
    fake.on('/books/files/71/progress', 200, { percentage: 0, updatedAt: null });
    const keyCred: Record<string, unknown> = { server: 'orbit.test', apiKey: ` ${KEY} ` };
    expect(await bookorbitConnector.validate(keyCred, t)).toEqual({ ok: true, accountLabel: 'reader @ orbit.test' });
    expect(keyCred.username).toBe('reader');
    expect(await bookorbitConnector.push(keyCred, { externalId: '12', externalEdition: '71', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.1, timestamp: 1 }, t)).toEqual({ ok: true });
    expect(fake.calls.some((c) => c.url.includes('/auth/login'))).toBe(false);
    expect(headers.every((h) => h['x-api-key'] === KEY && !h.authorization)).toBe(true);
  });

  it.each([
    [{ statusCode: 401, message: 'Unauthorized' }, 'BookOrbit rejected the API key (keys need BookOrbit 3.8 or newer)'],
    [{ statusCode: 401, message: 'API keys are turned off on this server', errorCode: 'API_KEYS_DISABLED' }, 'BookOrbit: API keys are turned off on this server'],
  ])('reports why BookOrbit refused a key: %j', async (body, error) => {
    const fake = fakeTransport();
    fake.on('/auth/me', 401, body);
    expect(await bookorbitConnector.validate({ server: 'orbit.test', apiKey: KEY }, fake.transport)).toEqual({ ok: false, error });
  });

  it('marks a revoked key for relinking on push', async () => {
    const fake = fakeTransport();
    fake.on('/books/files/71/progress', 401, { statusCode: 401, message: 'Invalid API key' });
    expect(await bookorbitConnector.push({ server: 'orbit.test', apiKey: KEY }, { externalId: '12', externalEdition: '71', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.1, timestamp: 1 }, fake.transport)).toMatchObject({ ok: false, needsReauth: true });
    expect(fake.calls).toHaveLength(1);
  });

  it('marks a rejected key for relinking when looking up an unmatched book', async () => {
    const fake = fakeTransport();
    fake.on('/books/12', 401, { statusCode: 401, message: 'Invalid API key' });
    expect(await bookorbitConnector.push({ server: 'orbit.test', apiKey: KEY }, { externalId: '12', externalEdition: null, confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.1, timestamp: 1 }, fake.transport)).toMatchObject({ ok: false, needsReauth: true });
  });

  it.each([
    [{ statusCode: 403, message: 'No access to this library' }, { ok: false, retryable: false }],
    [{ statusCode: 403, message: 'This API key is read-only', errorCode: 'API_KEY_READ_ONLY' }, { ok: false, needsReauth: true }],
  ])('only asks to relink for a 403 about the key: %j', async (body, expected) => {
    const fake = fakeTransport();
    fake.on('/books/files/71/progress', 200, { percentage: 0, updatedAt: null });
    fake.on('"percentage"', 403, body);
    const r = await bookorbitConnector.push({ server: 'orbit.test', apiKey: KEY }, { externalId: '12', externalEdition: '71', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.1, timestamp: 1 }, fake.transport);
    expect(r).toMatchObject(expected);
    if (!('needsReauth' in expected)) expect(r.needsReauth).toBeFalsy();
  });

  it('finds the surviving file after BookOrbit merges away the matched one', async () => {
    const { app, db } = makeTestApp();
    await registerUser(app);
    saveMatch(db, 1, 'bookorbit', DOC, { externalId: '12', externalEdition: '70', confidence: 1 }, 'manual');
    db.prepare('INSERT INTO epub_maps (user_id, connector_id, external_id, map, used_at) VALUES (1, ?, ?, ?, 0)').run('bookorbit', '12', Buffer.alloc(0));
    const fake = fakeTransport();
    fake.on('/books/files/70/progress', 404, { statusCode: 404, message: 'No file with id 70' });
    fake.on('/books/12', 200, { id: 12, files: [{ id: 71, format: 'epub', role: 'primary' }] });
    fake.on('/books/files/71/progress', 200, { percentage: 0, updatedAt: null });
    expect(await bookorbitConnector.push({ server: 'orbit.test', apiKey: KEY }, { externalId: '12', externalEdition: '70', confidence: 1 },
      { kind: 'progress', document: DOC, percentage: 0.1, timestamp: 1 }, fake.transport, { db, userId: 1, document: DOC })).toEqual({ ok: true });
    expect(fake.calls.some((c) => c.method === 'POST' && c.url.endsWith('/books/files/71/progress'))).toBe(true);
    expect(getMatch(db, 1, 'bookorbit', DOC)?.external_edition).toBe('71');
    expect(db.prepare("SELECT 1 FROM epub_maps WHERE connector_id = 'bookorbit'").all()).toHaveLength(0);
  });

  it('validates with a native password login', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, LOGIN);
    fake.on('/auth/me', 200, { username: 'julia' });
    const v = await bookorbitConnector.validate(cred('v'), fake.transport);
    expect(v).toEqual({ ok: true, accountLabel: 'julia @ orbit.test' });
    const login = fake.calls.find((c) => c.url === 'https://orbit.test/api/v1/auth/login')!;
    expect(JSON.parse(login.body!)).toMatchObject({ username: 'v', password: 'pw', clientKind: 'native' });
  });

  it('rejects bad passwords', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 401, {});
    const v = await bookorbitConnector.validate(cred('bad'), fake.transport);
    expect(v.ok).toBe(false);
    expect(fake.calls).toHaveLength(1);
  });

  it('falls back to password login when an older server rejects native-client fields', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, { accessToken: 'legacy-at' });
    fake.on('/auth/me', 200, { username: 'legacy' });
    const http: HttpTransport = async (url, init) => {
      if (url.endsWith('/auth/login') && JSON.parse(init.body!).clientKind) {
        fake.on('/auth/login', 400, { message: [
          'property clientKind should not exist', 'property deviceLabel should not exist',
        ] });
        const response = await fake.transport(url, init);
        fake.on('/auth/login', 200, { accessToken: 'legacy-at' });
        return response;
      }
      return fake.transport(url, init);
    };
    expect(await bookorbitConnector.validate(cred('legacy'), http)).toEqual({ ok: true, accountLabel: 'legacy @ orbit.test' });
    const logins = fake.calls.filter((c) => c.url.endsWith('/auth/login'));
    expect(logins).toHaveLength(2);
    expect(logins.every((c) => c.url === 'https://orbit.test/api/v1/auth/login')).toBe(true);
    expect(JSON.parse(logins[1].body!)).toEqual({ username: 'legacy', password: 'pw' });
  });

  it('does not retry unrelated login validation errors', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 400, { message: ['property clientKind should not exist', 'username should not be empty'] });
    expect(await bookorbitConnector.validate(cred('invalid'), fake.transport)).toEqual({ ok: false, error: 'BookOrbit login failed (400)' });
    expect(fake.calls).toHaveLength(1);
  });

  it('matches by title/author and caches the EPUB file id', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, LOGIN);
    fake.on('/books/search', 200, [
      { id: 12, title: 'Foundryside', authors: ['Robert Jackson Bennett'], formats: ['epub'] },
      { id: 13, title: 'Shorefall', authors: ['Robert Jackson Bennett'], formats: ['epub'] },
    ]);
    fake.on('/books/12', 200, { id: 12, files: [{ id: 70, format: 'pdf', role: 'alternate' }, { id: 71, format: 'epub', role: 'primary' }] });
    const m = await bookorbitConnector.match(cred('m'), { document: 'd', title: 'Foundryside', author: 'Robert Jackson Bennett', filename: null }, fake.transport);
    expect(m?.externalId).toBe('12');
    expect(m?.externalEdition).toBe('71');
  });

  it.each([
    ['a media overlay', { mediaOverlay: { available: true, durationSeconds: 36_000 } }],
    ['a .readaloud.epub name', { filename: 'Foundryside.readaloud.epub' }],
  ])('skips the read-along EPUB marked by %s', async (_label, readAlong) => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, LOGIN);
    fake.on('/books/search', 200, [{ id: 12, title: 'Foundryside', authors: ['Robert Jackson Bennett'], formats: ['epub'] }]);
    fake.on('/books/12', 200, { id: 12, files: [
      { id: 80, format: 'epub', role: 'primary', sizeBytes: 300_000_000, ...readAlong },
      { id: 82, format: 'epub', role: 'alternate', sizeBytes: 4_000_000, filename: 'Foundryside (copy).epub' },
      { id: 81, format: 'epub', role: 'alternate', sizeBytes: 2_000_000, filename: 'Foundryside.epub' },
    ] });
    const m = await bookorbitConnector.match(cred('ra'), { document: 'd', title: 'Foundryside', author: 'Robert Jackson Bennett', filename: null }, fake.transport);
    expect(m?.externalEdition).toBe('81');
  });

  // BookOrbit reports an inspected EPUB without narration as `mediaOverlay: { available: false }`,
  // not as a missing field, so the field being present does not make a file read-along.
  it('treats an EPUB whose media overlay is unavailable as plain text', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, LOGIN);
    fake.on('/books/search', 200, [{ id: 12, title: 'Foundryside', authors: ['Robert Jackson Bennett'], formats: ['epub'] }]);
    fake.on('/books/12', 200, { id: 12, files: [
      { id: 80, format: 'epub', role: 'primary', sizeBytes: 850_000_000, filename: 'Foundryside (narrated).epub',
        mediaOverlay: { available: true, durationSeconds: 36_000 } },
      { id: 81, format: 'epub', role: 'content', sizeBytes: 600_000, filename: 'Foundryside.epub',
        mediaOverlay: { available: false, durationSeconds: null } },
    ] });
    const m = await bookorbitConnector.match(cred('mo'), { document: 'd', title: 'Foundryside', author: 'Robert Jackson Bennett', filename: null }, fake.transport);
    expect(m?.externalEdition).toBe('81');
  });

  it('falls back to a read-along EPUB when the book has no other', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, LOGIN);
    fake.on('/books/search', 200, [{ id: 12, title: 'Foundryside', authors: ['Robert Jackson Bennett'], formats: ['epub'] }]);
    fake.on('/books/12', 200, { id: 12, files: [{ id: 80, format: 'epub', role: 'primary', mediaOverlay: { available: true, durationSeconds: 36_000 } }] });
    const m = await bookorbitConnector.match(cred('ro'), { document: 'd', title: 'Foundryside', author: 'Robert Jackson Bennett', filename: null }, fake.transport);
    expect(m?.externalEdition).toBe('80');
  });

  it('pushes percentage and XPointer, and marks finished books read', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, LOGIN);
    fake.on('/books/files/71/progress', 200, { percentage: 0, updatedAt: null });
    const m = { externalId: '12', externalEdition: '71', confidence: 1 };
    const r1 = await bookorbitConnector.push(cred('p'), m,
      { kind: 'progress', document: 'd', percentage: 0.4237, progress: '/body/DocFragment[3]/body/p[2]', timestamp: 1 }, fake.transport);
    expect(r1.ok).toBe(true);
    const save = fake.calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/v1/books/files/71/progress'))!;
    expect(JSON.parse(save.body!)).toEqual({ percentage: 42.37, koreaderProgress: '/body/DocFragment[3]/body/p[2]' });
    expect(fake.calls.some((c) => c.url.endsWith('/status'))).toBe(false);

    const r2 = await bookorbitConnector.push(cred('p'), m, { kind: 'finished', document: 'd', percentage: 1, timestamp: 2 }, fake.transport);
    expect(r2.ok).toBe(true);
    const status = fake.calls.find((c) => c.url.endsWith('/api/v1/books/12/status'))!;
    expect(status.method).toBe('PATCH');
    expect(JSON.parse(status.body!)).toEqual({ status: 'read' });
    // One login served both pushes.
    expect(fake.calls.filter((c) => c.url.endsWith('/auth/login'))).toHaveLength(1);
  });

  it('logs in again when the cached token is rejected', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, LOGIN);
    fake.on('/books/files/71/progress', 200, { percentage: 0, updatedAt: null });
    const m = { externalId: '12', externalEdition: '71', confidence: 1 };
    const ev = { kind: 'progress' as const, document: 'd', percentage: 0.1, timestamp: 1 };
    await bookorbitConnector.push(cred('r'), m, ev, fake.transport);
    let rejected = false;
    const t: HttpTransport = async (url, init) => {
      if (url.includes('/progress') && !rejected) { rejected = true; return { status: 401, text: async () => '', json: async () => ({}) }; }
      return fake.transport(url, init);
    };
    const r = await bookorbitConnector.push(cred('r'), m, ev, t);
    expect(r.ok).toBe(true);
    expect(fake.calls.filter((c) => c.url.endsWith('/auth/login'))).toHaveLength(2);
  });

  it.each(['progress', 'finished'] as const)('does not overwrite newer BookOrbit progress with a queued %s event', async (kind) => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, LOGIN);
    fake.on('/books/files/71/progress', 200, { percentage: 8.42, updatedAt: '2026-10-22T21:58:01Z' });
    const result = await bookorbitConnector.push(cred(`stale-${kind}`), { externalId: '12', externalEdition: '71', confidence: 1 },
      { kind, document: 'd', percentage: kind === 'finished' ? 1 : 0.06734, timestamp: Date.parse('2026-10-22T21:27:32Z') / 1000 }, fake.transport);
    expect(result.ok).toBe(true);
    expect(fake.calls.filter((c) => !c.url.endsWith('/auth/login')).every((c) => c.method === 'GET')).toBe(true);
  });

  it('retries without writing when remote progress cannot be checked', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, LOGIN);
    fake.on('/books/files/71/progress', 503, {});
    const result = await bookorbitConnector.push(cred('unavailable'), { externalId: '12', externalEdition: '71', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.1, timestamp: 1 }, fake.transport);
    expect(result).toMatchObject({ ok: false, retryable: true });
    expect(fake.calls.some((c) => c.method !== 'GET' && !c.url.endsWith('/auth/login'))).toBe(false);
  });

  it('allows a newer local position even when it moves backwards', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, LOGIN);
    fake.on('/books/files/71/progress', 200, { percentage: 8.42, updatedAt: '2026-10-22T21:58:01Z' });
    expect(await bookorbitConnector.push(cred('newer-local'), { externalId: '12', externalEdition: '71', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.05, timestamp: Date.parse('2026-10-22T22:00:00Z') / 1000 }, fake.transport))
      .toEqual({ ok: true });
    expect(JSON.parse(fake.calls.find((c) => c.method === 'POST' && c.url.endsWith('/books/files/71/progress'))!.body!)).toEqual({ percentage: 5 });
  });

  it('pulls newer progress for a matched book', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, LOGIN);
    fake.on('/books/files/71/progress', 200, { percentage: 55, updatedAt: '2026-09-01T00:00:00Z' });
    const m = { externalId: '12', externalEdition: '71', confidence: 1 };
    const since = Date.parse('2026-08-31T00:00:00Z');
    const ch = await bookorbitConnector.pullProgress!(cred('pull'), m, fake.transport, since);
    expect(ch).toMatchObject({ externalId: '12', percentage: 0.55, finished: false });
    expect(await bookorbitConnector.pullProgress!(cred('pull'), m, fake.transport, Date.parse('2026-09-01T00:00:00Z'))).toBeNull();
  });
});

describe('hardcover scoped API keys', () => {
  const CRED = { token: 'hc_pat_test' };

  it('validates a new hc_pat_ key with the needed scopes', async () => {
    const fake = fakeTransport();
    fake.on('me', 200, { data: { me: [{ username: 'julia' }] } });
    expect(await hardcoverConnector.validate(CRED, fake.transport)).toEqual({ ok: true, accountLabel: 'julia' });
  });

  it('names the missing permission instead of calling the key invalid', async () => {
    const fake = fakeTransport();
    fake.on('me', 403, { error: 'insufficient_scope', error_description: 'missing scope', scope: 'read:me' });
    const v = await hardcoverConnector.validate(CRED, fake.transport);
    expect(v.ok).toBe(false);
    expect(v.error).toContain('missing the read:me permission');
    expect(v.error).toContain('write:library');
  });

  it('reports invalid or expired keys', async () => {
    const fake = fakeTransport();
    fake.on('me', 401, { error: 'invalid_token' });
    expect((await hardcoverConnector.validate(CRED, fake.transport)).error).toContain('invalid or expired');
  });

  it('asks to relink with the real reason when a push hits a missing scope', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 403, { error: 'insufficient_scope', scope: 'write:library' });
    const r = await hardcoverConnector.push(
      CRED,
      { externalId: '42', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.5, timestamp: 1 },
      fake.transport
    );
    expect(r).toMatchObject({ ok: false, needsReauth: true });
    expect(!r.ok && r.error).toContain('write:library');
  });
});

describe('hardcover OAuth sign-in (device grant)', () => {
  it('starts a device link with the pre-filled approval URL', async () => {
    const fake = fakeTransport();
    fake.on('/oauth2/device', 200, {
      device_code: 'dc', user_code: 'NEE3-0G1A', verification_uri: 'https://hardcover.app/link',
      verification_uri_complete: 'https://hardcover.app/link?c=NEE30G1A', interval: 5, expires_in: 900,
    });
    const start = await hardcoverConnector.beginLink!(fake.transport);
    expect(start).toMatchObject({ userCode: 'NEE3-0G1A', verificationUriComplete: 'https://hardcover.app/link?c=NEE30G1A' });
    const req = fake.calls[0];
    expect(req.body).toContain('scope=read%3Ame+read%3Alibrary+read%3Acatalog+write%3Alibrary');
  });

  it('polls until approved, then returns the token set', async () => {
    const fake = fakeTransport();
    fake.on('/oauth2/token', 400, { error: 'authorization_pending' });
    expect((await hardcoverConnector.pollLink!('dc', fake.transport)).status).toBe('pending');
    fake.on('/oauth2/token', 200, { access_token: 'hc_at_1', refresh_token: 'hc_rt_1', expires_in: 604800 });
    const done = await hardcoverConnector.pollLink!('dc', fake.transport);
    expect(done.status).toBe('ok');
    expect(done.credential).toMatchObject({ access_token: 'hc_at_1', refresh_token: 'hc_rt_1' });
  });

  it('refreshes an expired access token once, saves it, and never replays a spent refresh token', async () => {
    const fake = fakeTransport();
    fake.on('/oauth2/token', 200, { access_token: 'hc_at_2', refresh_token: 'hc_rt_2', expires_in: 604800 });
    fake.on('me', 200, { data: { me: [{ username: 'julia' }] } });
    let saves = 0;
    const expired = () => ({ access_token: 'hc_at_1', refresh_token: 'hc_rt_spent', expires_at: 0 });
    const a: any = expired();
    a[SAVE_CREDENTIAL] = () => saves++;
    const b: any = expired(); // a stale copy loaded before the refresh
    // Both at once: one refresh request between them.
    const [va, vb] = await Promise.all([hardcoverConnector.validate(a, fake.transport), hardcoverConnector.validate(b, fake.transport)]);
    expect(va.ok && vb.ok).toBe(true);
    expect(fake.calls.filter((c) => c.url.includes('/oauth2/token'))).toHaveLength(1);
    expect(a).toMatchObject({ access_token: 'hc_at_2', refresh_token: 'hc_rt_2' });
    expect(saves).toBe(1);
    // A later stale copy follows the chain instead of reusing hc_rt_spent.
    const c = expired();
    await hardcoverConnector.validate(c, fake.transport);
    expect(fake.calls.filter((x) => x.url.includes('/oauth2/token'))).toHaveLength(1);
    expect(c.refresh_token).toBe('hc_rt_2');
  });

  it('asks to link again when the refresh token was revoked', async () => {
    const fake = fakeTransport();
    fake.on('/oauth2/token', 400, { error: 'invalid_grant' });
    const r = await hardcoverConnector.push(
      { access_token: 'hc_at_x', refresh_token: 'hc_rt_revoked', expires_at: 0 },
      { externalId: '42', confidence: 1 },
      { kind: 'progress', document: 'd', percentage: 0.5, timestamp: 1 },
      fake.transport
    );
    expect(r).toMatchObject({ ok: false, needsReauth: true });
  });
});
