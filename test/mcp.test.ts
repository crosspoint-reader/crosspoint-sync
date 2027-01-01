import { describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import type { AppEnv } from '../src/auth/middleware.js';
import { makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';

const BOOK_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BOOK_A2 = 'abababababababababababababababab';
const BOOK_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

type Headers = Record<string, string>;

async function addBook(app: Hono<AppEnv>, headers: Headers, document: string, title: string, author: string, percentage: number) {
  expect((await app.request('/api/v1/documents', {
    method: 'PUT', headers, body: JSON.stringify({ items: [{ document, title, authors: author }] }),
  })).status).toBe(200);
  expect((await app.request('/api/v1/progress', {
    method: 'PUT', headers,
    body: JSON.stringify({ document, progress: '/body/p[1]', percentage, device: 'CrossPoint', device_id: 'DEV1' }),
  })).status).toBe(200);
}

async function addClipping(app: Hono<AppEnv>, headers: Headers, document: string, text: string) {
  expect((await app.request(`/api/v1/clippings/${document}`, {
    method: 'PUT', headers,
    body: JSON.stringify({ items: [{ id: `c${Math.random().toString(16).slice(2, 14)}`, spine: 1, chapter: 'Chapter 1', text, created_at: 1780000000 }] }),
  })).status).toBe(200);
}

const rpc = (app: Hono<AppEnv>, headers: Headers, method: string, params?: unknown) =>
  app.request('/api/v1/mcp', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });

async function call(app: Hono<AppEnv>, headers: Headers, name: string, args: unknown = {}) {
  const res = await rpc(app, headers, 'tools/call', { name, arguments: args });
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: { isError?: boolean; structuredContent: Record<string, any> } }).result;
}

async function setup() {
  const { app } = makeTestApp();
  const alice = await registerUser(app);
  const bob = await registerUser(app);
  await addBook(app, alice.headers, BOOK_A, 'Foundryside', 'Robert Jackson Bennett', 0.42);
  await addBook(app, alice.headers, BOOK_A2, 'Shorefall', 'Robert Jackson Bennett', 1);
  await addClipping(app, alice.headers, BOOK_A, 'Alice highlight');
  await addBook(app, bob.headers, BOOK_B, 'Piranesi', 'Susanna Clarke', 0.1);
  await addClipping(app, bob.headers, BOOK_B, 'Bob highlight');
  return { app, alice: alice.headers, bob: bob.headers };
}

