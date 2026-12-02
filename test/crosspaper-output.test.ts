import { describe, expect, it } from 'vitest';
import { makeTestApp, registerUser } from './helpers.js';
import { fanOutHighlight, highlightFromRow } from '../src/connectors/fanout.js';
import { microblogClippingsContent, selectMicroblogClipping } from '../src/connectors/microblog-clippings.js';
import { postHighlight } from '../src/connectors/readwise.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { setConnectorOptions, upsertAccount } from '../src/connectors/store.js';
import { limitedCrossPaperCredit } from '../src/models/crosspaper-attribution.js';

const source = { kind: 'article', title: 'Harbour watch', feed: 'Harbour Journal' };
const row = { text: 'A passage', note: 'Personal note', created_at: 1, spine_index: 1,
  start_offset: null, end_offset: null, chapter_title: 'Harbour', source_json: JSON.stringify(source) };

describe('CrossPaper outbound clipping credit', () => {
  it('retains the CrossPaper marker in length-limited connector fields', () => {
    const long = { ...source, title: 'T'.repeat(300), feed: 'F'.repeat(200) };
    expect(limitedCrossPaperCredit(long, 500)).toHaveLength(500);
    expect(limitedCrossPaperCredit(long, 500)).toMatch(/ · via CrossPaper$/);
    expect(limitedCrossPaperCredit(source, 500)).toBe('Harbour watch — Harbour Journal · via CrossPaper');
  });
  it('updates a pending append-only highlight with delayed source credit without reposting a completed one', async () => {
    process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
    resetEncryptionKeyCache();
    const { app, db } = makeTestApp();
    try {
      await registerUser(app);
      const userId = db.prepare('SELECT id FROM users').get()!.id as number;
      const document = 'c'.repeat(32);
      const meta = { title: 'CrossPaper edition', author: 'CrossPoint' };
      db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,0)')
        .run(userId, document, meta.title, meta.author);
      upsertAccount(db, userId, 'hardcover', { token: 'test' }, null);
      setConnectorOptions(db, userId, 'hardcover', { highlights: true, privacy: 'private' });
      const plain = highlightFromRow({ ...row, source_json: null }, meta);
      const credited = highlightFromRow(row, meta);
      fanOutHighlight(db, userId, document, 'one', plain, 1);
      fanOutHighlight(db, userId, document, 'one', credited, 2, undefined, true);
      const queued = db.prepare("SELECT status,payload FROM connector_queue WHERE connector_id='hardcover' AND kind='highlight:one'").get()!;
      expect(JSON.parse(queued.payload as string).highlight.source).toEqual(source);
      db.prepare("UPDATE connector_queue SET status='done' WHERE connector_id='hardcover' AND kind='highlight:one'").run();
      fanOutHighlight(db, userId, document, 'one', plain, 3);
      expect(db.prepare("SELECT status FROM connector_queue WHERE connector_id='hardcover' AND kind='highlight:one'").get()!.status).toBe('done');
    } finally {
      db.close();
      delete process.env.TOKEN_ENC_KEY;
      resetEncryptionKeyCache();
    }
  });

  it('does not requeue an already published highlight when metadata arrives later', async () => {
    process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
    resetEncryptionKeyCache();
    const { app, db } = makeTestApp();
    try {
      await registerUser(app);
      const userId = db.prepare('SELECT id FROM users').get()!.id as number;
      const document = 'b'.repeat(32);
      db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,0)').run(userId, document, 'CrossPaper edition', 'CrossPoint');
      upsertAccount(db, userId, 'readwise', { token: 'test' }, null);
      const highlight = highlightFromRow(row, { title: 'CrossPaper edition', author: 'CrossPoint' });
      fanOutHighlight(db, userId, document, 'one', highlight, 1);
      expect(db.prepare("SELECT status FROM connector_queue WHERE kind='highlight:one'").get()!.status).toBe('pending');
      db.prepare("UPDATE connector_queue SET status='done' WHERE kind='highlight:one'").run();
      fanOutHighlight(db, userId, document, 'one', highlight, 2, undefined, true);
      expect(db.prepare("SELECT status FROM connector_queue WHERE kind='highlight:one'").get()!.status).toBe('done');
    } finally {
      db.close();
      delete process.env.TOKEN_ENC_KEY;
      resetEncryptionKeyCache();
    }
  });

  it('adds verified source to a highlight without changing ordinary books', () => {
    const meta = { title: 'CrossPaper Dec 1 2026', author: 'CrossPoint' };
    expect(highlightFromRow(row, meta)).toMatchObject({ source, title: meta.title, author: meta.author, note: 'Personal note' });
    const ordinary = highlightFromRow({ ...row, source_json: null }, meta);
    expect(ordinary).not.toHaveProperty('source');
    expect(ordinary).toMatchObject({ title: meta.title, author: meta.author, note: 'Personal note' });
  });

  it('credits only the CrossPaper passage in a Micro.blog post', async () => {
    const { app, db } = makeTestApp();
    await registerUser(app);
    const userId = db.prepare('SELECT id FROM users').get()!.id as number;
    const document = 'b'.repeat(32);
    db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,0)').run(userId, document, 'CrossPaper Dec 1 2026', 'CrossPoint');
    db.prepare('INSERT INTO clippings(user_id,document,id,text,note,chapter_title,source_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,1)')
      .run(userId, document, 'one', 'A passage', 'Personal note', 'Harbour', JSON.stringify(source), 1);
    selectMicroblogClipping(db, userId, document, 'one');
    const credited = microblogClippingsContent(db, userId, document, 'https://micro.blog/books/1')!.content;
    expect(credited).toContain('Harbour watch — Harbour Journal · via CrossPaper');
    expect(credited).toContain('Personal note');
    db.prepare('UPDATE clippings SET source_json=NULL WHERE user_id=?').run(userId);
    const ordinary = microblogClippingsContent(db, userId, document, 'https://micro.blog/books/1')!.content;
    expect(ordinary).not.toContain('via CrossPaper');
    expect(ordinary).toContain('Personal note');
    db.close();
  });

  it('does not rewrite a published Micro.blog post solely for delayed source credit', async () => {
    const { app, db } = makeTestApp();
    await registerUser(app);
    const userId = db.prepare('SELECT id FROM users').get()!.id as number;
    const document = 'c'.repeat(32);
    db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,0)').run(userId, document, 'CrossPaper edition', 'CrossPoint');
    db.prepare('INSERT INTO clippings(user_id,document,id,text,note,chapter_title,created_at,updated_at) VALUES(?,?,?,?,?,?,1,1)')
      .run(userId, document, 'one', 'A passage', 'Personal note', 'Harbour');
    selectMicroblogClipping(db, userId, document, 'one');
    const original = microblogClippingsContent(db, userId, document, 'https://micro.blog/books/1')!;
    const snapshot = db.prepare('SELECT id,text,note,chapter_title,spine_index,start_offset,paragraph_index,start_page,start_word,created_at,source_json FROM clippings WHERE id=?').get('one');
    db.prepare('UPDATE microblog_clipping_selections SET published_snapshot=? WHERE user_id=? AND document=? AND clipping_id=?')
      .run(JSON.stringify(snapshot), userId, document, 'one');
    db.prepare('UPDATE microblog_clipping_posts SET url=? WHERE user_id=? AND document=?').run('https://example.micro.blog/clippings', userId, document);
    db.prepare('UPDATE clippings SET source_json=? WHERE id=?').run(JSON.stringify(source), 'one');
    expect(microblogClippingsContent(db, userId, document, 'https://micro.blog/books/1')!.fingerprint).toBe(original.fingerprint);
    db.prepare('UPDATE clippings SET note=? WHERE id=?').run('Edited note', 'one');
    const edited = microblogClippingsContent(db, userId, document, 'https://micro.blog/books/1')!;
    expect(edited.content).toContain('Harbour watch — Harbour Journal · via CrossPaper');
    expect(edited.content).toContain('Edited note');
    db.close();
  });

  it('keeps Readwise book identity and personal note while adding source credit', async () => {
    let body: any;
    await postHighlight('token', highlightFromRow(row, { title: 'CrossPaper edition', author: 'CrossPoint' }), async (_url, init) => {
      body = JSON.parse(init.body!); return { status: 200, json: async () => ({}), text: async () => '' };
    });
    expect(body.highlights[0]).toMatchObject({ title: 'CrossPaper edition', author: 'CrossPoint', note: 'Personal note\n\nHarbour watch — Harbour Journal · via CrossPaper' });
  });
});
