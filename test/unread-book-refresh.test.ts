import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import type { HttpTransport } from '../src/connectors/types.js';
import { saveMatch, upsertAccount } from '../src/connectors/store.js';
import { upsertProgress } from '../src/routes/kosync.js';

const SEEKQUEL = 'https://api.seekquel.app/koreader';
const MIRROR = 'https://mirror.test';

function fakeTransport() {
  const calls: string[] = [];
  const answers = new Map<string, unknown>();
  const transport: HttpTransport = async (url) => {
    calls.push(url);
    const hit = [...answers.keys()].find((k) => url.includes(k));
    const body = hit ? answers.get(hit) : {};
    return { status: hit ? 200 : 404, text: async () => JSON.stringify(body), json: async () => body };
  };
  return { transport, calls, answer: (match: string, body: unknown) => answers.set(match, body) };
}

async function setup() {
  const fake = fakeTransport();
  const { app, db } = makeTestApp({}, { connectorTransport: fake.transport });
  const { username, headers } = await registerUser(app);
  const { id } = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
  // Connectors keyed by our document hash (Seekquel, a kosync mirror), and one that searches by title.
  upsertAccount(db, id, 'seekquel', { server: SEEKQUEL, key: 'ABCD-EFGH-IJKL-MNOP' }, 'Seekquel');
  upsertAccount(db, id, 'kosync', { server: MIRROR, username: 'reader', password: 'pw' }, null);
  upsertAccount(db, id, 'audiobookshelf', { server: 'abs.test', token: 'k' }, null);
  const matches = (document = DOC) =>
    db.prepare('SELECT connector_id, source FROM connector_matches WHERE user_id = ? AND document = ? ORDER BY connector_id')
      .all(id, document) as { connector_id: string; source: string }[];
  return { app, db, headers, userId: id, fake, matches };
}

const KEY = { TOKEN_ENC_KEY: 'a'.repeat(64) };
beforeEach(() => { Object.assign(process.env, KEY); resetEncryptionKeyCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); });

describe('progress requests for a book the server has never seen', () => {
  it('leaves no connector matches behind, and searches nothing by title', async () => {
    const { app, headers, fake, matches } = await setup();

    for (const route of [`/syncs/progress/${DOC}`, `/api/v1/progress/${DOC}`]) {
      const res = await app.request(route, { headers });
      expect(res.status).toBe(200);
    }

    expect(matches()).toEqual([]);
    expect(fake.calls.filter((u) => u.includes('abs.test'))).toEqual([]);
    // Seekquel only holds a place for a copy we sent it, so it isn't asked either.
    expect(fake.calls.filter((u) => u.startsWith(SEEKQUEL))).toEqual([]);
    // A kosync mirror can know a book first, so it still is.
    expect(fake.calls.filter((u) => u.startsWith(`${MIRROR}/syncs/progress/${DOC}`))).toHaveLength(2);
  });

  it('keeps the match when the pull brings the book in', async () => {
    const { app, headers, fake, matches } = await setup();
    fake.answer(`${MIRROR}/syncs/progress/${DOC}`, {
      document: DOC, progress: '/body/DocFragment[4]/body/p[2]', percentage: 0.5, device: 'KOReader',
      device_id: 'koreader-boox', timestamp: 1_760_000_000,
    });

    const got = (await (await app.request(`/syncs/progress/${DOC}`, { headers })).json()) as { percentage: number };

    expect(got.percentage).toBe(0.5);
    expect(matches()).toContainEqual({ connector_id: 'kosync', source: 'auto' });
  });

  it('drops a match an earlier request left for an unread book', async () => {
    const { app, db, headers, userId, matches } = await setup();
    saveMatch(db, userId, 'seekquel', DOC, { externalId: DOC, confidence: 1 }, 'auto');

    await app.request(`/syncs/progress/${DOC}`, { headers });

    expect(matches()).toEqual([]);
  });

  it('still matches a book the user has read', async () => {
    const { app, db, headers, userId, fake, matches } = await setup();
    upsertProgress(db, {
      userId, document: DOC, deviceId: 'crosspoint-a1b2c3', device: 'CrossPoint', percentage: 0.2,
      progress: '/body/p[2]', position: null, metadata: null, updatedAt: 1_760_000_000,
    });

    await app.request(`/syncs/progress/${DOC}`, { headers });

    expect(matches().map((m) => m.connector_id)).toContain('seekquel');
    expect(fake.calls.filter((u) => u.startsWith(`${SEEKQUEL}/syncs/progress/${DOC}`))).toHaveLength(1);
  });
});

describe('migration 0060', () => {
  it('drops automatic matches for unread books and keeps the rest', async () => {
    const { db, userId, matches } = await setup();
    const READ = 'b'.repeat(32);
    const UNREAD = 'c'.repeat(32);
    upsertProgress(db, {
      userId, document: READ, deviceId: 'crosspoint-a1b2c3', device: 'CrossPoint', percentage: 0.2,
      progress: '/body/p[2]', position: null, metadata: null, updatedAt: 1_760_000_000,
    });
    saveMatch(db, userId, 'seekquel', READ, { externalId: READ, confidence: 1 }, 'auto');
    saveMatch(db, userId, 'seekquel', UNREAD, { externalId: UNREAD, confidence: 1 }, 'auto');
    saveMatch(db, userId, 'audiobookshelf', UNREAD, null, 'none');
    saveMatch(db, userId, 'kindle', UNREAD, { externalId: 'B00X', confidence: 1 }, 'manual');

    const sql = fs.readFileSync(new URL('../migrations/0060_drop_unread_book_matches.sql', import.meta.url), 'utf8');
    db.exec(sql);

    expect(matches(READ)).toEqual([{ connector_id: 'seekquel', source: 'auto' }]);
    expect(matches(UNREAD)).toEqual([{ connector_id: 'kindle', source: 'manual' }]);
  });
});
