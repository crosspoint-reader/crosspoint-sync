import { describe, expect, it, vi } from 'vitest';
import { binaryDocumentId, filenameDocumentId, recordCrossPaperDelivery } from '../src/models/crosspaper-attribution.js';
import { buildEpub, issueTitle, type AttributedIssueArticle } from '../src/models/newspaper.js';
import { makeTestApp, registerUser } from './helpers.js';
import { mergeDocuments } from '../src/models/merge.js';
import { backfillCrossPaperAttribution } from '../src/routes/kosync.js';

const date = '2026-12-01';
const filename = `${issueTitle(date)}.epub`;
const quote = 'The harbour crew watched the northern tide rise above the stone pier while the fishing boats returned to shore.';
const article = (sourceKey = 'article:1', title = 'Harbour watch'): AttributedIssueArticle => ({
  sourceKey, sourceKind: 'article', feed: 'Harbour Journal', title, section: 'Harbour Journal', byline: 'A. Writer',
  url: 'https://journal.test/harbour', content: `<p>Before dawn, ${quote} Later, the bells rang for everyone.</p>`,
});
const clip = (text = quote) => ({ id: 'source-clip', spine: 1, start_page: 0, end_page: 0, pages: 1,
  start_word: 0, end_word: 18, words: 19, chapter: 'Harbour watch', text, created_at: 1764547200 });

async function setup(articles = [article()]) {
  const { app, db } = makeTestApp();
  const { headers } = await registerUser(app);
  const epub = buildEpub(date, articles);
  const userId = db.prepare('SELECT id FROM users').get()!.id as number;
  recordCrossPaperDelivery(db, userId, date, filename, epub, articles, Math.floor(Date.now() / 1000));
  const put = (document: string, item = clip()) => app.request(`/api/v1/clippings/${document}`, {
    method: 'PUT', headers, body: JSON.stringify({ items: [item] }),
  });
  const get = async (document: string) => (await (await app.request(`/api/v1/clippings/${document}`, { headers })).json()).items[0];
  return { app, db, headers, epub, put, get, binary: binaryDocumentId(epub), filenameHash: filenameDocumentId(filename) };
}

