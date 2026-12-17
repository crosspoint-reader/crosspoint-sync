import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import type { HttpTransport, OutboundEvent } from '../src/connectors/types.js';
import { drainQueue } from '../src/connectors/runner.js';
import { getConnector } from '../src/connectors/registry.js';
import { screviBase, screviConnector } from '../src/connectors/screvi.js';
import { mergeDocuments } from '../src/models/merge.js';

function fakeTransport() {
  const calls: { url: string; method: string; headers?: Record<string, string>; body?: string }[] = [];
  const handlers: { match: string; status: number; body: unknown }[] = [];
  const t: HttpTransport = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const h = [...handlers].reverse().find((x) => url.includes(x.match));
    const status = h?.status ?? 200;
    const body = h?.body ?? {};
    return { status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), json: async () => body };
  };
  return { transport: t, calls, on: (m: string, s: number, b: unknown) => handlers.push({ match: m, status: s, body: b }) };
}

const API = 'https://api.screvi.com';
const CRED = { key: 'sk_live_test' };
const MATCH = { externalId: DOC, confidence: 1, title: 'Piranesi', author: 'Susanna Clarke' };
const STARTED = {
  code: 'BCDF-GH23',
  poll_token: 'p'.repeat(43),
  verification_url: 'https://app.screvi.com/pair',
  verification_url_complete: 'https://app.screvi.com/pair?code=BCDF-GH23',
  interval: 5,
  expires_in: 600,
};
const ACCEPTED = {
  results: [{ document: DOC, source_id: 's1', matched_by: 'title', new_highlights: 1 }],
  new_highlights: 1, new_sources: 0, skipped_deleted_books: [],
};
const highlightEvent = (over: Partial<NonNullable<OutboundEvent['highlight']>> = {}): OutboundEvent => ({
  kind: 'highlight',
  document: DOC,
  timestamp: 1_760_000_000,
  highlight: {
    text: 'The Beauty of the House is immeasurable', note: 'yes', chapter: 'Part 1',
    spine: 2, startOffset: 10, endOffset: 49, highlightedAt: 1_759_000_000, ...over,
  },
});
const body = (call: { body?: string }) => JSON.parse(call.body ?? '{}');

const KEY = { TOKEN_ENC_KEY: 'a'.repeat(64) };
beforeEach(() => { Object.assign(process.env, KEY); resetEncryptionKeyCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; delete process.env.SCREVI_URL; resetEncryptionKeyCache(); });

