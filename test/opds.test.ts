import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fromEnv } from '../src/config.js';
import type { HttpTransport } from '../src/connectors/types.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { streamingGet } from '../src/safe-fetch.js';
import { makeTestApp, md5, registerUser } from './helpers.js';

const PASSWORD = 'correct horse battery staple';
const ATOM = 'application/atom+xml;profile=opds-catalog';
const feed = (title: string, inner: string) => `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>${title}</title>${inner}</feed>`;

type Page = { status?: number; type?: string; body?: string; location?: string };
/** A fake web: pages by URL, and every request made (with the login it carried). */
function web(pages: Record<string, Page>) {
  const seen: { url: string; authorization?: string }[] = [];
  const http: HttpTransport = async (url, init) => {
    seen.push({ url, authorization: init.headers?.authorization });
    const page = pages[url] ?? { status: 404 };
    const headers = new Headers({ 'content-type': page.type ?? ATOM });
    if (page.location) headers.set('location', page.location);
    return { status: page.status ?? 200, headers, text: async () => page.body ?? '', json: async () => ({}) };
  };
  return { http, seen };
}

const basic = (username: string) => ({ authorization: `Basic ${Buffer.from(`${username}:${PASSWORD}`).toString('base64')}` });
const add = (headers: Record<string, string>, body: object) => ({ method: 'POST', headers, body: JSON.stringify(body) });
const turn = (app: { request: (path: string, init: object) => Response | Promise<Response> }, headers: Record<string, string>, enabled: boolean, base = '') =>
  app.request(`${base}/api/v1/opds`, { method: 'PUT', headers, body: JSON.stringify({ enabled }) });

beforeEach(() => {
  process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
  resetEncryptionKeyCache();
});
afterEach(() => {
  delete process.env.TOKEN_ENC_KEY;
  resetEncryptionKeyCache();
});

