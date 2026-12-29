import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { Hono, type Context } from 'hono';
import { withTransaction, type DB } from '../db/db.js';
import type { Config } from '../config.js';
import { keyVerifier, type AppEnv } from '../auth/middleware.js';
import type { HttpTransport } from '../connectors/types.js';
import { escapeXml } from '../connectors/kindle-fiona.js';
import { decryptSecret, encryptSecret, secretsEnabled } from '../crypto/secrets.js';
import { readCapped } from '../models/library.js';
import { nowSeconds } from '../models/sync.js';
import { CREDENTIAL_HTTPS_REQUIRED, credentialRequestIsSecure } from './v1/connectors.js';

/**
 * CrossPoint OPDS, which each user turns on for their account: their OPDS catalogs become one
 * list on the account, which the app browses directly on every device and a reader browses
 * here as one catalog. GET /opds (HTTP Basic, the sync username and
 * password) lists the catalogs saved on the account; each is fetched through this server
 * with its own saved login, so a reader keeps one address and one login.
 *
 * Every link in a fetched feed is pointed back here, books and covers included: readers
 * send their saved login to whatever a feed links, so a link left on another host would
 * hand it the sync password. A catalog's login only ever goes to the catalog's own address.
 */

const ACCEPT = 'application/atom+xml;profile=opds-catalog, application/atom+xml;q=0.9, application/xml;q=0.8, */*;q=0.5';
const UA = 'CrossPoint Sync (+https://github.com/crosspoint-reader/crosspoint-sync)';
const NAVIGATION = 'application/atom+xml;profile=opds-catalog;kind=navigation';
const MAX_SOURCES = 20;
const MAX_FEED_BYTES = 4 * 1024 * 1024;
// ponytail: only a declared length is checked; count the stream if hosted bandwidth is abused.
const MAX_BOOK_BYTES = 200 * 1024 * 1024;
const SEARCH_TERMS = /\{searchTerms\}|%7BsearchTerms%7D/gi;

interface Source {
  id: number;
  name: string;
  url: string;
  cred_enc: string | null;
}

/** A catalog's login, as the app's catalog list has it. */
type Auth = { kind: 'basic'; username: string; password: string } | { kind: 'bearer'; token: string };

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const validUrl = (url: string) => /^https?:\/\/[^/]/i.test(url) && URL.canParse(url);

/** A login from a request body: null for none, undefined when the body says nothing about it. */
function parseAuth(v: unknown): Auth | null | undefined {
  if (v === undefined) return undefined;
  const a = (v ?? {}) as Record<string, unknown>;
  const secret = (x: unknown) => (typeof x === 'string' ? x.slice(0, 2000) : '');
  if (a.kind === 'bearer' && secret(a.token)) return { kind: 'bearer', token: secret(a.token) };
  if (a.kind === 'basic' && (str(a.username, 200) || secret(a.password))) return { kind: 'basic', username: str(a.username, 200), password: secret(a.password) };
  return null;
}

const sameOrigin = (a: string, b: string) => new URL(a).origin === new URL(b).origin;

/** GET `target` for a catalog, following redirects by hand so its login never leaves its own address. */
async function get(http: HttpTransport, source: Pick<Source, 'url' | 'cred_enc'>, target: string, range?: string) {
  let url = target;
  for (let hop = 0; hop < 5; hop++) {
    const headers: Record<string, string> = { accept: ACCEPT, 'user-agent': UA };
    if (range) headers.range = range;
    if (source.cred_enc && sameOrigin(url, source.url)) {
      const auth = JSON.parse(decryptSecret(source.cred_enc)) as Auth;
      headers.authorization = auth.kind === 'bearer' ? `Bearer ${auth.token}` : `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`;
    }
    const res = await http(url, { method: 'GET', headers, redirect: 'manual' });
    const location = res.headers?.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {});
      url = new URL(location, url).href;
      if (!/^https?:/i.test(url)) throw new Error('Only http and https URLs are supported');
      continue;
    }
    return { res, url };
  }
  throw new Error('Too many redirects');
}

/** A catalog's link pointed at `proxy`; null for one that is not a web address. */
function through(href: string, base: string, proxy: string): string | null {
  if (!URL.canParse(href, base)) return null;
  const target = new URL(href, base);
  if (!/^https?:$/.test(target.protocol)) return null;
  // A search link keeps a placeholder the reader fills in; the catalog's own is filled in here.
  const search = href.search(SEARCH_TERMS) >= 0 ? 'q={searchTerms}&' : '';
  // Escaped twice, so an app that fills in every placeholder leaves this one to the server.
  return `${proxy}?${search}u=${encodeURIComponent(target.href.replace(SEARCH_TERMS, '%7BsearchTerms%7D'))}`;
}