describe('MCP endpoint', () => {
  it('needs the sync login headers', async () => {
    const { app, alice } = await setup();
    expect((await rpc(app, {}, 'ping')).status).toBe(401);
    expect((await rpc(app, { ...alice, 'x-auth-key': '0'.repeat(32) }, 'ping')).status).toBe(401);
    expect((await rpc(app, alice, 'ping')).status).toBe(200);
  });

  it('does not accept a browser session cookie alone', async () => {
    process.env.TOKEN_ENC_KEY = 'c'.repeat(64);
    resetEncryptionKeyCache();
    try {
      const { app, alice } = await setup();
      const { token } = (await (await app.request('/api/v1/account/recovery-token', { headers: alice })).json()) as { token: string };
      const login = await app.request('/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
      const cookie = /cp_session=[^;]+/.exec(login.headers.get('set-cookie') ?? '')![0];
      expect((await app.request('/api/v1/progress', { headers: { cookie } })).status).toBe(200);
      expect((await rpc(app, { cookie }, 'ping')).status).toBe(401);
    } finally {
      delete process.env.TOKEN_ENC_KEY;
      resetEncryptionKeyCache();
    }
  });

  it('answers GET with 405', async () => {
    const { app, alice } = await setup();
    expect((await app.request('/api/v1/mcp', { headers: alice })).status).toBe(405);
  });

  it('answers initialize and lists the read-only tools', async () => {
    const { app, alice } = await setup();
    const init = (await (await rpc(app, alice, 'initialize', { protocolVersion: '2025-06-18' })).json()) as any;
    expect(init.result.protocolVersion).toBe('2025-06-18');
    const list = (await (await rpc(app, alice, 'tools/list')).json()) as any;
    expect(list.result.tools.map((t: any) => t.name)).toEqual(['list_books', 'get_book', 'search_highlights', 'get_reading_stats']);
    expect(list.result.tools.every((t: any) => t.annotations.readOnlyHint)).toBe(true);
  });

  it('keeps two users apart', async () => {
    const { app, alice, bob } = await setup();
    const a = await call(app, alice, 'list_books');
    expect(a.structuredContent.books.map((b: any) => b.title).sort()).toEqual(['Foundryside', 'Shorefall']);
    const b = await call(app, bob, 'search_highlights');
    expect(b.structuredContent.highlights.map((h: any) => h.text)).toEqual(['Bob highlight']);
    expect((await call(app, bob, 'get_book', { book: 'Foundryside' })).structuredContent.found).toBe(false);
  });

  it('gives the rating of each book', async () => {
    const { app, alice } = await setup();
    expect((await app.request(`/api/v1/documents/${BOOK_A2}/rating`, { method: 'PUT', headers: alice, body: JSON.stringify({ rating: 4.5 }) })).status).toBe(200);
    const { books } = (await call(app, alice, 'list_books')).structuredContent;
    expect(Object.fromEntries(books.map((b: any) => [b.title, b.user_rating]))).toEqual({ Foundryside: null, Shorefall: 4.5 });
    expect((await call(app, alice, 'get_book', { book: 'Shorefall' })).structuredContent.book.user_rating).toBe(4.5);
  });

  it('filters, pages and finds books', async () => {
    const { app, alice } = await setup();
    const reading = await call(app, alice, 'list_books', { status: 'reading', limit: 1 });
    expect(reading.structuredContent.books.map((b: any) => b.title)).toEqual(['Foundryside']);
    const paged = await call(app, alice, 'list_books', { limit: 1 });
    expect(paged.structuredContent).toMatchObject({ total: 2, next_offset: 1 });
    const several = await call(app, alice, 'get_book', { book: 'Bennett' });
    expect(several.structuredContent.candidates).toHaveLength(2);
    const one = await call(app, alice, 'get_book', { book: 'foundryside' });
    expect(one.structuredContent.book).toMatchObject({ document: BOOK_A, percent: 42 });
    const hits = await call(app, alice, 'search_highlights', { book: 'Foundryside', query: 'alice' });
    expect(hits.structuredContent.highlights).toHaveLength(1);
  });

  it('returns reading stats', async () => {
    const { app, alice } = await setup();
    const stats = await call(app, alice, 'get_reading_stats', { utc_offset_minutes: 60 });
    expect(stats.isError).toBeUndefined();
    expect(stats.structuredContent).toMatchObject({ books_finished: 1, reading_days: 1 });
  });

  it('reports bad arguments as tool errors', async () => {
    const { app, alice } = await setup();
    expect((await call(app, alice, 'list_books', { status: 'nope' })).isError).toBe(true);
    expect((await call(app, alice, 'get_reading_stats', { utc_offset_minutes: 'Berlin' })).isError).toBe(true);
    const unknown = (await (await rpc(app, alice, 'tools/call', { name: 'delete_everything' })).json()) as any;
    expect(unknown.error.code).toBe(-32602);
  });

  it('filters the list by any text in the title, also when a title matches exactly', async () => {
    const { app, alice } = await setup();
    await addBook(app, alice, BOOK_B, 'Foundryside Two', 'Someone Else', 0.2);
    const hits = await call(app, alice, 'list_books', { query: 'foundryside' });
    expect(hits.structuredContent.books.map((b: any) => b.title).sort()).toEqual(['Foundryside', 'Foundryside Two']);
  });

  it('rejects a request whose method is not text, and offers no batch-era protocol', async () => {
    const { app, alice } = await setup();
    const res = await app.request('/api/v1/mcp', {
      method: 'POST',
      headers: { ...alice, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 42 }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe(-32600);
    const init = (await (await rpc(app, alice, 'initialize', { protocolVersion: '2025-03-26' })).json()) as any;
    expect(init.result.protocolVersion).toBe('2025-11-25');
  });
});
