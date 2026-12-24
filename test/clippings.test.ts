import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate, openDatabase } from '../src/db/db.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { md5Hex } from '../src/auth/password.js';
import { adoptFilenameTwin, mergeDocuments, unmergeDocument } from '../src/models/merge.js';
import { upsertAccount } from '../src/connectors/store.js';
import { DOC, makeTestApp, registerUser } from './helpers.js';

// Mirrors CrossInk's Clipping struct (src/ClippingStore.h)
const CLIP = {
  id: 'c0ffee0011223344',
  spine: 7,
  start_page: 12,
  end_page: 13,
  pages: 40,
  start_word: 5,
  end_word: 22,
  words: 30,
  para: 96,
  chapter: 'Chapter 8',
  text: 'So we beat on, boats against the current, borne back ceaselessly into the past.',
  created_at: 1752300000,
};

describe('v1 clippings sync', () => {
  it('keeps KOReader reading order through upload and both clipping reads', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const clip = { id: 'ko-first', spine: 0, text: 'First passage', source_order: 1 };
    const upload = await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [clip] }),
    });
    expect(upload.status).toBe(200);
    const all = await (await app.request('/api/v1/clippings', { headers })).json();
    const book = await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json();
    expect(all.items[0].source_order).toBe(1);
    expect(book.items[0].source_order).toBe(1);
    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ id: clip.id, spine: 0, text: clip.text }] }),
    });
    const retried = await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json();
    expect(retried.items[0].source_order).toBe(1);
  });

  it('includes page and word positions in the all-book clipping response', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const upload = await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, para: null, start_page: 2 }] }),
    });
    expect(upload.status).toBe(200);
    const all = await (await app.request('/api/v1/clippings', { headers })).json();
    expect(all.items[0]).toMatchObject({ id: CLIP.id, spine: CLIP.spine, start_page: 2, start_word: CLIP.start_word, para: null });
  });

  it('keeps a web note when the reader retries or edits an older copy', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const upload = (note: string) => app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    const read = async () => (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    expect((await upload('Reader note')).status).toBe(200);
    const first = await read();
    expect((await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Web note', revision: first.revision }),
    })).status).toBe(200);
    expect((await upload('Reader note')).status).toBe(200);
    expect((await read()).note).toBe('Web note');
    expect((await upload('Reader edit')).status).toBe(200);
    expect((await read()).note).toBe('Web note');
  });

  it('keeps a web note after another reader uploads a different baseline', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const upload = (note: string) => app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    const read = async () => (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    await upload('Reader A');
    await upload('Reader B');
    const before = await read();
    await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Web note', revision: before.revision }),
    });
    await upload('Reader A');
    expect((await read()).note).toBe('Web note');
  });

  it('keeps the note delta timestamp after a reader upload in the same second', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T12:00:00Z'));
    try {
      const upload = () => app.request(`/api/v1/clippings/${DOC}`, {
        method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note: 'Reader note' }] }),
      });
      await upload();
      const before = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
      await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ note: 'Web note', revision: before.revision }),
      });
      await upload();
      const delta = await (await app.request(`/api/v1/clippings/${DOC}?since=1797422400`, { headers })).json();
      expect(delta.items).toMatchObject([{ note: 'Web note' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('paginates a deletion after a newer live clipping timestamp', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    vi.useFakeTimers();
    const second = 1797422400;
    vi.setSystemTime(new Date(second * 1000));
    try {
      const put = (items: object[]) => app.request(`/api/v1/clippings/${DOC}`, {
        method: 'PUT', headers, body: JSON.stringify({ items }),
      });
      await put([{ ...CLIP, id: 'first' }, { ...CLIP, id: 'second' }]);
      await put([{ ...CLIP, id: 'first' }, { ...CLIP, id: 'second' }]);
      const page = await (await app.request(`/api/v1/clippings/${DOC}?since=0&limit=1`, { headers })).json();
      expect(page.more).toBe(true);
      vi.setSystemTime(new Date((second + 1) * 1000));
      await put([{ id: 'second', deleted: 1 }]);
      const next = await (await app.request(`/api/v1/clippings/${DOC}?since=${page.until}`, { headers })).json();
      expect(next.items).toMatchObject([{ id: 'second', deleted: 1 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a canonical web note when a newer filename twin is adopted', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Twin.epub';
    const alias = md5Hex(filename);
    const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    await put(DOC, 'Reader note');
    const before = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Web note', revision: before.revision }),
    });
    await put(alias, 'Stale reader note');
    const aliasBeforeAdoption = (await (await app.request(`/api/v1/clippings/${alias}`, { headers })).json()).items[0];
    await app.request(`/api/v1/clippings/${alias}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [
        { ...CLIP, note: 'Stale reader note' }, { ...CLIP, id: 'later-1' }, { ...CLIP, id: 'later-2' },
      ] }),
    });
    const legacyCursor = (await (await app.request(`/api/v1/clippings/${alias}?since=0`, { headers })).json()).until;
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)')
      .run(userId, DOC, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
    const read = async () => (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items
      .find((item: { id: string }) => item.id === CLIP.id);
    expect((await read()).note).toBe('Web note');
    const adoptedDelta = await (await app.request(`/api/v1/clippings/${DOC}?cursor=${aliasBeforeAdoption.revision}`, { headers })).json();
    expect(adoptedDelta.items).toContainEqual(expect.objectContaining({ id: CLIP.id, note: 'Web note' }));
    const legacyDelta = await (await app.request(`/api/v1/clippings/${DOC}?since=${legacyCursor}`, { headers })).json();
    expect(legacyDelta.items).toContainEqual(expect.objectContaining({ id: CLIP.id, note: 'Web note' }));
    const revision = (await read()).revision;
    const saved = await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Stale reader note', revision }),
    });
    expect(saved.status).toBe(200);
    expect((await read()).note).toBe('Stale reader note');
    await put(alias, 'Stale reader note');
    expect((await read()).note).toBe('Stale reader note');
  });

  it('refreshes pending alias highlight jobs with the protected note on adoption', async () => {
    process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
    resetEncryptionKeyCache();
    try {
      const { app, db } = makeTestApp();
      const { headers } = await registerUser(app);
      const filename = 'Queued twin note.epub';
      const alias = md5Hex(filename);
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      for (const document of [DOC, alias]) {
        db.prepare('INSERT INTO documents(user_id,document,title,author,filename,updated_at) VALUES(?,?,?,?,?,1)')
          .run(userId, document, 'The Great Gatsby', 'F. Scott Fitzgerald', filename);
      }
      db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
        .run(userId, DOC, 'reader', 'p');
      upsertAccount(db, userId, 'bookorbit', { server: 'https://orbit.test', username: 'reader', password: 'pw' }, null);
      const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
      });
      await put(DOC, 'Reader note');
      const canonical = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
      await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ note: 'Protected web note', revision: canonical.revision }),
      });
      db.prepare("UPDATE connector_queue SET status = 'done' WHERE user_id = ? AND document = ? AND kind = ?")
        .run(userId, DOC, `highlight:${CLIP.id}`);
      await put(alias, 'Stale reader note');
      const pending = () => db.prepare("SELECT payload FROM connector_queue WHERE user_id = ? AND document = ? AND kind = ? AND status = 'pending'")
        .get(userId, alias, `highlight:${CLIP.id}`) as { payload: string };
      expect(JSON.parse(pending().payload).highlight.note).toBe('Stale reader note');
      expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
      expect((await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0].note).toBe('Protected web note');
      expect(JSON.parse(pending().payload).highlight.note).toBe('Protected web note');
      db.prepare("UPDATE connector_queue SET next_try_at = ? WHERE user_id = ? AND document = ? AND kind = ?")
        .run(Math.floor(Date.now() / 1000) + 3600, userId, alias, `highlight:${CLIP.id}`);
      const adopted = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
      await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ note: 'Later web note', revision: adopted.revision }),
      });
      expect(JSON.parse(pending().payload).highlight.note).toBe('Later web note');
      db.close();
    } finally {
      delete process.env.TOKEN_ENC_KEY;
      resetEncryptionKeyCache();
    }
  });

  it('queues an adopted note when the earlier canonical highlight is done', async () => {
    process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
    resetEncryptionKeyCache();
    try {
      const { app, db } = makeTestApp();
      const { headers } = await registerUser(app);
      const filename = 'Unmatched twin note.epub';
      const alias = md5Hex(filename);
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      db.prepare('INSERT INTO documents(user_id,document,title,author,filename,updated_at) VALUES(?,?,?,?,?,1)')
        .run(userId, DOC, 'The Great Gatsby', 'F. Scott Fitzgerald', filename);
      db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
        .run(userId, DOC, 'reader', 'p');
      upsertAccount(db, userId, 'bookorbit', { server: 'https://orbit.test', username: 'reader', password: 'pw' }, null);
      const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
      });
      await put(DOC, 'Old reader note');
      db.prepare("UPDATE connector_queue SET status = 'done' WHERE user_id = ? AND document = ? AND kind = ?")
        .run(userId, DOC, `highlight:${CLIP.id}`);
      await put(alias, 'Alias reader note');
      const aliasClip = (await (await app.request(`/api/v1/clippings/${alias}`, { headers })).json()).items[0];
      await app.request(`/api/v1/clippings/${alias}/${CLIP.id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ note: 'Adopted web note', revision: aliasClip.revision }),
      });
      expect(db.prepare("SELECT COUNT(*) AS n FROM connector_queue WHERE user_id = ? AND document = ? AND kind = ?")
        .get(userId, alias, `highlight:${CLIP.id}`)).toMatchObject({ n: 0 });
      expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
      const queued = db.prepare("SELECT status, payload FROM connector_queue WHERE user_id = ? AND document = ? AND kind = ?")
        .get(userId, DOC, `highlight:${CLIP.id}`) as { status: string; payload: string };
      expect(queued.status).toBe('pending');
      expect(JSON.parse(queued.payload).highlight.note).toBe('Adopted web note');
      db.close();
    } finally {
      delete process.env.TOKEN_ENC_KEY;
      resetEncryptionKeyCache();
    }
  });

  it('refreshes backed-off alias highlights after a manual merge changes their note', async () => {
    process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
    resetEncryptionKeyCache();
    try {
      const { app, db } = makeTestApp();
      const { headers } = await registerUser(app);
      const source = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const alias = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      for (const document of [DOC, alias, source]) {
        db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,0)')
          .run(userId, document, 'The Great Gatsby', 'F. Scott Fitzgerald');
      }
      upsertAccount(db, userId, 'bookorbit', { server: 'https://orbit.test', username: 'reader', password: 'pw' }, null);
      const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
      });
      await put(DOC, 'Destination note');
      await put(alias, 'Old alias note');
      db.prepare('INSERT INTO document_aliases(user_id,alias,document,created_at) VALUES(?,?,?,1)')
        .run(userId, alias, DOC);
      db.prepare("UPDATE connector_queue SET next_try_at = ? WHERE user_id = ? AND document = ? AND kind = ?")
        .run(Math.floor(Date.now() / 1000) + 3600, userId, alias, `highlight:${CLIP.id}`);
      await put(source, 'Source note');
      const sourceClip = (await (await app.request(`/api/v1/clippings/${source}`, { headers })).json()).items[0];
      await app.request(`/api/v1/clippings/${source}/${CLIP.id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ note: 'New web note', revision: sourceClip.revision }),
      });
      mergeDocuments(db, userId, source, DOC, Math.floor(Date.now() / 1000));
      const pending = db.prepare("SELECT payload FROM connector_queue WHERE user_id = ? AND document = ? AND kind = ? AND status = 'pending'")
        .get(userId, alias, `highlight:${CLIP.id}`) as { payload: string };
      expect(JSON.parse(pending.payload).highlight.note).toBe('New web note');
      db.close();
    } finally {
      delete process.env.TOKEN_ENC_KEY;
      resetEncryptionKeyCache();
    }
  });

  it('delivers a twin-only clipping after the canonical legacy watermark', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Twin-only.epub';
    const alias = md5Hex(filename);
    const second = 1797422400;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(second * 1000));
    try {
      const put = (document: string, items: object[]) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items }),
      });
      await put(DOC, ['one', 'two', 'three'].map(id => ({ ...CLIP, id })));
      const before = await (await app.request(`/api/v1/clippings/${DOC}?since=0`, { headers })).json();
      expect(before.items).toHaveLength(3);
      vi.setSystemTime(new Date((second + 1) * 1000));
      await put(alias, [{ ...CLIP, id: 'twin-only' }]);
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
      db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
        .run(userId, DOC, 'reader', 'p');
      expect(adoptFilenameTwin(db, userId, alias, filename, second + 1)).toBe(DOC);
      const delta = await (await app.request(`/api/v1/clippings/${DOC}?since=${before.until}`, { headers })).json();
      expect(delta.items).toContainEqual(expect.objectContaining({ id: 'twin-only' }));
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('delivers canonical changes to a legacy client of the newly adopted hash', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Incoming legacy cursor.epub';
    const alias = md5Hex(filename);
    const second = 1797422400;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(second * 1000));
    try {
      const put = (document: string, items: object[]) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items }),
      });
      await put(alias, ['one', 'two', 'three'].map(id => ({ ...CLIP, id, layout_signature: 111 })));
      const before = await (await app.request(`/api/v1/clippings/${alias}?since=0`, { headers })).json();
      vi.setSystemTime(new Date((second + 1) * 1000));
      await put(DOC, [{ ...CLIP, id: 'one', layout_signature: 222, start_offset: 100, end_offset: 105 }]);
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
      db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
        .run(userId, DOC, 'reader', 'p');
      expect(adoptFilenameTwin(db, userId, alias, filename, second + 1)).toBe(DOC);
      const delta = await (await app.request(`/api/v1/clippings/${alias}?since=${before.until}`, { headers })).json();
      expect(delta.items).toContainEqual(expect.objectContaining({ id: 'one', layout_signature: 222, start_offset: 100, end_offset: 105 }));
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('delivers canonical-only clippings to an incoming-hash legacy reader after adoption', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Incoming canonical only.epub';
    const alias = md5Hex(filename);
    const second = 1797422400;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(second * 1000));
    try {
      const put = (document: string, items: object[]) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items }),
      });
      await put(alias, ['one', 'two', 'three'].map(id => ({ ...CLIP, id })));
      const before = await (await app.request(`/api/v1/clippings/${alias}?since=0`, { headers })).json();
      vi.setSystemTime(new Date((second + 1) * 1000));
      await put(DOC, [{ ...CLIP, id: 'canonical-only' }]);
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
      db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
        .run(userId, DOC, 'reader', 'p');
      adoptFilenameTwin(db, userId, alias, filename, second + 1);
      const delta = await (await app.request(`/api/v1/clippings/${alias}?since=${before.until}`, { headers })).json();
      expect(delta.items).toContainEqual(expect.objectContaining({ id: 'canonical-only' }));
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('preserves the issued legacy watermark after separating an adopted alias', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Separated twin cursor 3.epub';
    const alias = md5Hex(filename);
    const second = 1797422400;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(second * 1000));
    try {
      const put = (document: string, items: object[]) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items }),
      });
      await put(DOC, [{ ...CLIP, id: 'canonical' }]);
      await put(alias, ['one', 'two', 'three'].map(id => ({ ...CLIP, id })));
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
      db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
        .run(userId, DOC, 'reader', 'p');
      vi.setSystemTime(new Date((second + 1) * 1000));
      expect(adoptFilenameTwin(db, userId, alias, filename, second + 1)).toBe(DOC);
      const before = await (await app.request(`/api/v1/clippings/${DOC}?since=0`, { headers })).json();
      expect(unmergeDocument(db, userId, alias)).toBe(true);
      vi.setSystemTime(new Date((second + 2) * 1000));
      await put(DOC, [{ ...CLIP, id: 'after-separation' }]);
      const delta = await (await app.request(`/api/v1/clippings/${DOC}?since=${before.until}`, { headers })).json();
      expect(delta.items).toContainEqual(expect.objectContaining({ id: 'after-separation' }));
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('delivers destination-only clippings to a source-hash legacy reader after manual merge', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const source = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const second = 1797422400;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(second * 1000));
    try {
      const put = (document: string, items: object[]) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items }),
      });
      await put(source, ['one', 'two', 'three'].map(id => ({ ...CLIP, id })));
      const before = await (await app.request(`/api/v1/clippings/${source}?since=0`, { headers })).json();
      vi.setSystemTime(new Date((second + 1) * 1000));
      await put(DOC, [{ ...CLIP, id: 'destination-only' }]);
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      mergeDocuments(db, userId, source, DOC, second + 1);
      const delta = await (await app.request(`/api/v1/clippings/${source}?since=${before.until}`, { headers })).json();
      expect(delta.items).toContainEqual(expect.objectContaining({ id: 'destination-only' }));
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('reserves the source legacy watermark when a conflicting clipping row is dropped', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const source = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const second = 1797422400;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(second * 1000));
    try {
      const put = (document: string, layout: number) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, layout_signature: layout }] }),
      });
      for (let i = 0; i < 3; i++) await put(source, 111);
      const before = await (await app.request(`/api/v1/clippings/${source}?since=0`, { headers })).json();
      vi.setSystemTime(new Date((second + 1) * 1000));
      await put(DOC, 222);
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      mergeDocuments(db, userId, source, DOC, second + 1);
      const delta = await (await app.request(`/api/v1/clippings/${source}?since=${before.until}`, { headers })).json();
      expect(delta.items).toContainEqual(expect.objectContaining({ id: CLIP.id, layout_signature: 222 }));
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('delivers an adopted tombstone after the canonical legacy watermark', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Twin deletion.epub';
    const alias = md5Hex(filename);
    const second = 1797422400;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(second * 1000));
    try {
      const put = (document: string, items: object[]) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items }),
      });
      await put(DOC, ['one', 'two', 'three'].map(id => ({ ...CLIP, id })));
      const before = await (await app.request(`/api/v1/clippings/${DOC}?since=0`, { headers })).json();
      vi.setSystemTime(new Date((second + 1) * 1000));
      await put(alias, [{ id: 'one', deleted: 1 }]);
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
      db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
        .run(userId, DOC, 'reader', 'p');
      expect(adoptFilenameTwin(db, userId, alias, filename, second + 1)).toBe(DOC);
      const delta = await (await app.request(`/api/v1/clippings/${DOC}?since=${before.until}`, { headers })).json();
      expect(delta.items).toContainEqual(expect.objectContaining({ id: 'one', deleted: 1 }));
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('delivers an alias-only tombstone after adoption', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Twin-only deletion.epub';
    const alias = md5Hex(filename);
    const put = (document: string, items: object[]) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items }),
    });
    await put(alias, [{ id: 'deleted-only', deleted: 1 }]);
    await put(DOC, [{ ...CLIP, id: 'canonical' }]);
    const before = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
    const delta = await (await app.request(`/api/v1/clippings/${DOC}?cursor=${before.revision}`, { headers })).json();
    expect(delta.items).toContainEqual(expect.objectContaining({ id: 'deleted-only', deleted: 1 }));
    db.close();
  });

  it('preserves the newest reader baseline when adopting a protected note', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Reader baseline.epub';
    const alias = md5Hex(filename);
    const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    await put(DOC, 'Reader old');
    const before = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Web note', revision: before.revision }),
    });
    await put(alias, 'Reader new');
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
    expect(db.prepare('SELECT note, reader_note FROM clippings WHERE user_id = ? AND document = ? AND id = ?')
      .get(userId, alias, CLIP.id)).toMatchObject({ note: 'Web note', reader_note: 'Reader new' });
    db.close();
  });

  it('keeps a newer web note when manually merging duplicate clipping IDs', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const alias = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    await put(DOC, 'Reader canonical');
    await put(alias, 'Reader alias');
    const aliasBefore = (await (await app.request(`/api/v1/clippings/${alias}`, { headers })).json()).items[0];
    await app.request(`/api/v1/clippings/${alias}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Web alias', revision: aliasBefore.revision }),
    });
    const canonicalBefore = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    mergeDocuments(db, userId, alias, DOC, Math.floor(Date.now() / 1000));
    const after = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    expect(after.note).toBe('Web alias');
    expect(after.revision).toBeGreaterThan(canonicalBefore.revision);
    db.close();
  });

  it('delivers source-only clippings after a manual merge cursor', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const alias = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const put = (document: string, id: string) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, id }] }),
    });
    await put(alias, 'source-only');
    await put(DOC, 'canonical');
    const before = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    mergeDocuments(db, userId, alias, DOC, Math.floor(Date.now() / 1000));
    const delta = await (await app.request(`/api/v1/clippings/${DOC}?cursor=${before.revision}`, { headers })).json();
    expect(delta.items).toContainEqual(expect.objectContaining({ id: 'source-only' }));
    db.close();
  });

  it('preserves a source deletion over a live canonical clipping in a manual merge', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const alias = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const put = (document: string, items: object[]) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items }),
    });
    await put(alias, [{ id: CLIP.id, deleted: 1 }]);
    await put(DOC, [{ ...CLIP }]);
    const before = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    mergeDocuments(db, userId, alias, DOC, Math.floor(Date.now() / 1000));
    const delta = await (await app.request(`/api/v1/clippings/${DOC}?cursor=${before.revision}`, { headers })).json();
    expect(delta.items).toContainEqual(expect.objectContaining({ id: CLIP.id, deleted: 1 }));
    db.close();
  });

  it('delivers manually merged clippings beyond timestamps held on destination aliases', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Destination alias watermark.epub';
    const alias = md5Hex(filename);
    const source = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const second = 1797422400;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(second * 1000));
    try {
      const put = (document: string, items: object[]) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items }),
      });
      await put(alias, ['one', 'two', 'three'].map(id => ({ ...CLIP, id })));
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
      db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
        .run(userId, DOC, 'reader', 'p');
      expect(adoptFilenameTwin(db, userId, alias, filename, second)).toBe(DOC);
      const before = await (await app.request(`/api/v1/clippings/${DOC}?since=0`, { headers })).json();
      vi.setSystemTime(new Date((second + 1) * 1000));
      await put(source, [{ ...CLIP, id: 'source-only' }]);
      mergeDocuments(db, userId, source, DOC, second + 1);
      const delta = await (await app.request(`/api/v1/clippings/${DOC}?since=${before.until}`, { headers })).json();
      expect(delta.items).toContainEqual(expect.objectContaining({ id: 'source-only' }));
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('versions a protected note held only by a source alias during manual merge', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Source alias note.epub';
    const alias = md5Hex(filename);
    const source = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    const read = async (document: string) => (await (await app.request(`/api/v1/clippings/${document}`, { headers })).json()).items[0];
    await put(alias, 'Source reader');
    const aliasClip = await read(alias);
    await app.request(`/api/v1/clippings/${alias}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Source web note', revision: aliasClip.revision }),
    });
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, source, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, source, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(source);
    await put(DOC, 'Destination reader');
    await put(DOC, 'Destination reader');
    await put(DOC, 'Destination reader');
    const before = await read(DOC);
    mergeDocuments(db, userId, source, DOC, Math.floor(Date.now() / 1000));
    const after = await read(DOC);
    expect(after.note).toBe('Source web note');
    // Connector backfills read physical rows, so the canonical copy must carry the resolved note.
    expect(db.prepare('SELECT note, web_note_override FROM clippings WHERE user_id = ? AND document = ? AND id = ?')
      .get(userId, DOC, CLIP.id)).toMatchObject({ note: 'Source web note', web_note_override: 1 });
    expect(after.revision).toBeGreaterThan(before.revision);
    const delta = await (await app.request(`/api/v1/clippings/${DOC}?cursor=${before.revision}`, { headers })).json();
    expect(delta.items).toContainEqual(expect.objectContaining({ id: CLIP.id, note: 'Source web note' }));
    const stale = await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Stale replacement', revision: before.revision }),
    });
    expect(stale.status).toBe(409);
    db.close();
  });

  it('carries an adopted alias web note version into a new canonical reader row', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Adopted version.epub';
    const alias = md5Hex(filename);
    const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    await put(alias, 'Reader note');
    const before = (await (await app.request(`/api/v1/clippings/${alias}`, { headers })).json()).items[0];
    await app.request(`/api/v1/clippings/${alias}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Protected note', revision: before.revision }),
    });
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    const aliasVersion = (db.prepare('SELECT web_note_revision FROM clippings WHERE user_id = ? AND document = ? AND id = ?')
      .get(userId, alias, CLIP.id) as { web_note_revision: number }).web_note_revision;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
    await put(DOC, 'Stale reader note');
    expect(db.prepare('SELECT note, web_note_override, web_note_revision FROM clippings WHERE user_id = ? AND document = ? AND id = ?')
      .get(userId, DOC, CLIP.id)).toMatchObject({
      note: 'Protected note', web_note_override: 1, web_note_revision: aliasVersion,
    });
    db.close();
  });

  it('keeps a destination alias layout when an older source row is moved', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Destination layout alias.epub';
    const alias = md5Hex(filename);
    const source = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const put = (document: string, item: object) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [item] }),
    });
    await put(source, { ...CLIP, layout_signature: 111 });
    await put(alias, { ...CLIP, layout_signature: 222, start_offset: 100, end_offset: 105 });
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
    const before = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    expect(before).toMatchObject({ layout_signature: 222, start_offset: 100, end_offset: 105 });
    mergeDocuments(db, userId, source, DOC, 2);
    const after = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    expect(after).toMatchObject({ layout_signature: 222, start_offset: 100, end_offset: 105 });
    db.close();
  });

  it('keeps a source alias layout when its older canonical row is moved', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Source layout alias.epub';
    const alias = md5Hex(filename);
    const source = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const put = (document: string, item: object) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [item] }),
    });
    await put(source, { ...CLIP, layout_signature: 111 });
    await put(alias, { ...CLIP, layout_signature: 222, start_offset: 100, end_offset: 105 });
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, source, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, source, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(source);
    const before = (await (await app.request(`/api/v1/clippings/${source}`, { headers })).json()).items[0];
    expect(before).toMatchObject({ layout_signature: 222, start_offset: 100, end_offset: 105 });
    mergeDocuments(db, userId, source, DOC, 2);
    const after = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    expect(after).toMatchObject({ layout_signature: 222, start_offset: 100, end_offset: 105 });
    db.close();
  });

  it('keeps a destination alias layout when transferring a source web note', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Destination layout and source note.epub';
    const alias = md5Hex(filename);
    const source = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const put = (document: string, item: object) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [item] }),
    });
    const read = async (document: string) => (await (await app.request(`/api/v1/clippings/${document}`, { headers })).json()).items[0];
    await put(DOC, { ...CLIP, layout_signature: 111 });
    await put(alias, { ...CLIP, note: 'Alias reader', layout_signature: 222, start_offset: 100, end_offset: 105 });
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
    await put(source, { ...CLIP, note: 'Source reader' });
    const beforeSource = await read(source);
    await app.request(`/api/v1/clippings/${source}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Source web note', revision: beforeSource.revision }),
    });
    const before = await read(DOC);
    expect(before).toMatchObject({ layout_signature: 222, start_offset: 100, end_offset: 105 });
    mergeDocuments(db, userId, source, DOC, 2);
    const after = await read(DOC);
    expect(after).toMatchObject({ note: 'Source web note', layout_signature: 222, start_offset: 100, end_offset: 105 });
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(db.prepare('SELECT note, reader_note FROM clippings WHERE user_id = ? AND document = ? AND id = ?')
      .get(userId, alias, CLIP.id)).toMatchObject({ note: 'Source web note', reader_note: 'Alias reader' });
    db.close();
  });

  it('keeps a destination alias layout and verified source credit during manual merge', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'CrossPaper Dec 1 2026.epub';
    const alias = md5Hex(filename);
    const source = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const put = (document: string, item: object) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [item] }),
    });
    const read = async () => (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    await put(DOC, { ...CLIP, layout_signature: 111 });
    await put(alias, { ...CLIP, layout_signature: 222, start_offset: 100, end_offset: 105 });
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,title,author,filename,updated_at) VALUES(?,?,?,?,?,1)')
      .run(userId, DOC, 'CrossPaper Dec 1 2026', 'CrossPoint', filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
    await put(source, { ...CLIP });
    db.prepare('UPDATE clippings SET source_document = ?, source_json = ? WHERE user_id = ? AND document = ? AND id = ?')
      .run(source, JSON.stringify({ kind: 'article', title: 'Harbour watch', feed: 'Harbour Journal' }), userId, source, CLIP.id);
    expect(await read()).toMatchObject({ layout_signature: 222, start_offset: 100, end_offset: 105 });
    mergeDocuments(db, userId, source, DOC, 2);
    expect(await read()).toMatchObject({ layout_signature: 222, start_offset: 100, end_offset: 105,
      source: { title: 'Harbour watch' } });
    db.close();
  });

  it('requeues the resolved note when pending highlight jobs collide during merge', async () => {
    process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
    resetEncryptionKeyCache();
    try {
      const { app, db } = makeTestApp();
      const { headers } = await registerUser(app);
      const source = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const put = (document: string) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items: [CLIP] }),
      });
      const read = async (document: string) => (await (await app.request(`/api/v1/clippings/${document}`, { headers })).json()).items[0];
      const patch = async (document: string, note: string) => app.request(`/api/v1/clippings/${document}/${CLIP.id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ note, revision: (await read(document)).revision }),
      });
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      for (const document of [DOC, source]) {
        db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,0)')
          .run(userId, document, 'The Great Gatsby', 'F. Scott Fitzgerald');
      }
      upsertAccount(db, userId, 'bookorbit', { server: 'https://orbit.test', username: 'reader', password: 'pw' }, null);
      await put(DOC);
      await put(source);
      expect((await patch(DOC, 'Older note')).status).toBe(200);
      expect((await patch(source, 'Newer note')).status).toBe(200);
      expect(db.prepare("SELECT COUNT(*) AS n FROM connector_queue WHERE connector_id = 'bookorbit' AND kind = ?")
        .get(`highlight:${CLIP.id}`)).toMatchObject({ n: 2 });
      mergeDocuments(db, userId, source, DOC, Math.floor(Date.now() / 1000));
      const queue = db.prepare("SELECT payload FROM connector_queue WHERE connector_id = 'bookorbit' AND document = ? AND kind = ?")
        .get(DOC, `highlight:${CLIP.id}`) as { payload: string };
      expect(JSON.parse(queue.payload)).toMatchObject({ document: DOC, highlight: { note: 'Newer note' } });
      db.close();
    } finally {
      delete process.env.TOKEN_ENC_KEY;
      resetEncryptionKeyCache();
    }
  });

  it('keeps the newer twin layout when reconciling a canonical web note', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Twin layout.epub';
    const alias = md5Hex(filename);
    const put = (document: string, item: object) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [item] }),
    });
    await put(DOC, { ...CLIP, layout_signature: 111 });
    const before = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Web note', revision: before.revision }),
    });
    await put(alias, { ...CLIP, layout_signature: 222, start_offset: 100, end_offset: 105 });
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
    const after = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    expect(after).toMatchObject({ note: 'Web note', layout_signature: 222, start_offset: 100, end_offset: 105 });
    db.close();
  });

  it('delivers an adopted paired reader layout after the canonical legacy watermark', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Paired reader layout.epub';
    const alias = md5Hex(filename);
    const second = 1797422400;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(second * 1000));
    try {
      const put = (document: string, items: object[]) => app.request(`/api/v1/clippings/${document}`, {
        method: 'PUT', headers, body: JSON.stringify({ items }),
      });
      await put(DOC, ['one', 'two', 'three'].map(id => ({ ...CLIP, id, layout_signature: 111 })));
      const before = await (await app.request(`/api/v1/clippings/${DOC}?since=0`, { headers })).json();
      vi.setSystemTime(new Date((second + 1) * 1000));
      await put(alias, [{ ...CLIP, id: 'one', layout_signature: 222, start_offset: 100, end_offset: 105 }]);
      const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
      db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
      db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
        .run(userId, DOC, 'reader', 'p');
      expect(adoptFilenameTwin(db, userId, alias, filename, second + 1)).toBe(DOC);
      const delta = await (await app.request(`/api/v1/clippings/${DOC}?since=${before.until}`, { headers })).json();
      expect(delta.items).toContainEqual(expect.objectContaining({ id: 'one', layout_signature: 222, start_offset: 100, end_offset: 105 }));
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('versions a newer web note adopted from a second alias without a canonical row', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Two alias-only notes.epub';
    const aliasA = md5Hex(filename);
    const aliasB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    const read = async (document: string) => (await (await app.request(`/api/v1/clippings/${document}`, { headers })).json()).items[0];
    const patch = async (document: string, note: string) => app.request(`/api/v1/clippings/${document}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note, revision: (await read(document)).revision }),
    });
    await put(aliasA, 'Reader A');
    expect((await patch(aliasA, 'Older web note')).status).toBe(200);
    await put(aliasB, 'Reader B');
    expect((await patch(aliasB, 'Newer web note')).status).toBe(200);
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, aliasA, filename, 1)).toBe(DOC);
    const before = await read(DOC);
    expect(before.note).toBe('Older web note');
    expect(adoptFilenameTwin(db, userId, aliasB, filename, 2)).toBe(DOC);
    const after = await read(DOC);
    expect(after.note).toBe('Newer web note');
    expect(after.revision).toBeGreaterThan(before.revision);
    const delta = await (await app.request(`/api/v1/clippings/${DOC}?cursor=${before.revision}`, { headers })).json();
    expect(delta.items).toContainEqual(expect.objectContaining({ id: CLIP.id, note: 'Newer web note' }));
    const stale = await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Stale replacement', revision: before.revision }),
    });
    expect(stale.status).toBe(409);
    db.close();
  });

  it('keeps the newer alias web note when adopting a filename twin', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Newer note.epub';
    const alias = md5Hex(filename);
    const put = async (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    const read = async (document: string) => (await (await app.request(`/api/v1/clippings/${document}`, { headers })).json()).items[0];
    const patch = async (document: string, note: string) => app.request(`/api/v1/clippings/${document}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note, revision: (await read(document)).revision }),
    });
    await put(DOC, 'Canonical reader');
    await patch(DOC, 'Older web note');
    await put(alias, 'Alias reader');
    await patch(alias, 'Newer web note');
    const before = await read(alias);
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
    expect((await read(DOC)).note).toBe('Newer web note');
    expect(db.prepare('SELECT note FROM clippings WHERE user_id = ? AND document = ? AND id = ?')
      .get(userId, DOC, CLIP.id)).toMatchObject({ note: 'Newer web note' });
    expect((await read(DOC)).revision).toBeGreaterThan(before.revision);
    await put(DOC, 'Canonical reader');
    expect((await read(DOC)).note).toBe('Newer web note');
  });

  it('does not treat a reader retry as a newer web edit when adopting a filename twin', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Retry after web edit.epub';
    const alias = md5Hex(filename);
    const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    const read = async (document: string) => (await (await app.request(`/api/v1/clippings/${document}`, { headers })).json()).items[0];
    const patch = async (document: string, note: string) => app.request(`/api/v1/clippings/${document}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note, revision: (await read(document)).revision }),
    });
    await put(alias, 'Alias reader');
    await patch(alias, 'Older web note');
    await put(DOC, 'Canonical reader');
    await patch(DOC, 'Newer web note');
    await put(alias, 'Alias reader');
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
    expect((await read(DOC)).note).toBe('Newer web note');
  });

  it('keeps the newest protected note across a family when another alias is adopted', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Two aliases.epub';
    const aliasA = md5Hex(filename);
    const aliasB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    const read = async (document: string) => (await (await app.request(`/api/v1/clippings/${document}`, { headers })).json()).items[0];
    const patch = async (document: string, note: string) => app.request(`/api/v1/clippings/${document}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note, revision: (await read(document)).revision }),
    });
    await put(DOC, 'Canonical reader');
    await put(aliasB, 'Alias B reader');
    await patch(aliasB, 'Older web note');
    await put(aliasA, 'Alias A reader');
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, aliasA, filename, 1)).toBe(DOC);
    expect((await patch(DOC, 'Newer web note')).status).toBe(200);
    expect(adoptFilenameTwin(db, userId, aliasB, filename, 2)).toBe(DOC);
    expect((await read(DOC)).note).toBe('Newer web note');
  });

  it('versions an alias web note revealed after the canonical reader advances', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const filename = 'Revealed note.epub';
    const alias = md5Hex(filename);
    const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    const read = async () => (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    await put(alias, 'Alias reader');
    const aliasRevision = (await (await app.request(`/api/v1/clippings/${alias}`, { headers })).json()).items[0].revision;
    await app.request(`/api/v1/clippings/${alias}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Protected alias note', revision: aliasRevision }),
    });
    await put(DOC, 'Canonical reader');
    await put(DOC, 'Canonical reader');
    const before = await read();
    const userId = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
    db.prepare('INSERT INTO documents(user_id,document,filename,updated_at) VALUES(?,?,?,1)').run(userId, DOC, filename);
    db.prepare('INSERT INTO progress(user_id,document,device_id,percentage,progress,updated_at) VALUES(?,?,?,0.5,?,1)')
      .run(userId, DOC, 'reader', 'p');
    expect(adoptFilenameTwin(db, userId, alias, filename, 1)).toBe(DOC);
    const delta = await (await app.request(`/api/v1/clippings/${DOC}?cursor=${before.revision}`, { headers })).json();
    expect(delta.items).toMatchObject([{ note: 'Protected alias note' }]);
    expect((await read()).revision).toBeGreaterThan(before.revision);
  });

  it('advances a family note edit beyond the latest alias timestamp', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const alias = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const put = (document: string, note: string) => app.request(`/api/v1/clippings/${document}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note }] }),
    });
    await put(DOC, 'Canonical');
    await put(alias, 'Alias');
    db.prepare('INSERT INTO document_aliases(user_id,alias,document,created_at) SELECT id,?,?,1 FROM users').run(alias, DOC);
    const future = Math.floor(Date.now() / 1000) + 100;
    db.prepare('UPDATE clippings SET updated_at = ? WHERE document = ?').run(future, DOC);
    db.prepare('UPDATE clippings SET updated_at = 100 WHERE document = ?').run(alias);
    const before = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    const saved = await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Web edit', revision: before.revision }),
    });
    expect(saved.status).toBe(200);
    const delta = await (await app.request(`/api/v1/clippings/${DOC}?since=${future}`, { headers })).json();
    expect(delta.items).toMatchObject([{ note: 'Web edit' }]);
  });

  it('places a new clipping after an already issued logical cursor', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    vi.useFakeTimers();
    const second = 1797422400;
    vi.setSystemTime(new Date(second * 1000));
    try {
      const put = (items: object[]) => app.request(`/api/v1/clippings/${DOC}`, {
        method: 'PUT', headers, body: JSON.stringify({ items }),
      });
      const first = [{ ...CLIP, id: 'first' }, { ...CLIP, id: 'second' }];
      await put(first);
      await put(first);
      const page = await (await app.request(`/api/v1/clippings/${DOC}?since=0&limit=1`, { headers })).json();
      expect(page.more).toBe(true);
      vi.setSystemTime(new Date((second + 1) * 1000));
      await put([{ ...CLIP, id: 'new' }]);
      const next = await (await app.request(`/api/v1/clippings/${DOC}?since=${page.until}`, { headers })).json();
      expect(next.items.some((item: { id: string }) => item.id === 'new')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the final legacy cursor beyond every delivered clipping', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    vi.useFakeTimers();
    const second = 1797422400;
    vi.setSystemTime(new Date(second * 1000));
    try {
      const items = Array.from({ length: 3 }, (_, i) => ({ ...CLIP, id: `clip-${i}` }));
      await app.request(`/api/v1/clippings/${DOC}`, {
        method: 'PUT', headers, body: JSON.stringify({ items }),
      });
      const first = await (await app.request(`/api/v1/clippings/${DOC}?since=0&limit=1`, { headers })).json();
      const last = await (await app.request(`/api/v1/clippings/${DOC}?since=${first.until}&limit=10`, { headers })).json();
      expect(last.more).toBe(false);
      expect(last.until).toBeGreaterThanOrEqual(first.until);
      expect(last.until).toBeGreaterThanOrEqual(Math.max(...last.items.map((item: { updated_at: number }) => item.updated_at)));
      const next = await (await app.request(`/api/v1/clippings/${DOC}?since=${last.until}`, { headers })).json();
      expect(next.items).toEqual([]);
      expect(next.until).toBeGreaterThanOrEqual(last.until);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not advance an idle legacy watermark past a later note edit', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    vi.useFakeTimers();
    const second = 1797422400;
    vi.setSystemTime(new Date(second * 1000));
    try {
      await app.request(`/api/v1/clippings/${DOC}`, {
        method: 'PUT', headers, body: JSON.stringify({ items: [{ ...CLIP, note: 'Reader note' }] }),
      });
      vi.setSystemTime(new Date((second + 10) * 1000));
      const initial = await (await app.request(`/api/v1/clippings/${DOC}?since=0`, { headers })).json();
      const revision = initial.items[0].revision;
      expect(initial.until).toBe(second);
      await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ note: 'Web note', revision }),
      });
      const delta = await (await app.request(`/api/v1/clippings/${DOC}?since=${initial.until}`, { headers })).json();
      expect(delta.items).toMatchObject([{ note: 'Web note' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not advance the revision or requeue a note when the saved value is unchanged', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    await app.request(`/api/v1/clippings/${DOC}`, { method: 'PUT', headers, body: JSON.stringify({ items: [CLIP] }) });
    const before = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    const first = await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Web note', revision: before.revision }),
    });
    const saved = await first.json();
    const next = await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Web note', revision: saved.revision }),
    });
    expect(next.status).toBe(200);
    expect(await next.json()).toEqual(saved);
    expect((await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0].revision).toBe(saved.revision);
    expect(db.prepare('SELECT COUNT(*) AS n FROM connector_queue').get()).toMatchObject({ n: 0 });
  });

  it('queues the latest note edit for linked highlight services', async () => {
    process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
    resetEncryptionKeyCache();
    try {
      const { app, db } = makeTestApp();
      const { headers, username } = await registerUser(app);
      await app.request(`/api/v1/clippings/${DOC}`, { method: 'PUT', headers, body: JSON.stringify({ items: [CLIP] }) });
      const userId = (db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number }).id;
      db.prepare('INSERT INTO documents(user_id,document,title,author,updated_at) VALUES(?,?,?,?,0)')
        .run(userId, DOC, 'The Great Gatsby', 'F. Scott Fitzgerald');
      upsertAccount(db, userId, 'bookorbit', { server: 'https://orbit.test', username: 'reader', password: 'pw' }, null);
      const listed = await (await app.request('/api/v1/connectors', { headers })).json();
      expect(listed.connectors.find((c: { id: string }) => c.id === 'bookorbit')).toMatchObject({ linked: true, enabled: true });
      db.prepare("UPDATE connector_accounts SET enabled = 0 WHERE user_id = ? AND connector_id = 'bookorbit'").run(userId);
      const disabled = await (await app.request('/api/v1/connectors', { headers })).json();
      expect(disabled.connectors.find((c: { id: string }) => c.id === 'bookorbit')).toMatchObject({ linked: true, enabled: false });
      db.prepare("UPDATE connector_accounts SET enabled = 1 WHERE user_id = ? AND connector_id = 'bookorbit'").run(userId);
      let revision = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0].revision;
      for (const note of ['First edit', 'Second edit', 'Latest edit']) {
        const saved = await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
          method: 'PATCH', headers, body: JSON.stringify({ note, revision }),
        });
        expect(saved.status).toBe(200);
        revision = (await saved.json()).revision;
        if (note === 'First edit') db.prepare("UPDATE connector_queue SET status = 'done' WHERE connector_id = 'bookorbit'").run();
      }
      const rows = db.prepare("SELECT kind, status, payload FROM connector_queue WHERE connector_id = 'bookorbit'").all() as
        { kind: string; status: string; payload: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: `highlight:${CLIP.id}`, status: 'pending' });
      expect(JSON.parse(rows[0].payload)).toMatchObject({ kind: 'highlight', document: DOC,
        highlight: { text: CLIP.text, note: 'Latest edit' } });
      db.prepare("UPDATE connector_queue SET status = 'done' WHERE connector_id = 'bookorbit'").run();
      const unchanged = await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ note: 'Latest edit', revision }),
      });
      expect(unchanged.status).toBe(200);
      expect((await unchanged.json()).revision).toBe(revision);
      expect(db.prepare("SELECT status FROM connector_queue WHERE connector_id = 'bookorbit'").get()).toMatchObject({ status: 'done' });
    } finally {
      delete process.env.TOKEN_ENC_KEY;
      resetEncryptionKeyCache();
    }
  });

  it('edits and clears a clipping note without replacing reader fields or queuing highlights', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    await app.request(`/api/v1/clippings/${DOC}`, { method: 'PUT', headers, body: JSON.stringify({ items: [CLIP] }) });
    const before = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    const patch = (note: string | null, revision: number) => app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note, revision }),
    });
    const saved = await patch('My thought', before.revision);
    expect(saved.status).toBe(200);
    const result = await saved.json();
    expect(result.note).toBe('My thought');
    expect(result.revision).toBeGreaterThan(before.revision);
    const after = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    expect(after).toMatchObject({ text: CLIP.text, note: 'My thought', revision: result.revision });
    const delta = await (await app.request(`/api/v1/clippings/${DOC}?since=${before.updated_at}`, { headers })).json();
    expect(delta.items).toMatchObject([{ note: 'My thought' }]);
    await app.request(`/api/v1/clippings/${DOC}`, { method: 'PUT', headers, body: JSON.stringify({ items: [CLIP] }) });
    expect((await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0].note).toBe('My thought');
    expect(db.prepare('SELECT COUNT(*) AS n FROM connector_queue').get()).toMatchObject({ n: 0 });
    expect((await patch('stale', before.revision)).status).toBe(409);
    const afterUpload = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    expect((await patch('é'.repeat(2049), afterUpload.revision)).status).toBe(400);
    const cleared = await patch(null, afterUpload.revision);
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).note).toBeNull();
  });

  it('edits a legacy merged clipping through its canonical document and rejects deletions', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const alias = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    db.prepare('INSERT INTO document_aliases(user_id,alias,document,created_at) SELECT id,?,?,1 FROM users').run(alias, DOC);
    db.prepare('INSERT INTO clippings(user_id,document,id,text,updated_at,revision) SELECT id,?,?,?,?,1 FROM users')
      .run(alias, CLIP.id, CLIP.text, 1);
    db.prepare('UPDATE clipping_sync_clock SET revision = 1 WHERE id = 1').run();
    const before = (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0];
    const saved = await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'Merged note', revision: before.revision }),
    });
    expect(saved.status).toBe(200);
    expect(db.prepare('SELECT note FROM clippings WHERE document = ?').get(alias)).toMatchObject({ note: 'Merged note' });
    expect((await (await app.request('/api/v1/clippings', { headers })).json()).items[0]).toMatchObject({ note: 'Merged note', revision: (await saved.json()).revision });
    await app.request(`/api/v1/clippings/${DOC}`, { method: 'PUT', headers, body: JSON.stringify({ items: [{ id: CLIP.id, deleted: 1 }] }) });
    const deleted = await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: 'No', revision: before.revision }),
    });
    expect(deleted.status).toBe(404);
  });

  it('clears an alias clipping note without revealing an older canonical note', async () => {
    const { app, db } = makeTestApp();
    const { headers } = await registerUser(app);
    const alias = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    db.prepare('INSERT INTO document_aliases(user_id,alias,document,created_at) SELECT id,?,?,1 FROM users').run(alias, DOC);
    db.prepare('INSERT INTO clippings(user_id,document,id,text,note,updated_at,revision) SELECT id,?,?,?,?,?,? FROM users')
      .run(DOC, CLIP.id, CLIP.text, 'Older note', 1, 1);
    db.prepare('INSERT INTO clippings(user_id,document,id,text,note,updated_at,revision) SELECT id,?,?,?,?,?,? FROM users')
      .run(alias, CLIP.id, CLIP.text, null, 2, 2);
    db.prepare('UPDATE clipping_sync_clock SET revision = 2 WHERE id = 1').run();
    const saved = await app.request(`/api/v1/clippings/${DOC}/${CLIP.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ note: null, revision: 2 }),
    });
    expect(saved.status).toBe(200);
    expect((await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0].note).toBeNull();
    expect((db.prepare('SELECT note FROM clippings WHERE document = ?').get(DOC) as { note: string | null }).note).toBeNull();
  });
  it('round-trips a clipping with all CrossInk fields', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const put = await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [CLIP] }),
    });
    expect(put.status).toBe(200);
    const body = await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ ...CLIP, deleted: 0, note: null, color: null });
  });

  it('stamps a timeless pre-v2 clipping with its first sync and keeps that time on later uploads', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const put = (clip: object) => app.request(`/api/v1/clippings/${DOC}`, { method: 'PUT', headers, body: JSON.stringify({ items: [clip] }) });
    const read = async () => (await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json()).items[0].created_at;
    const { created_at: _created, ...timeless } = CLIP;
    const before = Math.floor(Date.now() / 1000);
    await put(timeless);
    const first = await read();
    expect(first).toBeGreaterThanOrEqual(before);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    try {
      await put({ ...CLIP, created_at: 0, note: 'later edit' });
    } finally {
      vi.useRealTimers();
    }
    expect(await read()).toBe(first);
    await put(CLIP);
    expect(await read()).toBe(CLIP.created_at);
  });

  it('para is optional (CrossInk uses UINT16_MAX for unavailable)', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const { para: _para, ...noPara } = CLIP;
    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [noPara] }),
    });
    const body = await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json();
    expect(body.items[0].para).toBeNull();
  });

  it('supports notes and colors (server-side extension fields)', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [{ ...CLIP, note: 'my note', color: 'yellow' }] }),
    });
    const body = await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json();
    expect(body.items[0].note).toBe('my note');
    expect(body.items[0].color).toBe('yellow');
  });

  it('tombstones delete a clipping', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [CLIP] }),
    });
    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [{ id: CLIP.id, deleted: 1 }] }),
    });
    const body = await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json();
    expect(body.items[0].deleted).toBe(1);
  });

  it('rejects oversized text', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const res = await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ items: [{ ...CLIP, text: 'x'.repeat(4097) }] }),
    });
    expect(res.status).toBe(403);
  });
});

describe('firmware clipping protocol', () => {
  it('round-trips full UTF-8 text and source anchors across devices without dropping same-second pages', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const clips = Array.from({ length: 3 }, (_, i) => ({
      ...CLIP, id: `device-a-${i}`, text: 'é'.repeat(2048), layout_signature: 123,
      start_offset: 50 + i * 100, end_offset: 90 + i * 100,
    }));
    const put = await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: clips }),
    });
    expect(put.status).toBe(200);
    let cursor = 0;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const page = await (await app.request(`/api/v1/clippings/${DOC}?cursor=${cursor}&limit=1&format=reader`, { headers })).json();
      expect(page.sync_version).toBe(2);
      expect(page.items[0]).not.toHaveProperty('note');
      expect(page.items[0]).not.toHaveProperty('color');
      expect(page.items[0].revision).toBe(page.cursor);
      expect(page.more).toBe(i < 2);
      expect(page.items[0]).toMatchObject(clips[i]);
      expect(page.cursor).toBeGreaterThan(cursor);
      cursor = page.cursor;
      ids.push(page.items[0].id);
    }
    expect(ids).toEqual(clips.map(c => c.id));
    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [{ id: clips[0].id, deleted: 1 }] }),
    });
    // An offline retry from device A cannot resurrect device B's deletion.
    await app.request(`/api/v1/clippings/${DOC}`, {
      method: 'PUT', headers, body: JSON.stringify({ items: [clips[0]] }),
    });
    const changes = await (await app.request(`/api/v1/clippings/${DOC}?cursor=${cursor}&limit=1&format=reader`, { headers })).json();
    expect(changes.items).toHaveLength(1);
    expect(changes.items[0]).toMatchObject({ id: clips[0].id, deleted: 1 });
    const { headers: otherUser } = await registerUser(app);
    const privateData = await (await app.request(`/api/v1/clippings/${DOC}?cursor=0`, { headers: otherUser })).json();
    expect(privateData.items).toHaveLength(0);
  });

  it('rejects malformed batches atomically and preserves annotations on firmware retries', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    for (const bad of [null, [], { ...CLIP, start_offset: 20, end_offset: 10 }]) {
      const res = await app.request(`/api/v1/clippings/${DOC}`, {
        method: 'PUT', headers, body: JSON.stringify({ items: [CLIP, bad] }),
      });
      expect(res.status).toBe(403);
    }
    const empty = await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json();
    expect(empty.items).toHaveLength(0);
    for (const clip of [{ ...CLIP, note: 'keep this' }, CLIP]) {
      expect((await app.request(`/api/v1/clippings/${DOC}`, {
        method: 'PUT', headers, body: JSON.stringify({ items: [clip] }),
      })).status).toBe(200);
    }
    const body = await (await app.request(`/api/v1/clippings/${DOC}`, { headers })).json();
    expect(body.items).toHaveLength(1);
    expect(body.items[0].note).toBe('keep this');
  });
});

it('upgrades existing clippings without losing data and resumes revisions after migration', () => {
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipping-migration-'));
  const db = openDatabase(':memory:');
  try {
    const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));
    for (const name of fs.readdirSync(migrationsDir).filter(name => name.endsWith('.sql') && name < '0010')) {
      fs.copyFileSync(path.join(migrationsDir, name), path.join(legacyDir, name));
    }
    migrate(db, legacyDir);
    db.exec("INSERT INTO users (id, username, key_hash, created_at) VALUES (1, 'legacy', 'test', 1)");
    db.prepare('INSERT INTO clippings (user_id, document, id, text, note, updated_at) VALUES (1, ?, ?, ?, ?, 1)')
      .run(DOC, CLIP.id, CLIP.text, 'preserved note');
    migrate(db);
    migrate(db); // restarting the server must not reapply the migration
    const row = db.prepare('SELECT text, note, revision, start_offset, end_offset FROM clippings').get()!;
    expect(row).toMatchObject({ text: CLIP.text, note: 'preserved note', start_offset: null, end_offset: null });
    expect(row.revision).toBeGreaterThan(0);
    db.exec('UPDATE clipping_sync_clock SET revision = revision + 1 WHERE id = 1');
    expect(db.prepare('SELECT revision FROM clipping_sync_clock').get()!.revision).toBeGreaterThan(row.revision);
  } finally {
    db.close();
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
});