/** An OPDS 2.0 feed with every link pointed at `proxy`. Its search link, a URI template such as `{?query}`, becomes an Atom one. */
const rewriteJson = (json: string, base: string, proxy: string) => JSON.stringify(JSON.parse(json, (key, value) => {
  if (key !== 'href' || typeof value !== 'string') return value;
  const href = value.replace(/\{([?&]?)([^}]*)\}/g, (_, op, names) => (names === 'searchTerms' ? '{searchTerms}' : names.split(',').includes('query') ? `${op && `${op}query=`}{searchTerms}` : ''));
  return through(href, base, proxy) ?? value;
}));

/** The title of an OPDS 2.0 feed; null when `json` is not one. */
function jsonTitle(json: string): string | null {
  try {
    const feed = JSON.parse(json);
    return feed?.metadata && [feed.navigation, feed.publications, feed.groups].some(Array.isArray) ? str(feed.metadata.title, 100) : null;
  } catch {
    return null;
  }
}

/** An Atom feed, or the description of a catalog's search, with every link pointed at `proxy`, and its title; null when `xml` is neither. */
export function rewriteFeed(xml: string, base: string, proxy: string): { xml: string; title: string; root: string } | null {
  const doc = new DOMParser({ onError: () => {} }).parseFromString(xml, 'text/xml');
  const root = doc.documentElement;
  const name = root && (root.localName ?? root.nodeName);
  if (name !== 'feed' && name !== 'OpenSearchDescription') return null;
  const all = Array.from(doc.getElementsByTagName('*'));
  for (const link of all) {
    const attribute = { link: 'href', Url: 'template' }[link.localName ?? link.nodeName];
    const href = attribute && link.getAttribute(attribute);
    if (!href) continue;
    const target = through(href, base, proxy);
    if (target) link.setAttribute(attribute, target);
  }
  const title = all.find((el) => el.parentNode === root && (el.localName ?? el.nodeName) === 'title')?.textContent?.trim() ?? '';
  return { xml: new XMLSerializer().serializeToString(doc), title, root: name };
}