describe('combined OPDS catalog', () => {
  const pages: Record<string, Page> = {
    'https://books.test/opds': {
      body: feed('Home Library', [
        '<link rel="search" type="application/atom+xml" href="/opds/search?query={searchTerms}"/>',
        '<link rel="next" type="application/atom+xml" href="?page=2"/>',
        '<entry><title>Dune</title>',
        '<link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/get/1.epub"/>',
        '<link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="https://cdn.test/dune.epub"/>',
        '<link rel="related" href="mailto:someone@books.test"/></entry>',
      ].join('')),
    },
    'https://books.test/opds/search?query=frank%20herbert': { body: feed('Results', '') },
    'https://books.test/get/1.epub': { type: 'application/epub+zip', body: 'EPUB' },
    'https://cdn.test/dune.epub': { type: 'application/epub+zip', body: 'CDN' },
    'https://free.test/': { body: feed('Free Books', '') },
    'https://moved.test/opds': { status: 302, location: 'https://elsewhere.test/opds' },
    'https://elsewhere.test/opds': { body: feed('Elsewhere', '') },
    'https://page.test/': { type: 'text/html', body: '<html></html>' },
  };

  it('lists the saved catalogs as one catalog, behind the sync login', async () => {
    const { http } = web(pages);
    const { app } = makeTestApp({}, { connectorTransport: http });
    const { username, headers } = await registerUser(app, PASSWORD);
    await turn(app, headers, true);

    const saved = await app.request('/api/v1/opds/sources', add(headers, { url: 'https://books.test/opds', username: 'me', password: 'secret' }));
    expect(await saved.json()).toEqual({ id: 1, name: 'Home Library', url: 'https://books.test/opds', login: true });
    await app.request('/api/v1/opds/sources', add(headers, { url: 'https://free.test/', name: 'Free & Easy' }));

    expect((await app.request('/opds')).status).toBe(401);
    expect((await app.request('/opds', { headers: { authorization: `Basic ${Buffer.from(`${username}:wrong`).toString('base64')}` } })).status).toBe(401);
    const root = await (await app.request('/opds', { headers: basic(username) })).text();
    expect(root).toContain('<title>Home Library</title>');
    expect(root).toContain('type="application/atom+xml;profile=opds-catalog;kind=navigation" href="/opds/1"');
    expect(root).toContain('<title>Free &amp; Easy</title>');
    expect(root).toContain('href="/opds/crosspaper"');

    await app.request('/api/v1/opds/sources/2', { method: 'DELETE', headers });
    const list = await (await app.request('/api/v1/opds/sources', { headers })).json() as { sources: unknown[] };
    expect(list.sources).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain('secret');
  });

  it('fetches a catalog with its saved login and points every link back at this server', async () => {
    const { http, seen } = web(pages);
    const { app } = makeTestApp({ basePath: '/reading' }, { connectorTransport: http });
    const username = 'based';
    const headers = { 'x-auth-user': username, 'x-auth-key': md5(PASSWORD), 'content-type': 'application/json' };
    await app.request('/reading/users/create', add(headers, { username, password: md5(PASSWORD) }));
    await turn(app, headers, true, '/reading');
    await app.request('/reading/api/v1/opds/sources', add(headers, { url: 'https://books.test/opds', username: 'me', password: 'secret' }));
    const login = `Basic ${Buffer.from('me:secret').toString('base64')}`;

    const xml = await (await app.request('/reading/opds/1', { headers: basic(username) })).text();
    const at = (url: string) => `href="/reading/opds/1?u=${encodeURIComponent(url)}"`;
    expect(xml).toContain(at('https://books.test/get/1.epub'));
    expect(xml).toContain(at('https://cdn.test/dune.epub'));
    expect(xml).toContain(at('https://books.test/opds?page=2'));
    expect(xml).toContain('href="mailto:someone@books.test"');
    expect(xml).not.toMatch(/href="(https?:)?\/\/|href="\/(?!reading\/opds\/1\?)/); // nothing a reader would fetch elsewhere
    const search = /href="([^"]*\{searchTerms\}[^"]*)"/.exec(xml)![1].replace(/&amp;/g, '&');

    // As the reader does: fill the placeholder, fetch with its own (sync) login.
    await app.request(search.replace('{searchTerms}', 'frank%20herbert'), { headers: basic(username) });
    expect(seen.at(-1)).toEqual({ url: 'https://books.test/opds/search?query=frank%20herbert', authorization: login });

    const book = await app.request(`/reading/opds/1?u=${encodeURIComponent('https://books.test/get/1.epub')}`, { headers: basic(username) });
    expect(book.headers.get('content-type')).toBe('application/epub+zip');
    expect(await book.text()).toBe('EPUB');
    expect(seen.at(-1)!.authorization).toBe(login);

    // Another host gets the request but never the catalog's login.
    const cdn = await app.request(`/reading/opds/1?u=${encodeURIComponent('https://cdn.test/dune.epub')}`, { headers: basic(username) });
    expect(await cdn.text()).toBe('CDN');
    expect(seen.at(-1)).toEqual({ url: 'https://cdn.test/dune.epub', authorization: undefined });

    expect((await app.request('/reading/opds/1?u=file:///etc/passwd', { headers: basic(username) })).status).toBe(400);
    expect((await app.request(`/reading/opds/1?u=${encodeURIComponent('https://books.test/missing')}`, { headers: basic(username) })).status).toBe(502);
  });

  it('passes on a search described in its own document, and big books where private catalogs are allowed', async () => {
    const osdd = '<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/"><Url type="application/atom+xml" template="/find?query={searchTerms}"/></OpenSearchDescription>';
    const { http, seen } = web({
      'https://books.test/opds': { body: feed('Home', '<link rel="search" type="application/opensearchdescription+xml" href="/osd"/>') },
      'https://books.test/osd': { type: 'application/opensearchdescription+xml', body: osdd },
      'https://books.test/find?query=Tom%20%26%20Jerry': { body: feed('Results', '') },
      'https://books.test/big.epub': { type: 'application/epub+zip', body: 'BIG' },
    });
    const big: HttpTransport = async (url, init) => {
      const res = await http(url, init);
      if (url.endsWith('big.epub')) (res.headers as Headers).set('content-length', String(300 * 1024 * 1024));
      return res;
    };
    for (const opdsAllowPrivate of [true, false]) {
      const { app } = makeTestApp({ opdsAllowPrivate }, { connectorTransport: big });
      const { username, headers } = await registerUser(app, PASSWORD);
      await turn(app, headers, true);
      await app.request('/api/v1/opds/sources', add(headers, { url: 'https://books.test/opds' }));
      const get = (url: string) => app.request(url, { headers: basic(username) });

      const xml = await (await get(`/opds/1?u=${encodeURIComponent('https://books.test/osd')}`)).text();
      expect((await app.request('/api/v1/opds/sources', add(headers, { url: 'https://books.test/osd' }))).status).toBe(422);
      const template = /template="([^"]*)"/.exec(xml)![1].replace(/&amp;/g, '&');
      // As the app does: every placeholder it can see is filled in.
      const found = await get(template.replaceAll('%7B', '{').replaceAll('%7D', '}').replaceAll('{searchTerms}', 'Tom+%26+Jerry'));
      expect(await found.text()).toContain('Results');
      expect(seen.at(-1)!.url).toBe('https://books.test/find?query=Tom%20%26%20Jerry');

      expect((await get(`/opds/1?u=${encodeURIComponent('https://books.test/big.epub')}`)).status).toBe(opdsAllowPrivate ? 200 : 413);
    }
  });

  it('points the links of an OPDS 2.0 catalog back at this server', async () => {
    const link = (href: string, rel?: string) => (rel ? { href, rel } : { href });
    const { http, seen } = web({
      'https://books.test/v2': { type: 'application/opds+json', body: JSON.stringify({
        metadata: { title: 'New Books' },
        links: [link('/v2/search{?query,page}', 'search'), link('v2?page=2', 'next'), link('mailto:me@books.test')],
        publications: [{ metadata: { title: 'Dune' }, images: [link('https://cdn.test/dune.jpg')], links: [link('/get/1.epub')] }],
      }) },
      'https://books.test/v2/search?query=dune': { type: 'application/opds+json', body: '{"metadata":{"title":"Results"}}' },
      'https://books.test/old': { type: 'application/opds+json', body: JSON.stringify({ links: [link('/find?q={searchTerms}', 'search')] }) },
      'https://books.test/loan.acsm': { type: 'application/vnd.adobe.adept+xml', body: '<fulfillmentToken/>' },
      'https://books.test/bad': { type: 'application/json', body: '{' },
    });
    const { app } = makeTestApp({}, { connectorTransport: http });
    const { username, headers } = await registerUser(app, PASSWORD);
    await turn(app, headers, true);
    expect(await (await app.request('/api/v1/opds/sources', add(headers, { url: 'https://books.test/v2' }))).json()).toMatchObject({ name: 'New Books' });
    for (const url of ['https://books.test/old', 'https://books.test/bad']) expect((await app.request('/api/v1/opds/sources', add(headers, { url }))).status).toBe(422);
    const root = (await (await app.request('/api/v1/opds/sources', { headers })).json() as { sources: { id: number }[] }).sources[0].id;
    const get = (url: string) => app.request(url, { headers: basic(username) });
    const at = (url: string) => `/opds/${root}?u=${encodeURIComponent(url)}`;

    const feed2 = await (await get(`/opds/${root}`)).json() as { links: { href: string }[]; publications: { images: object[]; links: object[] }[] };
    expect(feed2.links.slice(1)).toEqual([link(at('https://books.test/v2?page=2'), 'next'), link('mailto:me@books.test')]);
    expect(feed2.publications[0]).toMatchObject({ images: [link(at('https://cdn.test/dune.jpg'))], links: [link(at('https://books.test/get/1.epub'))] });
    expect(await (await get(feed2.links[0].href.replace('{searchTerms}', 'dune'))).text()).toContain('Results');
    expect(seen.at(-1)!.url).toBe('https://books.test/v2/search?query=dune');
    expect((await get(at('https://books.test/bad'))).status).toBe(502);
    expect(await (await get(at('https://books.test/old'))).text()).toContain('?q={searchTerms}&u=');
    // An ACSM is XML too, but a book: passed on as it is.
    expect(await (await get(at('https://books.test/loan.acsm'))).text()).toBe('<fulfillmentToken/>');
  });

  it('keeps a login off the host a catalog redirects to, and one user out of another\'s catalogs', async () => {
    const { http, seen } = web(pages);
    const { app } = makeTestApp({}, { connectorTransport: http });
    const owner = await registerUser(app, PASSWORD);
    const other = await registerUser(app, PASSWORD);
    await turn(app, owner.headers, true);
    await turn(app, other.headers, true);
    const saved = await app.request('/api/v1/opds/sources', add(owner.headers, { url: 'https://moved.test/opds', username: 'me', password: 'secret' }));
    expect(((await saved.json()) as { name: string }).name).toBe('Elsewhere');
    expect(seen.map((r) => !!r.authorization)).toEqual([true, false]);

    expect((await app.request('/opds/1', { headers: basic(other.username) })).status).toBe(404);
    expect(await (await app.request('/opds', { headers: basic(other.username) })).text()).not.toContain('Elsewhere');
  });

  it('keeps the app\'s whole list: order, logins, and ids a reader may have saved', async () => {
    const { http, seen } = web(pages);
    const { app } = makeTestApp({}, { connectorTransport: http });
    const { username, headers } = await registerUser(app, PASSWORD);
    await turn(app, headers, true);
    const put = (sources: object[]) => app.request('/api/v1/opds/sources', { method: 'PUT', headers, body: JSON.stringify({ sources }) });
    type Saved = { sources: { id: number; name: string; auth: object }[] };

    // Nothing is fetched on save: the app may reach catalogs this server can't.
    const first = await (await put([
      { id: 'a-phone-made-id', name: 'Home', url: 'https://books.test/opds', auth: { kind: 'bearer', token: 'tok' } },
      { name: '', url: 'https://free.test/', auth: { kind: 'none' } },
    ])).json() as Saved;
    expect(first.sources).toMatchObject([
      { id: 1, name: 'Home', login: true, auth: { kind: 'bearer', token: 'tok' } },
      { id: 2, name: 'free.test', login: false, auth: { kind: 'none' } },
    ]);
    expect(seen).toHaveLength(0);

    // Reordered, one renamed without repeating its login, one dropped, one new.
    const second = await (await put([
      { id: 2, name: 'Free', url: 'https://free.test/' },
      { id: 1, name: 'Home Library', url: 'https://books.test/opds' },
      { name: 'Elsewhere', url: 'https://elsewhere.test/opds' },
    ])).json() as Saved;
    expect(second.sources.map((s) => [s.id, s.name])).toEqual([[2, 'Free'], [1, 'Home Library'], [3, 'Elsewhere']]);
    expect(second.sources[1].auth).toEqual({ kind: 'bearer', token: 'tok' });
    const root = await (await app.request('/opds', { headers: basic(username) })).text();
    expect(root.indexOf('Free')).toBeLessThan(root.indexOf('Home Library'));

    await app.request('/opds/1', { headers: basic(username) });
    expect(seen.at(-1)).toEqual({ url: 'https://books.test/opds', authorization: 'Bearer tok' });

    // The plain list never carries a login; a catalog moved to another host loses its own.
    expect(JSON.stringify(await (await app.request('/api/v1/opds/sources', { headers })).json())).not.toContain('tok');
    const moved = await (await put([{ id: 1, name: 'Home', url: 'https://elsewhere.test/opds' }])).json() as Saved;
    expect(moved.sources).toMatchObject([{ id: 1, login: false }]);
    expect((await put([{ name: 'x', url: 'ftp://x' }])).status).toBe(422);

    expect((await (await put([])).json() as Saved).sources).toEqual([]);
  });

  it('refuses what is not a catalog, and a login it could not keep encrypted', async () => {
    const { http } = web(pages);
    const { app } = makeTestApp({}, { connectorTransport: http });
    const { headers } = await registerUser(app, PASSWORD);
    await turn(app, headers, true);
    for (const url of ['https://page.test/', 'https://gone.test/', 'ftp://books.test/', 'books']) {
      expect((await app.request('/api/v1/opds/sources', add(headers, { url }))).status).toBe(422);
    }
    delete process.env.TOKEN_ENC_KEY;
    resetEncryptionKeyCache();
    expect((await app.request('/api/v1/opds/sources', add(headers, { url: 'https://books.test/opds', username: 'me', password: 'secret' }))).status).toBe(400);
    expect((await app.request('/api/v1/opds/sources', add(headers, { url: 'https://free.test/' }))).status).toBe(200);
  });

  it('is off until the account turns it on, and holds nothing once turned off', async () => {
    const { http } = web(pages);
    const { app } = makeTestApp({}, { connectorTransport: http });
    const { username, headers } = await registerUser(app, PASSWORD);
    await turn(app, headers, false);
    const list = async () => (await app.request('/api/v1/opds/sources?auth=1', { headers })).json();

    expect(await list()).toEqual({ enabled: false, sources: [] });
    expect((await app.request('/opds', { headers: basic(username) })).status).toBe(404);
    expect((await app.request('/api/v1/opds/sources', add(headers, { url: 'https://free.test/' }))).status).toBe(409);
    expect((await app.request('/api/v1/opds/sources', { method: 'PUT', headers, body: JSON.stringify({ sources: [] }) })).status).toBe(409);
    // CrossPaper's own catalog does not depend on it.
    expect((await app.request('/opds/crosspaper', { headers: basic(username) })).status).toBe(200);

    expect(await (await turn(app, headers, true)).json()).toEqual({ enabled: true });
    await app.request('/api/v1/opds/sources', add(headers, { url: 'https://books.test/opds', username: 'me', password: 'secret' }));
    expect((await app.request('/opds/1', { headers: basic(username) })).status).toBe(200);

    await turn(app, headers, false);
    expect(await list()).toEqual({ enabled: false, sources: [] });
    expect((await app.request('/opds/1', { headers: basic(username) })).status).toBe(404);
    await turn(app, headers, true);
    expect(await list()).toEqual({ enabled: true, sources: [] });
  });

  it('does not fetch private addresses unless the server allows them', async () => {
    expect(fromEnv({}).opdsAllowPrivate).toBe(true);
    expect(fromEnv({ RAILWAY_ENVIRONMENT: 'production' }).opdsAllowPrivate).toBe(false);
    expect(fromEnv({ RAILWAY_ENVIRONMENT: 'production', OPDS_ALLOW_PRIVATE: 'true' }).opdsAllowPrivate).toBe(true);
    expect(fromEnv({ OPDS_ALLOW_PRIVATE: 'false' }).opdsAllowPrivate).toBe(false);
    const get = streamingGet(false);
    await expect(get('http://127.0.0.1:9/', { method: 'GET' })).rejects.toThrow('Address not allowed');
    await expect(get('http://localhost:9/', { method: 'GET' })).rejects.toThrow('Address not allowed');
    await expect(get('http://[::1]:9/', { method: 'GET' })).rejects.toThrow('Address not allowed');
    await expect(streamingGet(true)('http://127.0.0.1:9/', { method: 'GET' })).rejects.toThrow(/ECONNREFUSED/);
  });
});
