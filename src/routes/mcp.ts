import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppEnv } from '../auth/middleware.js';

/**
 * A read-only Model Context Protocol server (Streamable HTTP, JSON responses only) at /api/v1/mcp.
 * It signs in with the sync login headers, like a reader, and each tool calls the /api/v1 routes
 * with those headers, so it adds no queries or rules of its own.
 */

// One message per request: 2025-03-26 required JSON-RPC batches, later versions dropped them.
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18'];

type Json = Record<string, unknown>;
type Api = (path: string) => Promise<Json | null>;
interface ProgressItem {
  document: string; title: string | null; author: string | null; filename: string | null;
  status: string; percentage: number | null; timestamp: number; device: string | null;
  page_count: number | null; genres: string[]; series: string | null; series_position: number | null;
  user_rating: number | null; aliases: string[];
}

class ToolError extends Error {}

const STATUSES = ['reading', 'paused', 'finished', 'dnf'];
const iso = (s: number | null | undefined) => (s ? new Date(s * 1000).toISOString() : null);
const titleOf = (b: ProgressItem) => b.title ?? b.filename;
const summary = (b: ProgressItem) => ({
  document: b.document,
  title: titleOf(b),
  author: b.author,
  status: b.status,
  percent: b.percentage == null ? null : Math.round(b.percentage * 1000) / 10,
  user_rating: b.user_rating,
  last_read_at: iso(b.timestamp),
});