export function opdsRoutes(db: DB, config: Config, http: HttpTransport): { api: Hono<AppEnv>; feeds: Hono<AppEnv> } {
  const root = `${config.basePath}/opds`;
  const sources = (userId: number) =>
    db.prepare('SELECT id, name, url, cred_enc FROM opds_sources WHERE user_id = ? ORDER BY position, id').all(userId) as unknown as Source[];
  const shown = (s: Source) => ({ id: s.id, name: s.name, url: s.url, login: s.cred_enc !== null });
  // With the logins, for the app: it fetches catalogs itself (one on the phone's own network
  // is out of this server's reach), so it needs what the user typed into it.
  const withAuth = (s: Source) => ({ ...shown(s), auth: s.cred_enc ? (JSON.parse(decryptSecret(s.cred_enc)) as Auth) : { kind: 'none' } });

  const enabled = (userId: number) => !!db.prepare('SELECT opds_enabled FROM users WHERE id = ?').get(userId)?.opds_enabled;
  const OFF = 'CrossPoint OPDS is off for this account. Turn it on in Settings.';

  // ---- Managing the list: /api/v1/opds (session cookie or device headers) ----
  const api = new Hono<AppEnv>();

  // Off (the default), the account holds no catalogs: the app keeps its own list on the device.
  api.put('/opds', async (c) => {
    const on = (await c.req.json().catch(() => null) as { enabled?: unknown } | null)?.enabled;
    if (typeof on !== 'boolean') return c.json({ message: 'Send { enabled: boolean }' }, 400);
    const userId = c.get('user').id;
    withTransaction(db, () => {
      db.prepare('UPDATE users SET opds_enabled = ? WHERE id = ?').run(on ? 1 : 0, userId);
      if (!on) db.prepare('DELETE FROM opds_sources WHERE user_id = ?').run(userId);
    });
    return c.json({ enabled: on });
  });

  api.get('/opds/sources', (c) => {
    const userId = c.get('user').id;
    return c.json({ enabled: enabled(userId), sources: sources(userId).map(c.req.query('auth') ? withAuth : shown) });
  });
  api.on(['PUT', 'POST'], '/opds/sources', async (c, next) => (enabled(c.get('user').id) ? next() : c.json({ message: OFF }, 409)));

  // The whole list at once, in order, as the app keeps it: known ids are updated in place (a
  // reader's saved /opds/{id} link keeps working), new entries added, the rest removed. Nothing
  // is fetched: the app already did, and may reach catalogs this server can't.
  api.put('/opds/sources', async (c) => {
    const body = await c.req.json().catch(() => null) as { sources?: unknown } | null;
    const fail = (message: string, status: 400 | 422 = 422) => c.json({ message }, status);
    if (!Array.isArray(body?.sources) || body.sources.length > MAX_SOURCES) return fail(`Send up to ${MAX_SOURCES} catalogs.`);
    const userId = c.get('user').id;
    const known = new Map(sources(userId).map((s) => [s.id, s]));
    const rows: { id: number | null; name: string; url: string; cred_enc: string | null }[] = [];
    for (const raw of body.sources as Record<string, unknown>[]) {
      const url = str(raw?.url, 2000);
      if (!validUrl(url)) return fail('Every catalog needs an address starting with http:// or https://.');
      const old = known.get(Number(raw.id));
      const auth = parseAuth(raw.auth);
      let cred_enc: string | null = null;
      if (auth) {
        if (!secretsEnabled()) return fail('This server has no TOKEN_ENC_KEY, so it cannot keep a catalog login.', 400);
        if (!credentialRequestIsSecure(c, config.trustProxy, config.allowHttpLocalhost)) return fail(CREDENTIAL_HTTPS_REQUIRED, 400);
        cred_enc = encryptSecret(JSON.stringify(auth));
      } else if (auth === undefined && old?.cred_enc && sameOrigin(old.url, url)) {
        cred_enc = old.cred_enc; // not mentioned: kept, unless the catalog moved to another address
      }
      rows.push({ id: old && !rows.some((r) => r.id === old.id) ? old.id : null, name: str(raw.name, 100) || new URL(url).host, url, cred_enc });
    }
    withTransaction(db, () => {
      const kept = rows.map((r) => r.id).filter((id) => id !== null);
      db.prepare(`DELETE FROM opds_sources WHERE user_id = ? AND id NOT IN (${kept.map(() => '?').join(',')})`).run(userId, ...kept);
      rows.forEach((r, position) => {
        if (r.id !== null) db.prepare('UPDATE opds_sources SET name = ?, url = ?, cred_enc = ?, position = ? WHERE id = ?').run(r.name, r.url, r.cred_enc, position, r.id);
        else db.prepare('INSERT INTO opds_sources (user_id, name, url, cred_enc, position, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(userId, r.name, r.url, r.cred_enc, position, nowSeconds());
      });
    });
    return c.json({ enabled: true, sources: sources(userId).map(withAuth) });
  });

  api.post('/opds/sources', async (c) => {
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    const url = str(body?.url, 2000);
    const auth = parseAuth(body?.auth ?? { kind: 'basic', username: body?.username, password: body?.password });
    const fail = (message: string, status: 400 | 422 = 422) => c.json({ message }, status);
    if (!validUrl(url)) return fail('Enter the catalog\'s address, starting with http:// or https://.');
    const userId = c.get('user').id;
    if (sources(userId).length >= MAX_SOURCES) return fail(`You can add up to ${MAX_SOURCES} catalogs.`);
    let cred_enc: string | null = null;
    if (auth) {
      if (!secretsEnabled()) return fail('This server has no TOKEN_ENC_KEY, so it cannot keep a catalog login. Catalogs without a login still work.', 400);
      if (!credentialRequestIsSecure(c, config.trustProxy, config.allowHttpLocalhost)) return fail(CREDENTIAL_HTTPS_REQUIRED, 400);
      cred_enc = encryptSecret(JSON.stringify(auth));
    }
    // Asked once before saving: a wrong address or login is found now, not on the reader.
    let title: string;
    try {
      const { res, url: final } = await get(http, { url, cred_enc }, url);
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => {});
        return fail(cred_enc ? 'The catalog did not accept that username and password.' : 'That catalog needs a username and password.');
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        return fail(`That catalog answered ${res.status}.`);
      }
      const text = (await readCapped(res, MAX_FEED_BYTES))?.toString('utf8') ?? '';
      const feed = /json/i.test(res.headers?.get('content-type') ?? '') ? null : rewriteFeed(text, final, '');
      const found = feed?.root === 'feed' ? feed.title : jsonTitle(text);
      if (found === null) return fail('That address did not answer with an OPDS catalog.');
      title = found;
    } catch (error) {
      return fail((error as { code?: string }).code === 'EBLOCKED' || (error as Error).message === 'Address not allowed'
        ? "Couldn't reach that catalog. This server can't open addresses on a private network."
        : "Couldn't reach that catalog.");
    }
    const name = str(body?.name, 100) || title.slice(0, 100) || new URL(url).host;
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO opds_sources (user_id, name, url, cred_enc, position, created_at)
       VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM opds_sources WHERE user_id = ?), ?)`
    ).run(userId, name, url, cred_enc, userId, nowSeconds());
    return c.json(shown({ id: Number(lastInsertRowid), name, url, cred_enc }));
  });

  api.delete('/opds/sources/:id', (c) => {
    db.prepare('DELETE FROM opds_sources WHERE user_id = ? AND id = ?').run(c.get('user').id, Number(c.req.param('id')));
    return c.json({ ok: true });
  });

  // ---- The catalog itself: /opds (HTTP Basic, as readers send) ----
  const feeds = new Hono<AppEnv>();
  const verify = keyVerifier(db);
  const basicUser = (c: Context) => {
    const basic = /^Basic\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
    const [, user, key] = /^([^:]*):(.*)$/s.exec(basic ? Buffer.from(basic, 'base64').toString('utf8') : '') ?? [];
    return user && key ? verify(user, key) : null;
  };
  const challenge = (c: Context) => c.text('Sign in with your sync username and password.', 401, { 'WWW-Authenticate': 'Basic realm="CrossPoint Sync"' });

  feeds.get('/opds', (c) => {
    const user = basicUser(c);
    if (!user) return challenge(c);
    if (!enabled(user.id)) return c.text(OFF, 404);
    const updated = new Date().toISOString();
    const entry = (id: string, title: string, type: string, href: string) =>
      `<entry><id>urn:crosspoint:opds:${id}</id><title>${escapeXml(title)}</title><updated>${updated}</updated><link rel="subsection" type="${type}" href="${escapeXml(href)}"/></entry>`;
    return c.body(
      `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom"><id>urn:crosspoint:opds</id><title>CrossPoint Sync</title><updated>${updated}</updated><link rel="self" type="${NAVIGATION}" href="${root}"/><link rel="start" type="${NAVIGATION}" href="${root}"/>${
        sources(user.id).map((s) => entry(String(s.id), s.name, NAVIGATION, `${root}/${s.id}`)).join('')
      }${entry('crosspaper', 'CrossPaper', 'application/atom+xml;profile=opds-catalog;kind=acquisition', `${root}/crosspaper`)}</feed>`,
      200, { 'Content-Type': NAVIGATION, 'Cache-Control': 'no-store' });
  });

  // One catalog: its first page, or with ?u= any feed, book or cover it linked (?q= fills a search).
  feeds.get('/opds/:id{[0-9]+}', async (c) => {
    const user = basicUser(c);
    if (!user) return challenge(c);
    if (!enabled(user.id)) return c.text(OFF, 404);
    const source = sources(user.id).find((s) => s.id === Number(c.req.param('id')));
    if (!source) return c.text('This catalog is no longer on your account.', 404);
    const q = c.req.query('q');
    let target = c.req.query('u') ?? source.url;
    if (q !== undefined) target = target.replace(SEARCH_TERMS, encodeURIComponent(q));
    if (!/^https?:\/\//i.test(target) || !URL.canParse(target)) return c.text('Not a link from this catalog.', 400);
    try {
      const { res, url } = await get(http, source, target, c.req.header('range'));
      if (res.status !== 200 && res.status !== 206) {
        await res.body?.cancel().catch(() => {});
        return c.text(`${source.name} answered ${res.status}.`, 502);
      }
      const type = res.headers?.get('content-type') ?? '';
      if (/xml/i.test(type) && !/adept/i.test(type)) { // an ACSM is a book, not a feed
        const feed = rewriteFeed((await readCapped(res, MAX_FEED_BYTES))?.toString('utf8') ?? '', url, `${root}/${source.id}`);
        if (!feed) return c.text(`${source.name} sent a page that is not an OPDS feed.`, 502);
        return c.body(feed.xml, 200, { 'Content-Type': `${type.replace(/;\s*charset=[^;]*/i, '')};charset=utf-8`, 'Cache-Control': 'no-store' });
      }
      if (/json/i.test(type)) {
        const feed = rewriteJson((await readCapped(res, MAX_FEED_BYTES))?.toString('utf8') ?? '', url, `${root}/${source.id}`);
        return c.body(feed, 200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      }
      if (!config.opdsAllowPrivate && Number(res.headers?.get('content-length')) > MAX_BOOK_BYTES) {
        await res.body?.cancel().catch(() => {});
        return c.text('That file is too large to fetch through this server.', 413);
      }
      const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
      for (const name of ['content-type', 'content-length', 'content-disposition', 'content-range', 'accept-ranges']) {
        const value = res.headers?.get(name);
        if (value) headers[name] = value;
      }
      return new Response(res.body ?? await res.text(), { status: res.status, headers });
    } catch {
      return c.text(`Couldn't reach ${source.name}.`, 502);
    }
  });

  return { api, feeds };
}
