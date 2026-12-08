import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Hono } from 'hono';
import type { AppEnv } from '../src/auth/middleware.js';
import { makeTestApp, registerUser } from './helpers.js';

const BOOK_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BOOK_A2 = 'abababababababababababababababab';
const BOOK_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SECRET_QUOTE = 'A quote that must never reach the server log';

type Headers = Record<string, string>;

async function addBook(app: Hono<AppEnv>, headers: Headers, document: string, title: string, author: string, percentage: number) {
  const meta = await app.request('/api/v1/documents', {
    method: 'PUT', headers, body: JSON.stringify({ items: [{ document, title, authors: author }] }),
  });
  expect(meta.status).toBe(200);
  const res = await app.request('/api/v1/progress', {
    method: 'PUT', headers,
    body: JSON.stringify({ document, progress: '/body/p[1]', percentage, device: 'CrossPoint', device_id: 'DEV1' }),
  });
  expect(res.status).toBe(200);
}

async function addClipping(app: Hono<AppEnv>, headers: Headers, document: string, text: string) {
  const res = await app.request(`/api/v1/clippings/${document}`, {
    method: 'PUT', headers,
    body: JSON.stringify({ items: [{ id: `c${Math.random().toString(16).slice(2, 14)}`, spine: 1, chapter: 'Chapter 1', text, created_at: 1780000000 }] }),
  });
  expect(res.status).toBe(200);
}

async function newToken(app: Hono<AppEnv>, headers: Headers, scopes?: string[]) {
  const res = await app.request('/api/v1/mcp/tokens', { method: 'POST', headers, body: JSON.stringify({ name: 'Muse', scopes }) });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: number; token: string; scopes: string[] };
}

