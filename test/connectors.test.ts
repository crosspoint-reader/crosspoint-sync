import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import type { HttpTransport } from '../src/connectors/types.js';
import { drainQueue } from '../src/connectors/runner.js';
import { claimReady, enqueue, markFailed } from '../src/connectors/queue.js';
import { saveMatch, upsertAccount } from '../src/connectors/store.js';
import { fromEnv } from '../src/config.js';
import { _resetHardcoverLimits } from '../src/connectors/hardcover.js';

// A programmable fake transport. Records requests; returns queued responses by
// URL substring match.
function fakeTransport() {
  const calls: { url: string; method: string; body?: string }[] = [];
  const handlers: { match: string; status: number; body: unknown }[] = [];
  const t: HttpTransport = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    // Match on URL or request body; most-recently-registered wins so specific
    // GraphQL operations (Search, mutations) override a broad 'graphql' handler.
    const h = [...handlers]
      .reverse()
      .find((x) => url.includes(x.match) || (init.body ?? '').includes(x.match));
    const status = h?.status ?? 200;
    const body = h?.body ?? {};
    return {
      status,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
      json: async () => body,
    };
  };
  return {
    transport: t,
    calls,
    on(match: string, status: number, body: unknown) {
      handlers.push({ match, status, body });
    },
  };
}

const KEY = { TOKEN_ENC_KEY: 'a'.repeat(64) };

beforeEach(() => {
  Object.assign(process.env, KEY);
  resetEncryptionKeyCache();
});
afterEach(() => {
  delete process.env.TOKEN_ENC_KEY;
  resetEncryptionKeyCache();
});

