import { afterEach, beforeEach, expect, it } from 'vitest';
import { makeTestApp, registerUser } from './helpers.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import { isAttemptable } from '../src/connectors/fanout.js';
import { getConnector } from '../src/connectors/registry.js';
import { resolveMatch } from '../src/connectors/runner.js';
import { getMatch, saveMatch, upsertAccount } from '../src/connectors/store.js';

beforeEach(() => {
  process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
  resetEncryptionKeyCache();
});
afterEach(() => {
  delete process.env.TOKEN_ENC_KEY;
  resetEncryptionKeyCache();
});

it.each([
  ['CrossPaper Nov 16 2026', null],
  [null, 'CrossPaper Nov 16 2026.epub'],
])('does not match a CrossPaper edition identified by title or filename', async (title, filename) => {
  const { app, db } = makeTestApp();
  const user = await registerUser(app);
  const userId = Number(db.prepare('SELECT id FROM users WHERE username = ?').get(user.username)!.id);
  const document = 'p'.repeat(32);
  db.prepare('INSERT INTO documents (user_id, document, title, author, filename, updated_at) VALUES (?, ?, ?, ?, ?, 0)')
    .run(userId, document, title, 'CrossPoint', filename);
  upsertAccount(db, userId, 'hardcover', { token: 'hc' }, null);
  const connector = getConnector('hardcover')!;
  expect(isAttemptable(db, userId, connector, document)).toBe(false);

  const unexpectedRequest = async (): Promise<never> => { throw new Error('external lookup attempted'); };
  expect(await resolveMatch(db, connector.id, userId, document, unexpectedRequest)).toBeNull();
  expect(getMatch(db, userId, connector.id, document)).toBeNull();
  db.close();
});

it('does not reuse an existing external match for a CrossPaper edition', async () => {
  const { app, db } = makeTestApp();
  const user = await registerUser(app);
  const userId = Number(db.prepare('SELECT id FROM users WHERE username = ?').get(user.username)!.id);
  const document = 'p'.repeat(32);
  db.prepare('INSERT INTO documents (user_id, document, title, author, updated_at) VALUES (?, ?, ?, ?, 0)')
    .run(userId, document, 'CrossPaper Nov 16 2026', 'CrossPoint');
  upsertAccount(db, userId, 'hardcover', { token: 'hc' }, null);
  saveMatch(db, userId, 'hardcover', document, { externalId: '42', confidence: 1 }, 'auto');

  expect(isAttemptable(db, userId, getConnector('hardcover')!, document)).toBe(false);
  expect(await resolveMatch(db, 'hardcover', userId, document, async () => { throw new Error('external lookup attempted'); })).toBeNull();
  db.close();
});