function rpc(app: Hono<AppEnv>, token: string | null, method: string, params?: unknown, path = '/mcp') {
  return app.request(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
}

async function call(app: Hono<AppEnv>, token: string, name: string, args: unknown = {}) {
  const res = await rpc(app, token, 'tools/call', { name, arguments: args });
  expect(res.status).toBe(200);
  const { result } = (await res.json()) as { result: { isError?: boolean; structuredContent: Record<string, any> } };
  return result;
}

async function setup() {
  const { app, db } = makeTestApp({ mcpEnabled: true });
  const alice = await registerUser(app);
  const bob = await registerUser(app);
  await addBook(app, alice.headers, BOOK_A, 'Foundryside', 'Robert Jackson Bennett', 0.42);
  await addBook(app, alice.headers, BOOK_A2, 'Shorefall', 'Robert Jackson Bennett', 1);
  await addClipping(app, alice.headers, BOOK_A, SECRET_QUOTE);
  await addBook(app, bob.headers, BOOK_B, 'Piranesi', 'Susanna Clarke', 0.1);
  await addClipping(app, bob.headers, BOOK_B, 'The beauty of the House is immeasurable');
  return { app, db, alice, bob };
}

afterEach(() => vi.restoreAllMocks());

describe('MCP endpoint', () => {
  it('does not exist unless MCP_ENABLED is set', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    expect((await rpc(app, 'x', 'ping')).status).toBe(404);
    expect((await app.request('/api/v1/mcp/tokens', { headers })).status).toBe(404);
  });

  it('refuses requests without a valid token, including the sync key', async () => {
    const { app, alice } = await setup();
    expect((await rpc(app, null, 'ping')).status).toBe(401);
    expect((await rpc(app, 'cps_wrong', 'ping')).status).toBe(401);
    const res = await rpc(app, alice.headers['x-auth-key'], 'ping');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/^Bearer/);
  });

  it('stores only a hash and stops working once revoked', async () => {
    const { app, db, alice } = await setup();
    const { id, token } = await newToken(app, alice.headers);
    const row = db.prepare('SELECT token_hash FROM mcp_tokens WHERE id = ?').get(id) as { token_hash: string };
    expect(row.token_hash).not.toContain(token);
    expect(JSON.stringify(db.prepare('SELECT * FROM mcp_tokens').all())).not.toContain(token);
    const list = await (await app.request('/api/v1/mcp/tokens', { headers: alice.headers })).json();
    expect(JSON.stringify(list)).not.toContain(token);
    expect((await rpc(app, token, 'ping')).status).toBe(200);
    expect((await app.request(`/api/v1/mcp/tokens/${id}`, { method: 'DELETE', headers: alice.headers })).status).toBe(200);
    expect((await rpc(app, token, 'ping')).status).toBe(401);
  });

  it("can't revoke another user's token", async () => {
    const { app, alice, bob } = await setup();
    const { id, token } = await newToken(app, alice.headers);
    expect((await app.request(`/api/v1/mcp/tokens/${id}`, { method: 'DELETE', headers: bob.headers })).status).toBe(404);
    expect((await rpc(app, token, 'ping')).status).toBe(200);
  });

  it('answers initialize and lists five read-only tools', async () => {
    const { app, alice } = await setup();
    const { token } = await newToken(app, alice.headers);
    const init = await (await rpc(app, token, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    })).json();
    expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'crosspoint-sync' } });
    const note = await app.request('/mcp', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(note.status).toBe(202);
    const { result } = await (await rpc(app, token, 'tools/list')).json();
    expect(result.tools.map((t: { name: string }) => t.name)).toEqual(
      ['list_books', 'get_currently_reading', 'get_book', 'search_highlights', 'get_reading_stats']
    );
  });

  it('names the missing scope', async () => {
    const { app, alice } = await setup();
    const { token } = await newToken(app, alice.headers, ['mcp:stats:read']);
    const result = await call(app, token, 'search_highlights');
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toContain('mcp:highlights:read');
    expect((await call(app, token, 'get_reading_stats')).isError).toBeUndefined();
  });

  it("keeps each user's books, highlights and stats apart", async () => {
    const { app, alice, bob } = await setup();
    const a = (await newToken(app, alice.headers)).token;
    const b = (await newToken(app, bob.headers)).token;

    const aBooks = (await call(app, a, 'list_books')).structuredContent.books;
    expect(aBooks.map((x: { title: string }) => x.title).sort()).toEqual(['Foundryside', 'Shorefall']);
    const bBooks = (await call(app, b, 'list_books')).structuredContent.books;
    expect(bBooks.map((x: { title: string }) => x.title)).toEqual(['Piranesi']);

    expect((await call(app, b, 'get_book', { book: 'Foundryside' })).structuredContent.found).toBe(false);
    expect((await call(app, b, 'get_book', { book: BOOK_A })).structuredContent.found).toBe(false);

    const aHits = (await call(app, a, 'search_highlights')).structuredContent;
    expect(aHits.highlights.map((h: { text: string }) => h.text)).toEqual([SECRET_QUOTE]);
    const bHits = (await call(app, b, 'search_highlights', { query: 'quote' })).structuredContent;
    expect(bHits.highlights).toEqual([]);

    const aStats = (await call(app, a, 'get_reading_stats', { range: '7d' })).structuredContent;
    const bStats = (await call(app, b, 'get_reading_stats', { range: '7d' })).structuredContent;
    expect(aStats.books_finished).toBe(1);
    expect(bStats.books_finished).toBe(0);
  });

  it('answers what am I reading, how far, and in which book I highlighted what', async () => {
    const { app, alice } = await setup();
    const { token } = await newToken(app, alice.headers);

    const reading = (await call(app, token, 'get_currently_reading')).structuredContent.books;
    expect(reading).toHaveLength(1);
    expect(reading[0]).toMatchObject({ title: 'Foundryside', percent: 42, status: 'reading' });

    const finished = (await call(app, token, 'list_books', { status: 'finished' })).structuredContent.books;
    expect(finished.map((x: { title: string }) => x.title)).toEqual(['Shorefall']);

    const ambiguous = (await call(app, token, 'get_book', { book: 'Bennett' })).structuredContent;
    expect(ambiguous.found).toBe(false);
    expect(ambiguous.candidates).toHaveLength(2);

    const book = (await call(app, token, 'get_book', { book: 'foundryside' })).structuredContent;
    expect(book).toMatchObject({ found: true, book: { title: 'Foundryside', author: 'Robert Jackson Bennett', percent: 42 } });

    const inBook = (await call(app, token, 'search_highlights', { book: 'Foundryside' })).structuredContent;
    expect(inBook.highlights[0]).toMatchObject({ text: SECRET_QUOTE, chapter: 'Chapter 1', book: { title: 'Foundryside' } });
    const elsewhere = (await call(app, token, 'search_highlights', { book: 'Shorefall' })).structuredContent;
    expect(elsewhere.total).toBe(0);

    const stats = (await call(app, token, 'get_reading_stats')).structuredContent;
    expect(stats).toMatchObject({ range: '30d', reading_days: 1, books_finished: 1 });
  });

  it('pages through the library without skipping or repeating a book', async () => {
    const { app, alice } = await setup();
    const { token } = await newToken(app, alice.headers);
    const first = (await call(app, token, 'list_books', { limit: 1 })).structuredContent;
    expect(first.books).toHaveLength(1);
    expect(first.next_cursor).toBeTruthy();
    const second = (await call(app, token, 'list_books', { limit: 1, cursor: first.next_cursor })).structuredContent;
    expect(second.books).toHaveLength(1);
    expect(second.next_cursor).toBeNull();
    expect(second.books[0].title).not.toBe(first.books[0].title);
    expect((await call(app, token, 'list_books', { cursor: 'nonsense' })).isError).toBe(true);
  });

  it('logs no highlight text or token', async () => {
    const lines: string[] = [];
    for (const level of ['log', 'warn', 'error', 'info'] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args.join(' ')); });
    }
    const { app, alice } = await setup();
    const { token } = await newToken(app, alice.headers);
    for (const name of ['list_books', 'get_currently_reading', 'search_highlights', 'get_reading_stats']) await call(app, token, name);
    await call(app, token, 'get_book', { book: 'Foundryside' });
    const log = lines.join('\n');
    expect(log).toContain('"tool":"search_highlights"');
    expect(log).not.toContain(SECRET_QUOTE);
    expect(log).not.toContain(token);
  });

  it('lives under the base path', async () => {
    const { app } = makeTestApp({ mcpEnabled: true, basePath: '/sync' });
    expect((await rpc(app, null, 'ping', undefined, '/sync/mcp')).status).toBe(401);
  });
});