describe('connector management API', () => {
  it('exposes saved delivery failures only to the account that owns them', async () => {
    const { app, db } = makeTestApp();
    const owner = await registerUser(app);
    const other = await registerUser(app);
    const { id } = db.prepare('SELECT id FROM users WHERE username = ?').get(owner.username) as { id: number };
    upsertAccount(db, id, 'bookorbit', { server: 'orbit.test', username: 'reader', password: 'pw' }, null);
    const now = Math.floor(Date.now() / 1000); // given-up failures show for two weeks
    enqueue(db, id, 'bookorbit', { kind: 'highlight', document: DOC, timestamp: now }, 'highlight:a', now);
    const [row] = claimReady(db, 1, now);
    markFailed(db, row, 'clipping has no position (update the reader firmware)', false, now);
    const list = await (await app.request('/api/v1/connectors', { headers: owner.headers })).json();
    expect(list.connectors.find((c: { id: string }) => c.id === 'bookorbit')).toMatchObject({
      queue: { pending: 0, dead: 1 },
      queue_errors: [{ kind: 'clipping', count: 1, message: 'clipping has no position (update the reader firmware)' }],
    });
    const otherList = await (await app.request('/api/v1/connectors', { headers: other.headers })).json();
    expect(otherList.connectors.find((c: { id: string }) => c.id === 'bookorbit').queue_errors).toBeUndefined();
  });

  it('lists connectors with encryption status and unlinked state', async () => {
    const fake = fakeTransport();
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const res = await app.request('/api/v1/connectors', { headers });
    const body = await res.json();
    expect(body.encryption).toBe('enabled');
    const ids = body.connectors.map((c: { id: string }) => c.id).sort();
    // The classic (highlights-only) readwise connector is hidden; still
    // registered but not listed. Kindle is stealth: hidden until revealed.
    expect(ids).toEqual(['audiobookshelf', 'bookfusion', 'bookorbit', 'hardcover', 'jellyfin', 'kosync', 'microblog', 'readest', 'readwise-books', 'readwise-reader', 'screvi', 'seekquel', 'spotify']);
    expect(body.connectors.every((c: { linked: boolean }) => !c.linked)).toBe(true);
  });

  it('reveals a stealth connector on demand, and always shows it once linked', async () => {
    const fake = fakeTransport();
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);

    // Hidden by default.
    let list = await (await app.request('/api/v1/connectors', { headers })).json();
    expect(list.connectors.some((c: { id: string }) => c.id === 'kindle')).toBe(false);

    // Reveal via the landing-page endpoint (idempotent).
    const reveal = await app.request('/api/v1/connectors/kindle/reveal', { method: 'POST', headers });
    expect(reveal.status).toBe(200);
    expect((await reveal.json()).revealed).toBe(true);
    list = await (await app.request('/api/v1/connectors', { headers })).json();
    expect(list.connectors.some((c: { id: string }) => c.id === 'kindle')).toBe(true);

    // Non-revealable connectors reject the endpoint.
    const nope = await app.request('/api/v1/connectors/hardcover/reveal', { method: 'POST', headers });
    expect(nope.status).toBe(400);

    // A fresh user who LINKS kindle (e.g. via the extension) sees it without revealing.
    const { headers: headers2 } = await registerUser(app);
    fake.on('syncMetaData', 200, '<response/>');
    const { generateKeyPairSync } = await import('node:crypto');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const good = await app.request('/api/v1/connectors/kindle', {
      method: 'PUT',
      headers: headers2,
      body: JSON.stringify({
        credential: {
          adp_token: 'x',
          private_key: Buffer.from(privateKey.export({ format: 'der', type: 'pkcs8' })).toString('base64'),
          device_serial: 'd'.repeat(40),
        },
      }),
    });
    expect(good.status).toBe(200);
    list = await (await app.request('/api/v1/connectors', { headers: headers2 })).json();
    const kindle = list.connectors.find((c: { id: string }) => c.id === 'kindle');
    expect(kindle?.linked).toBe(true);
  });

  it('rejects linking when TOKEN_ENC_KEY is unset', async () => {
    delete process.env.TOKEN_ENC_KEY;
    resetEncryptionKeyCache();
    const fake = fakeTransport();
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const res = await app.request('/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { token: 'x' } }),
    });
    expect(res.status).toBe(403);
  });

  it('validates and links Hardcover, then reports linked', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const link = await app.request('/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { token: 'hc-token' } }),
    });
    expect(link.status).toBe(200);
    expect((await link.json()).account).toBe('julia');

    const list = await (await app.request('/api/v1/connectors', { headers })).json();
    const hc = list.connectors.find((c: { id: string }) => c.id === 'hardcover');
    expect(hc.linked).toBe(true);
    expect(hc.account).toBe('julia');
  });

  it('rejects an invalid credential (validate fails)', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 401, {});
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const res = await app.request('/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { token: 'bad' } }),
    });
    expect(res.status).toBe(400);
  });

  it('rejects credentials sent over non-loopback HTTP', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const res = await app.request('http://sync.example.com/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { token: 'hc-token' } }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ message: expect.stringContaining('HTTPS') });
    expect(fake.calls).toHaveLength(0);
  });

  it('accepts credentials forwarded from an HTTPS reverse proxy', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app } = makeTestApp({ trustProxy: true }, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const res = await app.request('http://sync.example.com/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers: { ...headers, 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ credential: { token: 'hc-token' } }),
    });

    expect(res.status).toBe(200);
  });

  it('rejects a forged forwarded HTTPS header when proxy trust is disabled', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const res = await app.request('http://sync.example.com/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers: { ...headers, 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ credential: { token: 'hc-token' } }),
    });

    expect(res.status).toBe(400);
    expect(fake.calls).toHaveLength(0);
  });

  it.each([
    { name: 'unconfigured HTTPS proxy', env: {}, protocol: 'http', forwarded: 'https', status: 400 },
    { name: 'trusted HTTPS proxy', env: { TRUST_PROXY: 'true' }, protocol: 'http', forwarded: 'https', status: 200 },
    { name: 'trusted proxy serving HTTP', env: { TRUST_PROXY: 'true' }, protocol: 'http', forwarded: 'http', status: 400 },
    { name: 'direct HTTPS', env: {}, protocol: 'https', forwarded: '', status: 200 },
  ])('links BookOrbit securely with $name', async ({ env, protocol, forwarded, status }) => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, { accessToken: 'orbit-token' });
    fake.on('/auth/me', 200, { username: 'reader' });
    const { app, db } = makeTestApp(fromEnv(env), { connectorTransport: fake.transport });
    const { username, headers } = await registerUser(app);
    const res = await app.request(`${protocol}://sync.example.com/api/v1/connectors/bookorbit`, {
      method: 'PUT',
      headers: { ...headers, 'x-forwarded-proto': forwarded },
      body: JSON.stringify({ credential: { server: 'https://orbit.test', username, password: 'pw' } }),
    });

    expect(res.status).toBe(status);
    if (status === 200) {
      expect(await res.json()).toMatchObject({ id: 'bookorbit', linked: true });
      expect(fake.calls.some((call) => call.url.endsWith('/auth/login'))).toBe(true);
      expect(db.prepare('SELECT COUNT(*) AS n FROM connector_accounts').get()).toMatchObject({ n: 1 });
    } else {
      const body = await res.json();
      expect(body.message).toContain('HTTPS to CrossPoint Sync');
      expect(body.message).toContain('TRUST_PROXY=true');
      expect(fake.calls).toHaveLength(0);
      expect(db.prepare('SELECT COUNT(*) AS n FROM connector_accounts').get()).toMatchObject({ n: 0 });
    }
  });

  it('flags a password BookOrbit link and switches it to an API key in place', async () => {
    const fake = fakeTransport();
    fake.on('/auth/login', 200, { accessToken: 'orbit-token' });
    fake.on('/auth/me', 200, { username: 'reader' });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const link = (credential: object) => app.request('https://sync.example.com/api/v1/connectors/bookorbit', {
      method: 'PUT', headers, body: JSON.stringify({ credential }),
    });
    const orbit = async () => (await (await app.request('/api/v1/connectors', { headers })).json())
      .connectors.find((c: { id: string }) => c.id === 'bookorbit');

    expect((await link({ server: 'https://orbit.test', username: 'reader', password: 'pw' })).status).toBe(200);
    db.prepare("INSERT INTO connector_matches (user_id, connector_id, document, external_id, confidence, source, updated_at) SELECT user_id, 'bookorbit', 'doc', '12', 1, 'manual', 0 FROM connector_accounts").run();
    expect(await orbit()).toMatchObject({ linked: true, legacy_login: true });

    expect((await link({ server: 'https://orbit.test', apiKey: 'bok_key' })).status).toBe(200);
    expect(await orbit()).toMatchObject({ linked: true, legacy_login: false });
    expect(db.prepare("SELECT COUNT(*) AS n FROM connector_matches WHERE connector_id = 'bookorbit'").get()).toMatchObject({ n: 1 });
  });

  it('rejects a forged loopback Host from a remote peer', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const res = await app.request('http://localhost/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { token: 'hc-token' } }),
    }, { incoming: { socket: { remoteAddress: '203.0.113.10' } } });

    expect(res.status).toBe(400);
    expect(fake.calls).toHaveLength(0);
  });

  it.each([
    ['localhost', '172.17.0.1', true, 200],
    ['127.0.0.1', '192.168.65.1', true, 200],
    ['[::1]', '::ffff:172.17.0.1', true, 200],
    ['localhost', '172.17.0.1', false, 400],
    ['sync.example.com', '172.17.0.1', true, 400],
  ])('links through a Docker bridge at %s with local HTTP opt-in %s', async (hostname, peer, enabled, expected) => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app } = makeTestApp(fromEnv({ ALLOW_HTTP_LOCALHOST: String(enabled) }), { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const res = await app.request(`http://${hostname}:8081/api/v1/connectors/hardcover`, {
      method: 'PUT', headers,
      body: JSON.stringify({ credential: { token: 'hc-token' } }),
    }, { incoming: { socket: { remoteAddress: peer } } });
    expect(res.status).toBe(expected);
    expect(fake.calls.length > 0).toBe(expected === 200);
  });

  it('fails closed when a Node request has no peer address', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    const res = await app.request('http://localhost/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { token: 'hc-token' } }),
    }, { incoming: { socket: {} } });

    expect(res.status).toBe(400);
    expect(fake.calls).toHaveLength(0);
  });

  it('unlink wipes account, matches, and queue', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { token: 'hc' } }),
    });
    const del = await app.request('/api/v1/connectors/hardcover', { method: 'DELETE', headers });
    expect(del.status).toBe(200);
    const list = await (await app.request('/api/v1/connectors', { headers })).json();
    expect(list.connectors.find((c: { id: string }) => c.id === 'hardcover').linked).toBe(false);
  });
});