describe('CrossPaper clipping source matching', () => {
  it('credits a unique passage from a delivered binary EPUB and exposes it in both clipping APIs', async () => {
    const s = await setup();
    expect((await s.put(s.binary)).status).toBe(200);
    expect((await s.get(s.binary)).source).toEqual({ kind: 'article', title: 'Harbour watch', feed: 'Harbour Journal', url: 'https://journal.test/harbour' });
    const hub = await (await s.app.request('/api/v1/clippings', { headers: s.headers })).json();
    expect(hub.items[0].source).toEqual((await s.get(s.binary)).source);
    const reader = await (await s.app.request(`/api/v1/clippings/${s.binary}?format=reader`, { headers: s.headers })).json();
    expect(reader.items[0]).not.toHaveProperty('source');
    s.db.close();
  });

  it('leaves an ordinary book unchanged even when its quote matches a delivered article', async () => {
    const s = await setup();
    const book = 'b'.repeat(32);
    await s.put(book);
    expect(await s.get(book)).not.toHaveProperty('source');
    const hub = await (await s.app.request('/api/v1/clippings', { headers: s.headers })).json();
    expect(hub.items[0]).not.toHaveProperty('source');
    s.db.close();
  });

  it('defers filename matching until CrossPaper document metadata arrives', async () => {
    const s = await setup();
    await s.put(s.filenameHash);
    const before = await s.get(s.filenameHash);
    expect(before).not.toHaveProperty('source');
    const metadata = await s.app.request('/api/v1/documents', { method: 'PUT', headers: s.headers, body: JSON.stringify({ items: [{
      document: s.filenameHash, filename, title: issueTitle(date), authors: 'CrossPoint', filesize: s.epub.length,
    }] }) });
    expect(metadata.status).toBe(200);
    expect((await s.get(s.filenameHash)).source).toEqual({ kind: 'article', title: 'Harbour watch', feed: 'Harbour Journal', url: 'https://journal.test/harbour' });
    const delta = await (await s.app.request(`/api/v1/clippings/${s.filenameHash}?cursor=${before.revision}`, { headers: s.headers })).json();
    expect(delta.items[0].source?.title).toBe('Harbour watch');
    const timed = await (await s.app.request(`/api/v1/clippings/${s.filenameHash}?since=${before.updated_at}`, { headers: s.headers })).json();
    expect(timed.items[0].source?.title).toBe('Harbour watch');
    await s.put(s.filenameHash, { ...clip(), note: 'Edited note' } as ReturnType<typeof clip>);
    expect((await s.get(s.filenameHash)).updated_at).toBeGreaterThan(delta.items[0].updated_at);
    s.db.close();
  });

  it('stamps deferred attribution after the book-wide legacy cursor', async () => {
    const s = await setup();
    const second = Math.floor(Date.now() / 1000);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(second * 1000));
    try {
      await s.app.request(`/api/v1/clippings/${s.filenameHash}`, {
        method: 'PUT', headers: s.headers, body: JSON.stringify({ items: [
          clip(), { ...clip('Unrelated first passage'), id: 'other-1' },
          { ...clip('Unrelated second passage'), id: 'other-2' },
        ] }),
      });
      const before = await (await s.app.request(`/api/v1/clippings/${s.filenameHash}?since=0`, { headers: s.headers })).json();
      expect(before.items).toHaveLength(3);
      vi.setSystemTime(new Date((second + 1) * 1000));
      const metadata = await s.app.request('/api/v1/documents', { method: 'PUT', headers: s.headers, body: JSON.stringify({ items: [{
        document: s.filenameHash, filename, title: issueTitle(date), authors: 'CrossPoint', filesize: s.epub.length,
      }] }) });
      expect(metadata.status).toBe(200);
      const delta = await (await s.app.request(`/api/v1/clippings/${s.filenameHash}?since=${before.until}`, { headers: s.headers })).json();
      expect(delta.items).toMatchObject([{ id: 'source-clip', source: { title: 'Harbour watch' } }]);
    } finally {
      vi.useRealTimers();
      s.db.close();
    }
  });

  it('credits a reader copy renamed from metadata even when its EPUB bytes changed', async () => {
    const s = await setup();
    const transformedDocument = 'f'.repeat(32);
    await s.put(transformedDocument);
    expect(await s.get(transformedDocument)).not.toHaveProperty('source');
    const metadata = await s.app.request('/api/v1/documents', { method: 'PUT', headers: s.headers, body: JSON.stringify({ items: [{
      document: transformedDocument, filename: `${issueTitle(date)} - CrossPoint.epub`,
      title: issueTitle(date), authors: 'CrossPoint',
    }] }) });
    expect(metadata.status).toBe(200);
    expect((await s.get(transformedDocument)).source).toMatchObject({ feed: 'Harbour Journal', title: 'Harbour watch' });
    s.db.close();
  });

  it('matches a shortened EPUB navigation label on a transformed reader copy', async () => {
    const headline = 'Wolff criticizes potential Cadillac F1 sale at reported $3 billion valuation';
    const s = await setup([article('article:1', headline)]);
    const transformedDocument = 'f'.repeat(32);
    await s.put(transformedDocument, { ...clip(), chapter: 'Wolff criticizes potential…' });
    await s.app.request('/api/v1/documents', { method: 'PUT', headers: s.headers, body: JSON.stringify({ items: [{
      document: transformedDocument, filename: `${issueTitle(date)} - CrossPoint.epub`,
      title: issueTitle(date), authors: 'CrossPoint',
    }] }) });
    expect((await s.get(transformedDocument)).source?.title).toBe(headline);
    s.db.close();
  });

  it('recovers a previously synced clipping from a renamed reader copy on startup', async () => {
    const s = await setup();
    const transformedDocument = 'f'.repeat(32);
    await s.put(transformedDocument);
    const userId = s.db.prepare('SELECT id FROM users').get()!.id as number;
    s.db.prepare('INSERT INTO documents(user_id,document,title,author,filename,updated_at) VALUES(?,?,?,?,?,0)')
      .run(userId, transformedDocument, issueTitle(date), 'CrossPoint', `${issueTitle(date)} - CrossPoint.epub`);
    backfillCrossPaperAttribution(s.db);
    expect((await s.get(transformedDocument)).source?.feed).toBe('Harbour Journal');
    s.db.close();
  });

  it('does not credit an unrelated book with the same passage and position', async () => {
    const s = await setup();
    const otherDocument = 'e'.repeat(32);
    await s.put(otherDocument);
    await s.app.request('/api/v1/documents', { method: 'PUT', headers: s.headers, body: JSON.stringify({ items: [{
      document: otherDocument, filename: 'Harbour anthology.epub', title: 'Harbour anthology', authors: 'A. Writer',
    }] }) });
    expect(await s.get(otherDocument)).not.toHaveProperty('source');
    s.db.close();
  });

  it('does not credit a filename collision with different book metadata', async () => {
    const s = await setup();
    await s.put(s.filenameHash);
    await s.app.request('/api/v1/documents', { method: 'PUT', headers: s.headers, body: JSON.stringify({ items: [{
      document: s.filenameHash, filename, title: 'Another book', authors: 'Another author', filesize: s.epub.length,
    }] }) });
    expect(await s.get(s.filenameHash)).not.toHaveProperty('source');
    s.db.close();
  });

  it('falls back for a quote found in two distinct articles', async () => {
    const s = await setup([article('article:1'), article('article:2', 'Second report')]);
    await s.put(s.binary);
    expect(await s.get(s.binary)).not.toHaveProperty('source');
    s.db.close();
  });

  it('falls back when the same filename was delivered with the quote in different articles', async () => {
    const s = await setup([article('article:1')]);
    const later = [{ ...article('article:2'), byline: 'B. Writer' }];
    recordCrossPaperDelivery(s.db, s.db.prepare('SELECT id FROM users').get()!.id as number,
      date, filename, buildEpub(date, later), later, Math.floor(Date.now() / 1000));
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM crosspaper_deliveries').get()!.n).toBe(2);
    await s.app.request('/api/v1/documents', { method: 'PUT', headers: s.headers, body: JSON.stringify({ items: [{
      document: s.filenameHash, filename, title: issueTitle(date), authors: 'CrossPoint', filesize: s.epub.length,
    }] }) });
    await s.put(s.filenameHash);
    expect(await s.get(s.filenameHash)).not.toHaveProperty('source');
    s.db.close();
  });

  it('checks quote ambiguity before using chapter or spine corroboration', async () => {
    const s = await setup([article('article:1')]);
    const later = [{ ...article('article:3', 'Unrelated lead'), content: '<p>A different story with no shared passage.</p>' },
      { ...article('article:2', 'Updated report'), byline: 'B. Writer' }];
    recordCrossPaperDelivery(s.db, s.db.prepare('SELECT id FROM users').get()!.id as number,
      date, filename, buildEpub(date, later), later, Math.floor(Date.now() / 1000));
    await s.app.request('/api/v1/documents', { method: 'PUT', headers: s.headers, body: JSON.stringify({ items: [{
      document: s.filenameHash, filename, title: issueTitle(date), authors: 'CrossPoint', filesize: s.epub.length,
    }] }) });
    await s.put(s.filenameHash);
    expect(await s.get(s.filenameHash)).not.toHaveProperty('source');
    s.db.close();
  });

  it('does not reuse source details when identical EPUB bytes were delivered for different article URLs', async () => {
    const s = await setup([article('article:1')]);
    const later = [{ ...article('article:2'), url: 'https://other.test/harbour' }];
    const sameBytes = buildEpub(date, later);
    expect(sameBytes.equals(s.epub)).toBe(true);
    recordCrossPaperDelivery(s.db, s.db.prepare('SELECT id FROM users').get()!.id as number,
      date, filename, sameBytes, later, Math.floor(Date.now() / 1000));
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM crosspaper_deliveries').get()!.n).toBe(2);
    await s.put(s.binary);
    expect(await s.get(s.binary)).not.toHaveProperty('source');
    s.db.close();
  });

  it('falls back when one article ID has conflicting URLs across identical EPUB deliveries', async () => {
    const s = await setup([article('article:1')]);
    const later = [{ ...article('article:1'), url: 'https://other.test/harbour' }];
    recordCrossPaperDelivery(s.db, s.db.prepare('SELECT id FROM users').get()!.id as number,
      date, filename, buildEpub(date, later), later, Math.floor(Date.now() / 1000));
    await s.put(s.binary);
    expect(await s.get(s.binary)).not.toHaveProperty('source');
    s.db.close();
  });

  it('preserves verified source when identical clippings from two CrossPaper document hashes are merged', async () => {
    const s = await setup();
    await s.put(s.binary);
    const userId = s.db.prepare('SELECT id FROM users').get()!.id as number;
    s.db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,0)')
      .run(userId, s.binary, issueTitle(date), 'CrossPoint');
    s.db.prepare('INSERT INTO clippings(user_id,document,id,text,updated_at) VALUES(?,?,?,?,1)')
      .run(userId, s.filenameHash, 'source-clip', quote);
    const before = await s.get(s.filenameHash);
    mergeDocuments(s.db, userId, s.binary, s.filenameHash, Math.floor(Date.now() / 1000));
    expect((await s.get(s.filenameHash)).source?.title).toBe('Harbour watch');
    const delta = await (await s.app.request(`/api/v1/clippings/${s.filenameHash}?cursor=${before.revision}`, { headers: s.headers })).json();
    expect(delta.items[0].source?.title).toBe('Harbour watch');
    s.db.close();
  });

  it('pages every credited clipping after a merge', async () => {
    const s = await setup();
    await s.put(s.binary);
    const userId = s.db.prepare('SELECT id FROM users').get()!.id as number;
    s.db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,0)')
      .run(userId, s.binary, issueTitle(date), 'CrossPoint');
    const sourced = s.db.prepare('SELECT source_document,source_json FROM clippings WHERE user_id=? AND document=? AND id=?')
      .get(userId, s.binary, 'source-clip') as { source_document: string; source_json: string };
    s.db.prepare('INSERT INTO clippings(user_id,document,id,text,source_document,source_json,updated_at) VALUES(?,?,?,?,?,?,1)')
      .run(userId, s.binary, 'source-clip-2', quote, sourced.source_document, sourced.source_json);
    for (const id of ['source-clip', 'source-clip-2']) {
      s.db.prepare('INSERT INTO clippings(user_id,document,id,text,updated_at) VALUES(?,?,?,?,1)')
        .run(userId, s.filenameHash, id, quote);
    }
    const now = Math.floor(Date.now() / 1000);
    s.db.prepare('UPDATE clippings SET updated_at = ? WHERE user_id = ? AND document = ? AND id = ?')
      .run(now + 2, userId, s.filenameHash, 'source-clip-2');
    const before = await (await s.app.request(`/api/v1/clippings/${s.filenameHash}?since=0`, { headers: s.headers })).json();
    mergeDocuments(s.db, userId, s.binary, s.filenameHash, now + 1);
    const legacyDelta = await (await s.app.request(`/api/v1/clippings/${s.filenameHash}?since=${before.until}`, { headers: s.headers })).json();
    expect(legacyDelta.items.map((item: { id: string }) => item.id).sort()).toEqual(['source-clip', 'source-clip-2']);
    const first = await (await s.app.request(`/api/v1/clippings/${s.filenameHash}?cursor=0&limit=1`, { headers: s.headers })).json();
    expect(first.items).toHaveLength(1);
    expect(first.items[0].source?.feed).toBe('Harbour Journal');
    expect(first.more).toBe(true);
    const second = await (await s.app.request(`/api/v1/clippings/${s.filenameHash}?cursor=${first.cursor}&limit=1`, { headers: s.headers })).json();
    expect(second.items).toHaveLength(1);
    expect(second.items[0].id).not.toBe(first.items[0].id);
    expect(second.items[0].source?.feed).toBe('Harbour Journal');
    expect(second.items[0].revision).toBeGreaterThan(first.items[0].revision);
    s.db.close();
  });

  it('does not transfer source across a merge into an ordinary book', async () => {
    const s = await setup();
    await s.put(s.binary);
    const userId = s.db.prepare('SELECT id FROM users').get()!.id as number;
    const ordinary = 'd'.repeat(32);
    s.db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,0)')
      .run(userId, ordinary, 'Other book', 'Other author');
    s.db.prepare('INSERT INTO clippings(user_id,document,id,text,updated_at) VALUES(?,?,?,?,1)')
      .run(userId, ordinary, 'source-clip', quote);
    mergeDocuments(s.db, userId, s.binary, ordinary, Math.floor(Date.now() / 1000));
    expect(await s.get(ordinary)).not.toHaveProperty('source');
    s.db.close();
  });

  it('does not transfer source across a conflicting clipping ID with different text', async () => {
    const s = await setup();
    await s.put(s.binary);
    const userId = s.db.prepare('SELECT id FROM users').get()!.id as number;
    s.db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,0)')
      .run(userId, s.binary, issueTitle(date), 'CrossPoint');
    s.db.prepare('INSERT INTO clippings(user_id,document,id,text,updated_at) VALUES(?,?,?,?,1)')
      .run(userId, s.filenameHash, 'source-clip', 'A different quote');
    mergeDocuments(s.db, userId, s.binary, s.filenameHash, Math.floor(Date.now() / 1000));
    expect(await s.get(s.filenameHash)).not.toHaveProperty('source');
    s.db.close();
  });

  it('matches a passage crossing paragraph boundaries and Unicode spacing', async () => {
    const first = 'The harbour crew watched the northern tide rise above the stone pier';
    const second = 'while the fishing boats returned safely to shore before the morning bell';
    const s = await setup([{ ...article(), content: `<p>${first}</p><p>${second}</p>` }]);
    await s.put(s.binary, clip(`${first}  ${second}`));
    expect((await s.get(s.binary)).source?.feed).toBe('Harbour Journal');
    s.db.close();
  });

  it('credits a uniquely matched Kagi summary to Kagi News and its category', async () => {
    const kagi: AttributedIssueArticle = { ...article('kagi:2026-12-01:0', 'Morning briefing'),
      sourceKind: 'kagi', feed: 'Kagi News', category: 'Technology', section: 'Technology', url: 'https://kagi.com/news' };
    const s = await setup([kagi]);
    await s.put(s.binary, clip());
    expect((await s.get(s.binary)).source).toMatchObject({ kind: 'kagi', feed: 'Kagi News', category: 'Technology' });
    s.db.close();
  });

  it('falls back for a short quote and after the 14-day matching window', async () => {
    const s = await setup();
    await s.put(s.binary, clip('The harbour crew watched'));
    expect(await s.get(s.binary)).not.toHaveProperty('source');
    s.db.prepare('UPDATE crosspaper_deliveries SET delivered_at = ?').run(Math.floor(Date.now() / 1000) - 15 * 86400);
    await s.put(s.binary);
    expect(await s.get(s.binary)).not.toHaveProperty('source');
    s.db.close();
  });

  it('removes temporary snapshots when account data is wiped', async () => {
    const s = await setup();
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM crosspaper_deliveries').get()!.n).toBe(1);
    expect((await s.app.request('/api/v1/account/data', { method: 'DELETE', headers: s.headers })).status).toBe(200);
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM crosspaper_deliveries').get()!.n).toBe(0);
    s.db.close();
  });

  it('keeps a verified source for metadata edits and clears it when the text changes', async () => {
    const s = await setup();
    await s.put(s.binary);
    await s.put(s.binary, { ...clip(), note: 'my note' } as ReturnType<typeof clip>);
    expect((await s.get(s.binary)).source?.title).toBe('Harbour watch');
    await s.put(s.binary, clip('A completely different passage that does not occur in the edition.'));
    expect(await s.get(s.binary)).not.toHaveProperty('source');
    s.db.close();
  });
});
