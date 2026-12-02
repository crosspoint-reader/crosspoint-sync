import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { makeTestApp, registerUser } from './helpers.js';
import { recordCrossPaperDelivery } from '../src/models/crosspaper-attribution.js';
import { buildEpub, issueTitle, type AttributedIssueArticle } from '../src/models/newspaper.js';

const prose = 'A long and distinctive passage about the harbour, its tides, and the people who work there. '.repeat(5);
const page = (title: string) => `<html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>${prose}</p></article></body></html>`;
const hashFromReader = (bytes: Buffer) => {
  const md5 = createHash('md5');
  for (const offset of [0, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864, 268435456, 1073741824]) {
    if (offset < bytes.length) md5.update(bytes.subarray(offset, offset + 1024));
  }
  return md5.digest('hex');
};

describe('CrossPaper delivery attribution', () => {
  it('prunes delivery snapshots older than 14 days when serving a new edition', () => {
    const { db } = makeTestApp();
    const userId = 1;
    const paper: AttributedIssueArticle = { sourceKey: 'article:1', sourceKind: 'article', feed: 'Saved',
      title: 'One', section: 'Saved', byline: '', url: 'https://example.test/one', content: `<p>${prose}</p>` };
    db.prepare('INSERT INTO users(id,username,key_hash,created_at) VALUES(?,?,?,0)').run(userId, 'test', 'hash');
    recordCrossPaperDelivery(db, userId, '2026-11-01', `${issueTitle('2026-11-01')}.epub`, buildEpub('2026-11-01', [paper]), [paper], 1);
    recordCrossPaperDelivery(db, userId, '2026-12-01', `${issueTitle('2026-12-01')}.epub`, buildEpub('2026-12-01', [paper]), [paper], 15 * 86400 + 2);
    expect(db.prepare('SELECT COUNT(*) AS n FROM crosspaper_deliveries').get()!.n).toBe(1);
    db.close();
  });
  it('records the exact delivered EPUB under both reader document IDs', async () => {
    const { app, db } = makeTestApp({}, { connectorTransport: async () => ({ status: 200, text: async () => page('Harbour watch') }) });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/newspaper/articles', { method: 'POST', headers, body: JSON.stringify({ url: 'https://example.test/harbour' }) });
    const res = await app.request('/api/v1/newspaper/issue/today.epub', { headers });
    expect(res.status).toBe(200);
    const epub = Buffer.from(await res.arrayBuffer());
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='crosspaper_deliveries'").get()?.name).toBe('crosspaper_deliveries');
    const row = db.prepare('SELECT binary_document, filename_document, articles FROM crosspaper_deliveries').get()!;
    expect(row.binary_document).toBe(hashFromReader(epub));
    const filename = res.headers.get('content-disposition')!.match(/filename="([^"]+)"/)![1];
    expect(row.filename_document).toBe(createHash('md5').update(filename).digest('hex'));
    expect(JSON.parse(inflateSync(row.articles as Buffer).toString())).toEqual([
      expect.objectContaining({ title: 'Harbour watch', feed: 'Saved', kind: 'article', text: expect.stringContaining('distinctive passage') }),
    ]);
    db.close();
  });

  it('retains delivered article text after its feed is removed', async () => {
    const feed = '<rss><channel><title>Harbour Journal</title><item><title>Harbour watch</title><link>https://example.test/harbour</link><description>Summary</description></item></channel></rss>';
    const { app, db } = makeTestApp({}, { connectorTransport: async (url) => ({ status: 200, text: async () => url.endsWith('/feed') ? feed : page('Harbour watch') }) });
    const { headers } = await registerUser(app);
    await app.request('/api/v1/newspaper/feeds', { method: 'POST', headers, body: JSON.stringify({ url: 'https://example.test/feed' }) });
    expect((await app.request('/api/v1/newspaper/issue/today.epub', { headers })).status).toBe(200);
    const feedId = db.prepare('SELECT id FROM news_feeds').get()!.id;
    await app.request(`/api/v1/newspaper/feeds/${feedId}`, { method: 'DELETE', headers });
    expect(db.prepare('SELECT COUNT(*) AS n FROM news_articles').get()!.n).toBe(0);
    const row = db.prepare('SELECT articles FROM crosspaper_deliveries').get()!;
    expect(JSON.parse(inflateSync(row.articles as Buffer).toString())).toEqual([
      expect.objectContaining({ title: 'Harbour watch', feed: 'Harbour Journal', text: expect.stringContaining('distinctive passage') }),
    ]);
    db.close();
  });
});