describe('fan-out on progress sync', () => {
  it('enqueues a progress event for a linked write connector and pushes it', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);

    // Link Hardcover.
    await app.request('/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { token: 'hc' } }),
    });
    // Provide metadata so matching can work, then sync progress.
    await app.request('/api/v1/documents', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        items: [{ document: DOC, title: 'Foundryside', author: 'Robert Jackson Bennett' }],
      }),
    });
    await app.request('/syncs/progress', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.3, device_id: 'd1' }),
    });

    // A pending queue row should exist.
    expect(claimReady(db, 10).length).toBeGreaterThan(0);

    // Now the drain: match (search) then push (mutation).
    fake.on('Search', 200, {
      data: { search: { results: [{ document: { id: 42, title: 'Foundryside', author_names: ['Robert Jackson Bennett'] } }] } },
    });
    // The push mutation returns success.
    fake.on('insert_user_book', 200, { data: { insert_user_book: { id: 1 } } });

    await drainQueue(db, fake.transport, 10);

    // Queue drained.
    expect(claimReady(db, 10)).toHaveLength(0);
    // A mutation call was made.
    expect(fake.calls.some((c) => c.body?.includes('insert_user_book'))).toBe(true);
  });

  it('surfaces a per-book push note in the review list and clears it when the push succeeds', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/connectors/hardcover', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { token: 'hc' } }),
    });
    await app.request('/api/v1/documents', {
      method: 'PUT', headers,
      body: JSON.stringify({ items: [{ document: DOC, title: 'Obscure Book', author: 'Nobody' }] }),
    });
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.3, device_id: 'd1' }),
    });
    // The matched book has no edition with a page count anywhere.
    fake.on('Search', 200, {
      data: { search: { results: [{ document: { id: 42, title: 'Obscure Book', author_names: ['Nobody'] } }] } },
    });
    fake.on('Ctx', 200, { data: { me: [{ user_books: [] }], books_by_pk: {}, editions: [] } });
    fake.on('SetStatus', 200, { data: { insert_user_book: { user_book: { id: 10 } } } });
    await drainQueue(db, fake.transport, 10);

    const review = await (await app.request('/api/v1/connectors/hardcover/review', { headers })).json();
    expect(review.books[0].push_note).toMatch(/page count/);

    // Someone adds a page count on Hardcover; the next push succeeds and clears the note.
    fake.on('Ctx', 200, {
      data: {
        me: [{ user_books: [{ id: 10, status_id: 2, edition: null, user_book_reads: [{ id: 77, started_at: '2026-08-01', finished_at: null, edition: null }] }] }],
        books_by_pk: {},
        editions: [{ id: 900, pages: 500 }],
      },
    });
    fake.on('UpdRead', 200, { data: { update_user_book_read: { error: null, user_book_read: { id: 77 } } } });
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: 'p2', percentage: 0.5, device_id: 'd1' }),
    });
    await drainQueue(db, fake.transport, 10);
    const after = await (await app.request('/api/v1/connectors/hardcover/review', { headers })).json();
    expect(after.books[0].push_note).toBeNull();
  });

  it('keeps a progress push note when a later clipping push succeeds', async () => {
    const fake = fakeTransport();
    // Reader holds newer progress than the device, so the progress push is skipped with a note.
    fake.on('/list/', 200, {
      results: [{ id: '01bbb', title: 'Obscure Book', author: 'Nobody', category: 'epub',
        reading_progress: 0.9, updated_at: '2099-01-01T00:00:00Z' }],
    });
    fake.on('/save/', 201, { id: '01hhh' });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/connectors/readwise-reader', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { token: 'rw' } }),
    });
    await app.request('/api/v1/documents', {
      method: 'PUT', headers,
      body: JSON.stringify({ items: [{ document: DOC, title: 'Obscure Book', author: 'Nobody' }] }),
    });
    // An established match goes through normal push reconciliation. A new match pulls first.
    const { id } = db.prepare('SELECT id FROM users').get() as { id: number };
    saveMatch(db, id, 'readwise-reader', DOC, { externalId: '01bbb', confidence: 1 }, 'manual');
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.3, device_id: 'd1' }),
    });
    await drainQueue(db, fake.transport, 10);
    const review = await (await app.request('/api/v1/connectors/readwise-reader/review', { headers })).json();
    expect(review.books[0].push_note).toMatch(/Newer Reader progress/);

    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers,
      body: JSON.stringify({ items: [{ id: 'c0ffee0011223344', spine: 1, text: 'A clipping', created_at: 1752300000 }] }),
    });
    await drainQueue(db, fake.transport, 10);
    expect(fake.calls.some((c) => c.url.includes('/save/'))).toBe(true);
    const after = await (await app.request('/api/v1/connectors/readwise-reader/review', { headers })).json();
    expect(after.books[0].push_note).toMatch(/Newer Reader progress/);
  });

  it('sends clippings on a book missing from Reader to Readwise as its own book', async () => {
    const fake = fakeTransport();
    fake.on('/list/', 200, { results: [{ id: '01bbb', title: 'Some Other Book', author: 'Someone', category: 'epub' }] });
    fake.on('/highlights/', 200, []);
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/connectors/readwise-reader', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { token: 'rw-not-in-reader' } }),
    });
    await app.request('/api/v1/documents', {
      method: 'PUT', headers,
      body: JSON.stringify({ items: [{ document: DOC, title: 'Obscure Book', author: 'Nobody' }] }),
    });
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.3, device_id: 'd1' }),
    });
    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers,
      body: JSON.stringify({ items: [{ id: 'c0ffee0011223344', spine: 1, text: 'A clipping', created_at: 1752300000 }] }),
    });
    await drainQueue(db, fake.transport, 10);
    const posts = fake.calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => new URL(c.url).pathname)).toEqual(['/api/v2/highlights/']);
    expect(JSON.parse(posts[0].body!).highlights[0]).toMatchObject({ text: 'A clipping', title: 'Obscure Book', author: 'Nobody' });
    const review = await (await app.request('/api/v1/connectors/readwise-reader/review', { headers })).json();
    expect(review.books[0].push_note).toMatch(/separate Readwise book/);
  });

  it('keeps clippings on a book marked not to sync out of Readwise', async () => {
    const fake = fakeTransport();
    fake.on('/list/', 200, { results: [] });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/connectors/readwise-reader', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { token: 'rw-opted-out' } }),
    });
    await app.request('/api/v1/documents', {
      method: 'PUT', headers,
      body: JSON.stringify({ items: [{ document: DOC, title: 'Obscure Book', author: 'Nobody' }] }),
    });
    await app.request(`/api/v1/connectors/readwise-reader/matches/${DOC}`, {
      method: 'PUT', headers, body: JSON.stringify({ external_id: null }),
    });
    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers,
      body: JSON.stringify({ items: [{ id: 'c0ffee0011223344', spine: 1, text: 'A clipping', created_at: 1752300000 }] }),
    });
    await app.request('/api/v1/connectors/readwise-reader/sync', { method: 'POST', headers });
    await drainQueue(db, fake.transport, 10);
    expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('does not send a queued clipping once its book is marked not to sync', async () => {
    const fake = fakeTransport();
    fake.on('/list/', 200, { results: [] });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/connectors/readwise-reader', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { token: 'rw-opted-out-queued' } }),
    });
    await app.request('/api/v1/documents', {
      method: 'PUT', headers,
      body: JSON.stringify({ items: [{ document: DOC, title: 'Obscure Book', author: 'Nobody' }] }),
    });
    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers,
      body: JSON.stringify({ items: [{ id: 'c0ffee0011223344', spine: 1, text: 'A clipping', created_at: 1752300000 }] }),
    });
    await app.request(`/api/v1/connectors/readwise-reader/matches/${DOC}`, {
      method: 'PUT', headers, body: JSON.stringify({ external_id: null }),
    });
    await drainQueue(db, fake.transport, 10);
    expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('keeps the separate-book note on an unmatched book after a progress sync', async () => {
    const fake = fakeTransport();
    fake.on('/list/', 200, { results: [] });
    fake.on('/highlights/', 200, []);
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/connectors/readwise-reader', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { token: 'rw-note-kept' } }),
    });
    await app.request('/api/v1/documents', {
      method: 'PUT', headers,
      body: JSON.stringify({ items: [{ document: DOC, title: 'Obscure Book', author: 'Nobody' }] }),
    });
    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers,
      body: JSON.stringify({ items: [{ id: 'c0ffee0011223344', spine: 1, text: 'A clipping', created_at: 1752300000 }] }),
    });
    await drainQueue(db, fake.transport, 10);
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.3, device_id: 'd1' }),
    });
    await drainQueue(db, fake.transport, 10);
    const review = await (await app.request('/api/v1/connectors/readwise-reader/review', { headers })).json();
    expect(review.books[0].push_note).toMatch(/separate Readwise book/);
  });

  it('does not fan out when no connector is linked', async () => {
    const fake = fakeTransport();
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/syncs/progress', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.3, device_id: 'd1' }),
    });
    expect(claimReady(db, 10)).toHaveLength(0);
  });

  it('does not fan out a metadata-less document to a metadata-matched connector', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { token: 'hc' } }),
    });
    // Sync progress for a document we have NO title/author for.
    await app.request('/syncs/progress', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.3, device_id: 'd1' }),
    });
    // Nothing queued: Hardcover can only match books we have metadata for, so a
    // metadata-less document would just dead-letter as "no book match".
    expect(claimReady(db, 10)).toHaveLength(0);
  });

  it('manual match override is honored and sticky', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { token: 'hc' } }),
    });
    const set = await app.request(`/api/v1/connectors/hardcover/matches/${DOC}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ external_id: '999' }),
    });
    expect(set.status).toBe(200);
    const list = await (
      await app.request('/api/v1/connectors/hardcover/matches', { headers })
    ).json();
    expect(list.matches[0]).toMatchObject({ document: DOC, external_id: '999', source: 'manual' });
  });
});

describe('readwise highlight fan-out', () => {
  it('pushes a clipping as a highlight', async () => {
    const fake = fakeTransport();
    fake.on('/auth/', 204, {});
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/connectors/readwise', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { token: 'rw' } }),
    });
    await app.request('/api/v1/documents', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [{ document: DOC, title: 'Foundryside', author: 'RJB' }] }),
    });
    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        items: [
          { id: 'c0ffee0011223344', spine: 1, text: 'a memorable line', created_at: 1752300000 },
        ],
      }),
    });
    expect(claimReady(db, 10).length).toBeGreaterThan(0);

    fake.on('/highlights/', 200, [{ id: 1 }]);
    await drainQueue(db, fake.transport, 10);
    expect(fake.calls.some((c) => c.url.includes('/highlights/') && c.method === 'POST')).toBe(true);
    expect(claimReady(db, 10)).toHaveLength(0);
  });
});

describe('hardcover highlight quotes', () => {
  it.each(['2025-07-12T06:00:00.000Z', '2026-11-14T17:17:23.000Z'])('preserves highlight time %s with the chosen privacy and opt-in', async (highlightedAt) => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers, username } = await registerUser(app);
    const userId = (db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number }).id;
    await app.request('/api/v1/connectors/hardcover', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ credential: { token: 'hc-token' } }),
    });
    saveMatch(db, userId, 'hardcover', DOC, { externalId: '42', confidence: 1 }, 'manual');
    const clip = (id: string, text: string) =>
      app.request(`/api/v1/clippings/${DOC}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ items: [{ id, spine: 1, text, note: 'so good', created_at: Date.parse(highlightedAt) / 1000 }] }),
      });
    const queued = () =>
      (db.prepare(`SELECT COUNT(*) AS n FROM connector_queue WHERE connector_id = 'hardcover' AND kind LIKE 'highlight%' AND status = 'pending'`).get() as { n: number }).n;

    // Off by default: nothing queued.
    await clip('c0ffee0011223344', 'first line');
    expect(queued()).toBe(0);
    const list = await (await app.request('/api/v1/connectors', { headers })).json();
    const hc = list.connectors.find((c: { id: string }) => c.id === 'hardcover');
    expect(hc.option_values).toEqual({ highlights: false, privacy: 'private' });

    const set = await app.request('/api/v1/connectors/hardcover/options', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ highlights: true, privacy: 'follows', bogus: 1 }),
    });
    expect((await set.json()).option_values).toEqual({ highlights: true, privacy: 'follows' });

    await clip('c0ffee0011223355', 'second line');
    expect(queued()).toBe(1);
    fake.on('InsQuote', 200, { data: { insert_reading_journal: { reading_journal: { id: 7 } } } });
    await drainQueue(db, fake.transport, 10);
    const call = fake.calls.find((c) => c.body?.includes('InsQuote'));
    expect(JSON.parse(call!.body!).variables.object).toEqual({
      book_id: 42,
      event: 'quote',
      entry: 'second line\n\nso good',
      privacy_setting_id: 2,
      tags: [],
      action_at: highlightedAt,
    });
    expect(claimReady(db, 10)).toHaveLength(0);

    // Turning it off drops anything still queued.
    await clip('c0ffee0011223366', 'third line');
    expect(queued()).toBeGreaterThan(0);
    await app.request('/api/v1/connectors/hardcover/options', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ highlights: false }),
    });
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM connector_queue WHERE connector_id = 'hardcover' AND kind LIKE 'highlight%' AND status = 'pending'`).get() as { n: number }).n
    ).toBe(0);
  });
});

describe('hardcover quotes are posted once', () => {
  it('does not post a delivered quote again when the clipping is re-sent or synced again (#158)', async () => {
    const fake = fakeTransport();
    fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
    const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers, username } = await registerUser(app);
    const userId = (db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number }).id;
    await app.request('/api/v1/connectors/hardcover', {
      method: 'PUT', headers, body: JSON.stringify({ credential: { token: 'hc-token' } }),
    });
    saveMatch(db, userId, 'hardcover', DOC, { externalId: '42', confidence: 1 }, 'manual');
    await app.request('/api/v1/connectors/hardcover/options', {
      method: 'PUT', headers, body: JSON.stringify({ highlights: true }),
    });
    const clip = (note?: string) =>
      app.request(`/api/v1/clippings/${DOC}`, {
        method: 'PUT', headers,
        body: JSON.stringify({ items: [{ id: 'c0ffee0011223344', spine: 1, text: 'a line', note, created_at: 1752300000 }] }),
      });
    const syncNow = () => app.request('/api/v1/connectors/hardcover/sync', { method: 'POST', headers });
    const inserts = () => fake.calls.filter((c) => c.body?.includes('InsQuote')).length;
    const later = () => Math.floor(Date.now() / 1000) + 3600;

    await clip();
    fake.on('InsQuote', 429, {});
    await drainQueue(db, fake.transport, 10);
    expect(inserts()).toBe(1);
    // While it waits to retry, the clipping is re-sent and "Sync now" is pressed.
    await clip();
    await syncNow();
    fake.on('InsQuote', 200, { data: { insert_reading_journal: { reading_journal: { id: 7 } } } });
    await drainQueue(db, fake.transport, 10, later());
    expect(inserts()).toBe(2);

    // Hardcover has it now: re-sending the clipping or syncing again posts no copy.
    await clip();
    expect(await (await syncNow()).json()).toMatchObject({ queued: 0 });
    await drainQueue(db, fake.transport, 10, later());
    expect(inserts()).toBe(2);

    // An edited note is a new quote.
    await clip('so good');
    await drainQueue(db, fake.transport, 10, later());
    expect(inserts()).toBe(3);

    // Matched to another book: that book doesn't have it yet.
    await app.request(`/api/v1/connectors/hardcover/matches/${DOC}`, {
      method: 'PUT', headers, body: JSON.stringify({ external_id: '43' }),
    });
    expect(await (await syncNow()).json()).toMatchObject({ queued: 1 });
    await drainQueue(db, fake.transport, 10, later());
    expect(inserts()).toBe(4);
    expect(JSON.parse(fake.calls.filter((c) => c.body?.includes('InsQuote')).at(-1)!.body!).variables.object.book_id).toBe(43);
  });
});

describe('hardcover request budget', () => {
  it('puts off pushes the budget cannot cover instead of waiting inside the drain', async () => {
    vi.stubEnv('HARDCOVER_REFILL_MS', '1200');
    try {
      const fake = fakeTransport();
      fake.on('graphql', 200, { data: { me: [{ username: 'julia' }] } });
      const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
      const { headers, username } = await registerUser(app);
      const userId = (db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number }).id;
      await app.request('/api/v1/connectors/hardcover', {
        method: 'PUT', headers, body: JSON.stringify({ credential: { token: 'budget-token' } }),
      });
      fake.on('Ctx', 200, {
        data: {
          me: [{ user_books: [{ id: 10, status_id: 2, edition: null, user_book_reads: [{ id: 77, started_at: '2026-08-01', finished_at: null, edition: null }] }] }],
          books_by_pk: {},
          editions: [{ id: 900, pages: 500 }],
        },
      });
      fake.on('UpdRead', 200, { data: { update_user_book_read: { error: null, user_book_read: { id: 77 } } } });
      const now = Math.floor(Date.now() / 1000);
      const docs = ['d1', 'd2', 'd3', 'd4'].map((d) => d.padEnd(32, '0'));
      for (const d of docs) {
        saveMatch(db, userId, 'hardcover', d, { externalId: '42', confidence: 1 }, 'manual');
        enqueue(db, userId, 'hardcover', { kind: 'progress', document: d, timestamp: now, percentage: 0.4 }, 'progress', now - 10);
      }
      const started = Date.now();
      await drainQueue(db, fake.transport, 10, now);
      // Linking spent one of six slots. A matched progress push needs four free and uses two
      // here, so one goes now; the rest wait their turn without sleeping in the drain.
      expect(Date.now() - started).toBeLessThan(1000);
      expect(fake.calls.filter((c) => c.body?.includes('UpdRead'))).toHaveLength(1);
      const rows = db.prepare(`SELECT status, attempts, last_error, next_try_at FROM connector_queue
        WHERE user_id = ? AND connector_id = 'hardcover' ORDER BY document`).all(userId) as
        { status: string; attempts: number; last_error: string | null; next_try_at: number }[];
      expect(rows.map((r) => r.status)).toEqual(['done', 'pending', 'pending', 'pending']);
      for (const r of rows.slice(1)) {
        expect(r).toMatchObject({ attempts: 0, last_error: null });
        expect(r.next_try_at).toBeGreaterThan(now);
      }
    } finally {
      vi.unstubAllEnvs();
      _resetHardcoverLimits();
    }
  });
});

describe('progress refresh deadline', () => {
  it('serves stored progress when a best-effort puller hangs past the deadline', async () => {
    const hang: HttpTransport = () => new Promise(() => {});
    const { app, db } = makeTestApp({}, { connectorTransport: hang });
    const { headers, username } = await registerUser(app);
    const userId = (db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number }).id;
    upsertAccount(db, userId, 'audiobookshelf', { server: 'https://abs.example', token: 't' }, null);
    saveMatch(db, userId, 'audiobookshelf', DOC, { externalId: 'li_1', confidence: 1 }, 'manual');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const pending = app.request('/syncs/progress/' + DOC, { headers });
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await pending).status).not.toBe(504);
    } finally { vi.useRealTimers(); log.mockRestore(); db.close(); }
  });
});