/** The whole library, newest progress first. */
async function library(api: Api): Promise<ProgressItem[]> {
  const all: ProgressItem[] = [];
  let cursor: string | null = null;
  do {
    const page = await api(`/progress?limit=500&include_history=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (!page) throw new ToolError('The library could not be read.');
    all.push(...(page.items as ProgressItem[]));
    cursor = page.next as string | null;
  } while (cursor);
  return all;
}

/** Books for a document id, an exact title, or text in the title or author. */
function findBooks(all: ProgressItem[], query: string): ProgressItem[] {
  const byId = all.filter((b) => b.document === query || b.aliases?.includes(query));
  if (byId.length) return byId;
  const q = query.toLowerCase();
  const exact = all.filter((b) => titleOf(b)?.toLowerCase() === q);
  return exact.length ? exact : all.filter((b) => [b.title, b.author, b.filename].some((v) => v?.toLowerCase().includes(q)));
}

const str = (args: Json, key: string): string | undefined => {
  const v = args[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > 200) throw new ToolError(`${key} must be a string of at most 200 characters.`);
  return v.trim();
};
const int = (args: Json, key: string, fallback: number, max: number): number => {
  const v = args[key] ?? fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) throw new ToolError(`${key} must be a whole number from 0 to ${max}.`);
  return v;
};

const PAGING = { limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 }, offset: { type: 'integer', minimum: 0, default: 0 } };

function page<T>(items: T[], args: Json) {
  const limit = Math.max(1, int(args, 'limit', 20, 50));
  const offset = int(args, 'offset', 0, 100_000);
  return { items: items.slice(offset, offset + limit), total: items.length, next_offset: offset + limit < items.length ? offset + limit : null };
}

interface Tool {
  description: string;
  inputSchema: Json;
  run: (api: Api, args: Json) => Promise<Json>;
}

const TOOLS: Record<string, Tool> = {
  list_books: {
    description: 'List the library with reading progress and the user\'s own rating (up to 5 stars, null if not rated), most recently read first. Filter by status ("reading" for current books, "dnf" for did not finish) or by text in the title or author.',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', enum: STATUSES }, query: { type: 'string' }, ...PAGING },
      additionalProperties: false,
    },
    run: async (api, args) => {
      const status = str(args, 'status');
      if (status && !STATUSES.includes(status)) throw new ToolError(`status must be one of: ${STATUSES.join(', ')}.`);
      const query = str(args, 'query');
      let books = await library(api);
      if (status) books = books.filter((b) => b.status === status);
      const q = query?.toLowerCase();
      if (q) books = books.filter((b) => [b.title, b.author, b.filename].some((v) => v?.toLowerCase().includes(q)));
      const { items, ...rest } = page(books, args);
      return { books: items.map(summary), ...rest };
    },
  },

  get_book: {
    description: 'One book with its details, progress, reading dates and the user\'s own rating. Give a title, an author or a document id. When several books match, the candidates are returned instead.',
    inputSchema: {
      type: 'object',
      properties: { book: { type: 'string', description: 'Title, author or document id' } },
      required: ['book'],
      additionalProperties: false,
    },
    run: async (api, args) => {
      const query = str(args, 'book');
      if (!query) throw new ToolError('book is required.');
      const matches = findBooks(await library(api), query);
      if (matches.length === 0) return { found: false, message: `No book matches "${query}".` };
      if (matches.length > 1) {
        return {
          found: false,
          message: 'Several books match. Ask again with the exact title or a document id.',
          candidates: matches.slice(0, 10).map((m) => ({ ...summary(m), filename: m.filename })),
        };
      }
      const b = matches[0];
      const [about, activity] = await Promise.all([
        api(`/documents/${encodeURIComponent(b.document)}/about`),
        api(`/stats/books/${encodeURIComponent(b.document)}/activity`),
      ]);
      return {
        found: true,
        book: {
          ...summary(b),
          description: about?.description ?? null,
          page_count: b.page_count,
          genres: b.genres,
          series: b.series,
          series_position: b.series_position,
          started_at: iso(activity?.started_at as number | undefined),
          finished_at: iso(activity?.finished_at as number | undefined),
          pages_read: activity?.pages_read ?? null,
        },
      };
    },
  },

  search_highlights: {
    description: 'Search highlights and their notes, in one book or the whole library, newest first. Covers the newest 5000 highlights.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text in the highlight, its note or its chapter' },
        book: { type: 'string', description: 'Title, author or document id' },
        ...PAGING,
      },
      additionalProperties: false,
    },
    run: async (api, args) => {
      const query = str(args, 'query')?.toLowerCase();
      const book = str(args, 'book');
      const all = await library(api);
      const byDocument = new Map<string, ProgressItem>();
      for (const b of all) for (const d of [b.document, ...(b.aliases ?? [])]) byDocument.set(d, b);
      const wanted = book ? new Set(findBooks(all, book)) : null;
      if (wanted?.size === 0) return { highlights: [], total: 0, next_offset: null, message: `No book matches "${book}".` };
      const res = await api('/clippings');
      if (!res) throw new ToolError('Highlights could not be read.');
      const clippings = res.items as { document: string; text: string; note: string | null; chapter: string | null; created_at: number }[];
      const hits = clippings.filter((h) => {
        const b = byDocument.get(h.document);
        if (wanted && (!b || !wanted.has(b))) return false;
        return !query || [h.text, h.note, h.chapter].some((v) => v?.toLowerCase().includes(query));
      });
      const { items, ...rest } = page(hits, args);
      return {
        highlights: items.map((h) => {
          const b = byDocument.get(h.document);
          return { text: h.text, note: h.note ?? null, chapter: h.chapter ?? null, book: b ? titleOf(b) : null, author: b?.author ?? null, created_at: iso(h.created_at) };
        }),
        ...rest,
      };
    },
  },

  get_reading_stats: {
    description: 'Reading totals over the whole history, as on the Stats page: reading days, pages, books finished (all time and this year), current and longest streak, and reading time (all time, today, last 7 days). Whether finished CrossPaper newspaper editions count as finished books follows the account setting.',
    inputSchema: {
      type: 'object',
      properties: { utc_offset_minutes: { type: 'integer', minimum: -720, maximum: 840, description: 'The user\'s UTC offset, e.g. 60 for UTC+1. Decides what today and this year are. UTC without it.' } },
      additionalProperties: false,
    },
    run: async (api, args) => {
      const offset = args.utc_offset_minutes ?? 0;
      if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < -720 || offset > 840) throw new ToolError('utc_offset_minutes must be a whole number from -720 to 840.');
      // The API takes the offset as JavaScript's getTimezoneOffset() gives it: minutes behind UTC.
      const o = await api(`/stats/overview?days=1&tz=${-offset}`);
      if (!o) throw new ToolError('Statistics are not available right now.');
      return {
        reading_days: o.reading_days,
        pages_read: o.pages_read,
        books_finished: o.books_finished,
        books_finished_this_year: o.finished_this_year,
        current_streak_days: o.current_streak,
        longest_streak_days: o.longest_streak,
        reading_seconds: o.seconds,
        reading_seconds_today: o.today_seconds,
        reading_seconds_last_7_days: o.week_seconds,
      };
    },
  },
};

const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const toolText = (out: Json, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(out) }],
  structuredContent: out,
  ...(isError ? { isError: true } : {}),
});

/** POST /mcp under /api/v1, behind its auth: one JSON-RPC message per request, answered with JSON. */
export function mcpRoutes(v1: Hono<AppEnv>, version: string): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // No server-to-client stream: Streamable HTTP clients take 405 to mean that.
  app.on(['GET', 'DELETE'], '/mcp', (c) => c.body(null, 405, { Allow: 'POST' }));

  app.post('/mcp', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    // Sync login headers only: a browser session cookie must not let another site call this.
    const user = c.req.header('x-auth-user');
    const key = c.req.header('x-auth-key');
    if (!user || !key) return c.json({ message: 'Send the sync login as x-auth-user and x-auth-key headers.' }, 401);

    let msg: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Json };
    try { msg = await c.req.json(); } catch { return c.json(rpcError(null, -32700, 'Parse error'), 400); }
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return c.json(rpcError(null, -32600, 'Invalid request'), 400);
    if (typeof msg.method !== 'string') return c.json(rpcError(msg.id ?? null, -32600, 'Invalid request'), 400);
    // A notification such as notifications/initialized: nothing to answer.
    if (msg.id === undefined) return c.body(null, 202);
    const id = msg.id;
    const params = (msg.params ?? {}) as Json;

    switch (msg.method) {
      case 'initialize': {
        const asked = params.protocolVersion as string;
        return c.json(rpcResult(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'crosspoint-sync', version },
        }));
      }
      case 'ping':
        return c.json(rpcResult(id, {}));
      case 'tools/list':
        return c.json(rpcResult(id, {
          tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: true } })),
        }));
      case 'tools/call': {
        const name = params.name as string;
        const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
        if (!tool) return c.json(rpcError(id, -32602, `Unknown tool: ${String(name)}`));
        const api: Api = async (path) => {
          const res = await v1.request(path, { headers: { 'x-auth-user': user, 'x-auth-key': key } });
          return res.ok ? ((await res.json()) as Json) : null;
        };
        try {
          const args = params.arguments ?? {};
          if (typeof args !== 'object' || Array.isArray(args)) throw new ToolError('arguments must be an object.');
          return c.json(rpcResult(id, toolText(await tool.run(api, args as Json))));
        } catch (e) {
          if (e instanceof ToolError) return c.json(rpcResult(id, toolText({ error: e.message }, true)));
          console.error(JSON.stringify({ msg: 'mcp tool failed', tool: name, error: (e as Error).name }));
          return c.json(rpcResult(id, toolText({ error: 'The tool failed on the server.' }, true)));
        }
      }
      default:
        return c.json(rpcError(id, -32601, `Method not found: ${msg.method}`));
    }
  });

  return app;
}
