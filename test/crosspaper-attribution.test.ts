import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { makeTestApp, registerUser } from './helpers.js';
import { matchCrossPaperSource, recordCrossPaperDelivery } from '../src/models/crosspaper-attribution.js';
import { buildEpub, issueTitle, type AttributedIssueArticle } from '../src/models/newspaper.js';
import { crossPaperCoverPath, enrichSoon } from '../src/models/cover.js';
import { renderCover } from '../src/render/crosspaper-cover.js';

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
  it('does not let CrossPaper editions occupy ordinary-book enrichment slots', async () => {
    const { app, db } = makeTestApp();
    await registerUser(app);
    const userId = db.prepare('SELECT id FROM users').get()!.id as number;
    for (let day = 1; day <= 11; day++) {
      db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,?)')
        .run(userId, day.toString(16).padStart(32, '0'), `CrossPaper Dec ${day} 2026`, 'CrossPoint', 100 + day);
    }
    const ordinary = 'f'.repeat(32);
    db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,1)')
      .run(userId, ordinary, 'Dune', 'Frank Herbert');
    const asked: string[] = [];
    enrichSoon(db, userId, async (url) => {
      asked.push(String(url));
      return Response.json({ books: [], results: [], docs: [] });
    }, { METADATA_API_URL: 'https://meta.test' }, 10);
    await vi.waitFor(() => expect(db.prepare('SELECT hc_checked_at FROM documents WHERE document = ?')
      .get(ordinary)!.hc_checked_at).not.toBeNull());
    expect(asked.some((url) => url.startsWith('https://meta.test'))).toBe(true);
    db.close();
  });

  it('serves the generated EPUB cover for a CrossPaper edition', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const userId = db.prepare('SELECT id FROM users').get()!.id;
    const document = 'a'.repeat(32);
    db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,0)')
      .run(userId, document, 'CrossPaper Dec 1 2026', 'CrossPoint');
    const lookup = await app.request(`/api/v1/documents/${document}/cover`, { headers });
    expect(lookup.status).toBe(200);
    const path = (await lookup.json()).url;
    expect(path).toBe('/api/v1/library/covers/crosspaper-2026-12-01');
    const stored = db.prepare('SELECT cover_url, cover_checked_at FROM documents WHERE user_id = ? AND document = ?')
      .get(userId, document) as { cover_url: string | null; cover_checked_at: number | null };
    expect(stored.cover_url).toBe(path);
    expect(stored.cover_checked_at).toBeGreaterThan(0);
    const cached = db.prepare('SELECT content_type, data FROM library_covers WHERE id = ?')
      .get('crosspaper-2026-12-01') as { content_type: string; data: Uint8Array } | undefined;
    expect(cached?.content_type).toBe('image/jpeg');
    expect(Buffer.from(cached!.data)).toEqual(renderCover({ name: 'CrossPaper', date: '2026-12-01' }));
    expect((await app.request('/api/v1/library/covers/crosspaper-2026-12-02')).status).toBe(404);
    // A URL saved by the previous server version is allowed to fill the persistent cache once.
    db.prepare('DELETE FROM library_covers WHERE id = ?').run('crosspaper-2026-12-01');
    const cover = await app.request(path);
    expect(cover.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM library_covers WHERE id = ?').get('crosspaper-2026-12-01')!.n).toBe(1);
    expect(cover.headers.get('content-type')).toContain('image/jpeg');
    expect(Buffer.from(await cover.arrayBuffer())).toEqual(renderCover({ name: 'CrossPaper', date: '2026-12-01' }));
    expect(crossPaperCoverPath('CrossPaper Dec 1 2026', 'Someone Else')).toBeNull();
    expect(crossPaperCoverPath('A Regular Book', 'CrossPoint')).toBeNull();
    db.prepare('UPDATE documents SET cover_url = ?, cover_manual = 1 WHERE user_id = ? AND document = ?')
      .run('https://example.test/manual.jpg', userId, document);
    expect((await (await app.request(`/api/v1/documents/${document}/cover`, { headers })).json()).url)
      .toBe('https://example.test/manual.jpg');
    db.close();
  }, 15_000);

  it('limits a binary-hash match to the exact delivered edition', () => {
    const { db } = makeTestApp();
    db.prepare('INSERT INTO users(id,username,key_hash,created_at) VALUES(1,?,?,0)').run('test', 'hash');
    const first: AttributedIssueArticle = { sourceKey: 'article:1', sourceKind: 'article', feed: 'First Feed',
      title: 'First headline', section: 'First Feed', byline: '', content: `<p>${prose}</p>` };
    const second: AttributedIssueArticle = { ...first, sourceKey: 'article:2', feed: 'Second Feed',
      title: 'Second headline', section: 'Second Feed' };
    const filename = `${issueTitle('2026-12-01')}.epub`;
    const firstEpub = Buffer.from(buildEpub('2026-12-01', [first]));
    firstEpub[1024] ^= 1; // a distinct sampled reader hash for the earlier delivery
    recordCrossPaperDelivery(db, 1, '2026-12-01', filename, firstEpub, [first], 100);
    const epub = buildEpub('2026-12-01', [second]);
    recordCrossPaperDelivery(db, 1, '2026-12-01', filename, epub, [second], 100);
    const document = hashFromReader(epub);
    db.prepare('INSERT INTO documents(user_id,document,title,author,filename,updated_at) VALUES(?,?,?,?,?,0)')
      .run(1, document, issueTitle('2026-12-01'), 'CrossPoint', filename);
    expect(matchCrossPaperSource(db, 1, document, prose.slice(0, 85), '', 1, 100))
      .toMatchObject({ title: 'Second headline', feed: 'Second Feed' });
    db.close();
  });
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