describe('screvi connector (unit)', () => {
  it('is a highlights-only, write-only connector keyed by document', () => {
    expect(getConnector('screvi')).toBe(screviConnector);
    expect(screviConnector).toMatchObject({
      id: 'screvi', displayName: 'Screvi', tier: 1, beta: true, credentialKind: 'device_code',
      capabilities: { read: false, write: true }, carries: ['highlight'], matchBy: 'document',
    });
    // Screvi drops a highlight it already has, so sending one again is safe and a new link gets them all.
    expect(screviConnector.highlightsAppendOnly).toBeUndefined();
  });

  it('points at Screvi unless SCREVI_URL says otherwise', async () => {
    expect(screviBase({})).toBe(API);
    expect(screviBase({ SCREVI_URL: 'http://localhost:3000/' })).toBe('http://localhost:3000');
    process.env.SCREVI_URL = 'http://localhost:3000';
    const fake = fakeTransport();
    fake.on('/api/crosspoint/clippings', 200, ACCEPTED);
    await screviConnector.push(CRED, MATCH, highlightEvent(), fake.transport);
    expect(fake.calls[0].url).toBe('http://localhost:3000/api/crosspoint/clippings');
  });

  it('starts a device pairing as the crosspoint client', async () => {
    const fake = fakeTransport();
    fake.on('/api/device-pairing/start', 201, STARTED);
    const start = await screviConnector.beginLink!(fake.transport);
    expect(fake.calls[0]).toMatchObject({ url: `${API}/api/device-pairing/start`, method: 'POST' });
    expect(body(fake.calls[0])).toEqual({ client: 'crosspoint', device_name: 'CrossPoint Sync' });
    expect(start).toEqual({
      deviceCode: STARTED.poll_token,
      userCode: 'BCDF-GH23',
      verificationUri: 'https://app.screvi.com/pair',
      verificationUriComplete: 'https://app.screvi.com/pair?code=BCDF-GH23',
      interval: 5,
      expiresIn: 600,
    });
  });

  it('says why when Screvi refuses to start a link', async () => {
    const fake = fakeTransport();
    fake.on('/api/device-pairing/start', 400, { error: 'Unknown client' });
    await expect(screviConnector.beginLink!(fake.transport)).rejects.toThrow('Unknown client');
    fake.on('/api/device-pairing/start', 201, { code: 'BCDF-GH23' });
    await expect(screviConnector.beginLink!(fake.transport)).rejects.toThrow('Screvi did not start the link');
  });

  it('maps each poll answer, and keeps the key once approved', async () => {
    const fake = fakeTransport();
    const poll = () => screviConnector.pollLink!('tok', fake.transport);
    fake.on('/api/device-pairing/poll', 200, { status: 'pending' });
    expect((await poll()).status).toBe('pending');
    expect(body(fake.calls[0])).toEqual({ poll_token: 'tok' });
    fake.on('/api/device-pairing/poll', 200, { status: 'denied' });
    expect((await poll()).status).toBe('denied');
    fake.on('/api/device-pairing/poll', 200, { status: 'expired' });
    expect((await poll()).status).toBe('expired');
    fake.on('/api/device-pairing/poll', 200, { status: 'approved', api_key: CRED.key });
    expect(await poll()).toEqual({ status: 'ok', credential: CRED, accountLabel: 'Screvi' });
  });

  it('keeps polling through a rate limit or server error, and stops on anything else', async () => {
    const fake = fakeTransport();
    const poll = () => screviConnector.pollLink!('tok', fake.transport);
    fake.on('/api/device-pairing/poll', 429, { error: 'Polling too fast.' });
    expect((await poll()).status).toBe('pending');
    fake.on('/api/device-pairing/poll', 502, 'Bad Gateway');
    expect((await poll()).status).toBe('pending');
    fake.on('/api/device-pairing/poll', 400, { error: 'poll_token is required' });
    expect(await poll()).toEqual({ status: 'error', error: 'poll_token is required' });
    fake.on('/api/device-pairing/poll', 200, { status: 'approved' });
    expect((await poll()).status).toBe('error');
    const dropped: HttpTransport = async () => { throw new Error('socket hang up'); };
    expect(await screviConnector.pollLink!('tok', dropped)).toEqual({ status: 'pending' });
    const cutOff: HttpTransport = async () => ({
      status: 200, text: async () => '{"status":', json: async () => { throw new SyntaxError('Unexpected end of JSON input'); },
    });
    expect(await screviConnector.pollLink!('tok', cutOff)).toEqual({ status: 'pending' });
  });

  it('validates the key against /api/crosspoint/status', async () => {
    const fake = fakeTransport();
    fake.on('/api/crosspoint/status', 200, { connected: true, can_write: true });
    expect(await screviConnector.validate(CRED, fake.transport)).toEqual({ ok: true, accountLabel: 'Screvi' });
    expect(fake.calls[0]).toMatchObject({ url: `${API}/api/crosspoint/status`, method: 'GET' });
    expect(fake.calls[0].headers?.['x-api-key']).toBe(CRED.key);
    fake.on('/api/crosspoint/status', 401, { error: 'Invalid API key' });
    expect((await screviConnector.validate(CRED, fake.transport)).ok).toBe(false);
    fake.on('/api/crosspoint/status', 200, { connected: true, can_write: false });
    expect(await screviConnector.validate(CRED, fake.transport)).toMatchObject({ ok: false, error: expect.stringContaining('cannot add highlights') });
    expect((await screviConnector.validate({}, fake.transport)).ok).toBe(false);
  });

  it('keeps a just-approved link through a rate limit, a server error or a dropped connection on the check', async () => {
    const fake = fakeTransport();
    fake.on('/api/crosspoint/status', 429, {});
    expect((await screviConnector.validate(CRED, fake.transport)).ok).toBe(true);
    fake.on('/api/crosspoint/status', 503, 'down');
    expect((await screviConnector.validate(CRED, fake.transport)).ok).toBe(true);
    const dropped: HttpTransport = async () => { throw new Error('socket hang up'); };
    expect((await screviConnector.validate(CRED, dropped)).ok).toBe(true);
  });

  it('matches by document id, with no network', async () => {
    const fake = fakeTransport();
    const m = await screviConnector.match(CRED, { document: DOC, title: 'Piranesi', author: 'Susanna Clarke', filename: null }, fake.transport);
    expect(m).toEqual({ externalId: DOC, confidence: 1, title: 'Piranesi', author: 'Susanna Clarke' });
    expect(fake.calls).toHaveLength(0);
  });

  it('sends a highlight as one clipping on one book', async () => {
    const fake = fakeTransport();
    fake.on('/api/crosspoint/clippings', 200, ACCEPTED);
    expect(await screviConnector.push(CRED, MATCH, highlightEvent(), fake.transport)).toEqual({ ok: true });
    expect(fake.calls[0]).toMatchObject({ url: `${API}/api/crosspoint/clippings`, method: 'POST' });
    expect(fake.calls[0].headers?.['x-api-key']).toBe(CRED.key);
    expect(body(fake.calls[0])).toEqual({
      books: [{
        document: DOC,
        title: 'Piranesi',
        author: 'Susanna Clarke',
        clippings: [{
          text: 'The Beauty of the House is immeasurable',
          note: 'yes',
          chapter: 'Part 1',
          created_at: 1_759_000_000,
          spine: 2,
          start_offset: 10,
          end_offset: 49,
        }],
      }],
    });
  });

  it('leaves out what it does not know, and dates an undated highlight by the event', async () => {
    const fake = fakeTransport();
    fake.on('/api/crosspoint/clippings', 200, ACCEPTED);
    const ev = highlightEvent({ note: null, chapter: '  ', spine: 0, startOffset: null, endOffset: null, highlightedAt: null });
    await screviConnector.push(CRED, { externalId: DOC, confidence: 1, title: 'Piranesi' }, ev, fake.transport);
    expect(body(fake.calls[0])).toEqual({
      books: [{ document: DOC, title: 'Piranesi', clippings: [{ text: ev.highlight!.text, created_at: 1_760_000_000, spine: 0 }] }],
    });
  });

  it('credits a CrossPaper article in the chapter', async () => {
    const fake = fakeTransport();
    fake.on('/api/crosspoint/clippings', 200, ACCEPTED);
    const source = { kind: 'article' as const, title: 'On Islands', feed: 'The Example Review' };
    await screviConnector.push(CRED, MATCH, highlightEvent({ chapter: 'Front page', source }), fake.transport);
    const chapter = body(fake.calls[0]).books[0].clippings[0].chapter as string;
    expect(chapter).toContain('On Islands');
    expect(chapter).toContain('The Example Review');
    expect(chapter).toContain('via CrossPaper');
    expect(chapter).not.toContain('Front page');
  });

  it('waits for a title instead of sending a book Screvi could not name', async () => {
    const fake = fakeTransport();
    const r = await screviConnector.push(CRED, { externalId: DOC, confidence: 1 }, highlightEvent(), fake.transport);
    expect(r).toMatchObject({ ok: false, retryable: true, error: expect.stringContaining('title') });
    expect(fake.calls).toHaveLength(0);
    // The title a clipping carries is enough.
    fake.on('/api/crosspoint/clippings', 200, ACCEPTED);
    expect(await screviConnector.push(CRED, { externalId: DOC, confidence: 1 }, highlightEvent({ title: 'Piranesi' }), fake.transport)).toEqual({ ok: true });
    expect(body(fake.calls[0]).books[0].title).toBe('Piranesi');
  });

  it('prefers a real title over a blank one from a later sync', async () => {
    const fake = fakeTransport();
    fake.on('/api/crosspoint/clippings', 200, ACCEPTED);
    const blank = { externalId: DOC, confidence: 1, title: '   ', author: ' ' };
    await screviConnector.push(CRED, blank, highlightEvent({ title: 'Piranesi', author: 'Susanna Clarke' }), fake.transport);
    expect(body(fake.calls[0]).books[0]).toMatchObject({ title: 'Piranesi', author: 'Susanna Clarke' });
  });

  it('does not call a clipping delivered when the answer cannot be read', async () => {
    const fake = fakeTransport();
    const push = () => screviConnector.push(CRED, MATCH, highlightEvent(), fake.transport);
    fake.on('/api/crosspoint/clippings', 200, {});
    expect(await push()).toMatchObject({ ok: false, retryable: true, error: expect.stringContaining('could not read') });
    const cutOff: HttpTransport = async () => ({
      status: 200, text: async () => '{"results":[', json: async () => { throw new SyntaxError('Unexpected end of JSON input'); },
    });
    expect(await screviConnector.push(CRED, MATCH, highlightEvent(), cutOff)).toMatchObject({ ok: false, retryable: true });
  });

  it('acknowledges anything that is not a highlight without a request', async () => {
    const fake = fakeTransport();
    for (const kind of ['progress', 'finished', 'stats', 'status'] as const) {
      expect(await screviConnector.push(CRED, MATCH, { kind, document: DOC, timestamp: 1, percentage: 0.5 }, fake.transport)).toEqual({ ok: true });
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses an empty highlight and a credential without a key', async () => {
    const fake = fakeTransport();
    expect(await screviConnector.push(CRED, MATCH, highlightEvent({ text: '   ' }), fake.transport)).toMatchObject({ ok: false, retryable: false });
    expect(await screviConnector.push({}, MATCH, highlightEvent(), fake.transport)).toMatchObject({ ok: false, retryable: false, needsReauth: true });
    expect(fake.calls).toHaveLength(0);
  });

  it('asks to link again on 401, gives up on 403 and 422 without asking, and retries on 429, server errors and dropped connections', async () => {
    const fake = fakeTransport();
    const push = () => screviConnector.push(CRED, MATCH, highlightEvent(), fake.transport);
    fake.on('/api/crosspoint/clippings', 401, { error: 'Invalid API key' });
    expect(await push()).toMatchObject({ ok: false, retryable: false, needsReauth: true });
    fake.on('/api/crosspoint/clippings', 403, { error: 'subscription_expired', message: 'Your account is in read-only mode. Subscribe to add new content.' });
    const forbidden = await push();
    expect(forbidden).toMatchObject({ ok: false, retryable: false, error: expect.stringContaining('read-only mode') });
    expect(forbidden).not.toHaveProperty('needsReauth');
    fake.on('/api/crosspoint/clippings', 422, { error: 'books[0].clippings[0].text is empty', code: 'invalid_request' });
    expect(await push()).toMatchObject({ ok: false, retryable: false, error: expect.stringContaining('text is empty') });
    fake.on('/api/crosspoint/clippings', 429, { error: 'Rate limit exceeded.' });
    expect(await push()).toMatchObject({ ok: false, retryable: true });
    fake.on('/api/crosspoint/clippings', 503, 'down');
    expect(await push()).toMatchObject({ ok: false, retryable: true });
    const dropped: HttpTransport = async () => { throw new Error('socket hang up'); };
    expect(await screviConnector.push(CRED, MATCH, highlightEvent(), dropped)).toMatchObject({ ok: false, retryable: true, error: 'socket hang up' });
  });

  it('reports a book that sits in the Screvi trash instead of calling it delivered', async () => {
    const fake = fakeTransport();
    fake.on('/api/crosspoint/clippings', 200, {
      results: [{ document: DOC, source_id: null, matched_by: null, new_highlights: 0 }],
      new_highlights: 0, new_sources: 0, skipped_deleted_books: [{ document: DOC, title: 'Piranesi', author: 'Susanna Clarke' }],
    });
    expect(await screviConnector.push(CRED, MATCH, highlightEvent(), fake.transport)).toMatchObject({
      ok: false, retryable: false, error: expect.stringContaining('trash'),
    });
  });
});

async function linkScrevi(fake: ReturnType<typeof fakeTransport>) {
  const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
  const { headers } = await registerUser(app);
  fake.on('/api/device-pairing/start', 201, STARTED);
  const begin = await app.request('/api/v1/connectors/screvi/link/begin', { method: 'POST', headers });
  const started = await begin.json();
  fake.on('/api/device-pairing/poll', 200, { status: 'approved', api_key: CRED.key });
  fake.on('/api/crosspoint/status', 200, { connected: true, can_write: true });
  const poll = await app.request('/api/v1/connectors/screvi/link/poll', { method: 'POST', headers, body: JSON.stringify({ device_code: started.device_code }) });
  return { app, db, headers, started, linked: (await poll.json()).linked as boolean };
}

const clippingCalls = (fake: ReturnType<typeof fakeTransport>) => fake.calls.filter((c) => c.url.endsWith('/api/crosspoint/clippings'));
const putClipping = (app: ReturnType<typeof makeTestApp>['app'], headers: Record<string, string>, item: Record<string, unknown>) =>
  app.request(`/api/v1/clippings/${DOC}`, { method: 'PUT', headers, body: JSON.stringify({ items: [item] }) });
const CLIPPING = { id: 'c0ffee0011223344', spine: 1, start_offset: 5, end_offset: 15, text: 'A clipping', chapter: 'One', created_at: 1_764_000_000 };

describe('screvi connector (end to end)', () => {
  it('links by pairing code, then delivers a clipping with the title the device sent', async () => {
    const fake = fakeTransport();
    const { app, db, headers, started, linked } = await linkScrevi(fake);
    expect(started.user_code).toBe('BCDF-GH23');
    expect(linked).toBe(true);
    const list = await (await app.request('/api/v1/connectors', { headers })).json();
    expect(list.connectors.find((c: { id: string }) => c.id === 'screvi')).toMatchObject({ linked: true, status: 'ok', account: 'Screvi' });

    fake.on('/api/crosspoint/clippings', 200, ACCEPTED);
    await app.request('/syncs/progress', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        document: DOC, progress: '/body/p[2]', percentage: 0.5, device_id: 'd1',
        metadata: { title: 'Piranesi', authors: 'Susanna Clarke', filename: 'Susanna Clarke - Piranesi.epub' },
      }),
    });
    expect((await putClipping(app, headers, CLIPPING)).status).toBe(200);
    await drainQueue(db, fake.transport, 10);

    // Progress is not Screvi's to carry: only the clipping went out.
    const sent = clippingCalls(fake);
    expect(sent).toHaveLength(1);
    expect(sent[0].headers?.['x-api-key']).toBe(CRED.key);
    expect(body(sent[0])).toEqual({
      books: [{
        document: DOC,
        title: 'Piranesi',
        author: 'Susanna Clarke',
        filename: 'Susanna Clarke - Piranesi.epub',
        clippings: [{ text: 'A clipping', chapter: 'One', created_at: 1_764_000_000, spine: 1, start_offset: 5, end_offset: 15 }],
      }],
    });
    expect(fake.calls.every((c) => c.url.startsWith(API))).toBe(true);
  });

  it('sends a book with no metadata under its filename-less document id only once it has a name', async () => {
    const fake = fakeTransport();
    const { app, db, headers } = await linkScrevi(fake);
    fake.on('/api/crosspoint/clippings', 200, ACCEPTED);
    await putClipping(app, headers, CLIPPING);
    await drainQueue(db, fake.transport, 10);
    expect(clippingCalls(fake)).toHaveLength(0);
    expect(db.prepare("SELECT status, last_error FROM connector_queue WHERE connector_id = 'screvi'").get())
      .toMatchObject({ status: 'pending', last_error: expect.stringContaining('title') });
  });

  it('sends delivered clippings to the new account when the link is replaced', async () => {
    const fake = fakeTransport();
    const { app, db, headers } = await linkScrevi(fake);
    fake.on('/api/crosspoint/clippings', 200, ACCEPTED);
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.2, device_id: 'd1', metadata: { title: 'Piranesi', authors: 'Susanna Clarke' } }),
    });
    await putClipping(app, headers, CLIPPING);
    await drainQueue(db, fake.transport, 10);
    expect(clippingCalls(fake)).toHaveLength(1);

    const begin = await app.request('/api/v1/connectors/screvi/link/begin', { method: 'POST', headers });
    const { device_code } = await begin.json();
    fake.on('/api/device-pairing/poll', 200, { status: 'approved', api_key: 'sk_live_other' });
    const poll = await app.request('/api/v1/connectors/screvi/link/poll', { method: 'POST', headers, body: JSON.stringify({ device_code }) });
    expect((await poll.json()).linked).toBe(true);

    expect((await app.request('/api/v1/connectors/screvi/sync', { method: 'POST', headers })).status).toBe(200);
    await drainQueue(db, fake.transport, 10);
    const sent = clippingCalls(fake);
    expect(sent).toHaveLength(2);
    expect(sent[1].headers?.['x-api-key']).toBe('sk_live_other');
    expect(body(sent[1]).books[0].clippings[0].text).toBe('A clipping');
  });

  it('names a queued clipping from the book it was merged into', async () => {
    const fake = fakeTransport();
    const { app, db, headers } = await linkScrevi(fake);
    fake.on('/api/crosspoint/clippings', 200, ACCEPTED);
    await putClipping(app, headers, CLIPPING);
    await drainQueue(db, fake.transport, 10);
    expect(clippingCalls(fake)).toHaveLength(0);

    const titled = 'b'.repeat(32);
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: titled, progress: 'p', percentage: 0.2, device_id: 'd1', metadata: { title: 'Piranesi', authors: 'Susanna Clarke' } }),
    });
    const { userId } = db.prepare('SELECT user_id AS userId FROM connector_accounts WHERE connector_id = ?').get('screvi') as { userId: number };
    mergeDocuments(db, userId, DOC, titled, 1_764_000_100);
    db.prepare("UPDATE connector_queue SET next_try_at = 0 WHERE connector_id = 'screvi'").run();
    await drainQueue(db, fake.transport, 10);
    const sent = clippingCalls(fake);
    expect(sent).toHaveLength(1);
    expect(body(sent[0]).books[0]).toMatchObject({ title: 'Piranesi', author: 'Susanna Clarke' });
  });

  it('sends a clipping again on Sync now once its book is back from the Screvi trash', async () => {
    const fake = fakeTransport();
    const { app, db, headers } = await linkScrevi(fake);
    fake.on('/api/crosspoint/clippings', 200, { ...ACCEPTED, new_highlights: 0, skipped_deleted_books: [{ document: DOC, title: 'Piranesi', author: null }] });
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.2, device_id: 'd1', metadata: { title: 'Piranesi', authors: 'Susanna Clarke' } }),
    });
    await putClipping(app, headers, CLIPPING);
    await drainQueue(db, fake.transport, 10);
    expect(db.prepare("SELECT status, last_error FROM connector_queue WHERE connector_id = 'screvi'").get())
      .toMatchObject({ status: 'dead', last_error: expect.stringContaining('trash') });

    fake.on('/api/crosspoint/clippings', 200, ACCEPTED);
    expect((await app.request('/api/v1/connectors/screvi/sync', { method: 'POST', headers })).status).toBe(200);
    await drainQueue(db, fake.transport, 10);
    expect(clippingCalls(fake)).toHaveLength(2);
    expect(db.prepare("SELECT status FROM connector_queue WHERE connector_id = 'screvi'").get()).toMatchObject({ status: 'done' });
  });

  it('asks for a new link when Screvi no longer accepts the key', async () => {
    const fake = fakeTransport();
    const { app, db, headers } = await linkScrevi(fake);
    fake.on('/api/crosspoint/clippings', 401, { error: 'Invalid API key' });
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: 'p', percentage: 0.2, device_id: 'd1', metadata: { title: 'Piranesi' } }),
    });
    await putClipping(app, headers, CLIPPING);
    await drainQueue(db, fake.transport, 10);
    expect(db.prepare("SELECT status FROM connector_accounts WHERE connector_id = 'screvi'").get()).toMatchObject({ status: 'needs_reauth' });
  });

  it('does not store a link whose key Screvi refuses', async () => {
    const fake = fakeTransport();
    const { app } = makeTestApp({}, { connectorTransport: fake.transport });
    const { headers } = await registerUser(app);
    fake.on('/api/device-pairing/start', 201, STARTED);
    const begin = await app.request('/api/v1/connectors/screvi/link/begin', { method: 'POST', headers });
    const { device_code } = await begin.json();
    fake.on('/api/device-pairing/poll', 200, { status: 'approved', api_key: CRED.key });
    fake.on('/api/crosspoint/status', 401, {});
    const poll = await app.request('/api/v1/connectors/screvi/link/poll', { method: 'POST', headers, body: JSON.stringify({ device_code }) });
    expect(poll.status).toBe(400);
    const list = await (await app.request('/api/v1/connectors', { headers })).json();
    expect(list.connectors.find((c: { id: string }) => c.id === 'screvi').linked).toBe(false);
  });
});
