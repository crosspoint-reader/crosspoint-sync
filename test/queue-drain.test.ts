import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { migrate, openDatabase } from '../src/db/db.js';
import { enqueue } from '../src/connectors/queue.js';
import { drainQueue } from '../src/connectors/runner.js';
import { upsertAccount } from '../src/connectors/store.js';
import { resetEncryptionKeyCache } from '../src/crypto/secrets.js';
import type { HttpTransport } from '../src/connectors/types.js';

beforeEach(() => { process.env.TOKEN_ENC_KEY = 'a'.repeat(64); resetEncryptionKeyCache(); });
afterEach(() => { delete process.env.TOKEN_ENC_KEY; resetEncryptionKeyCache(); });

it("never holds one user's events behind another user's hung server", async () => {
  const db = openDatabase(':memory:');
  migrate(db);
  for (const [id, server] of [[1, 'hung.test'], [2, 'fine.test']] as const) {
    db.prepare("INSERT INTO users (id, username, key_hash, created_at) VALUES (?, ?, 'h', 0)").run(id, `u${id}`);
    upsertAccount(db, id, 'kosync', { server, username: 'u', password: 'p' }, null);
    enqueue(db, id, 'kosync', { kind: 'progress', document: 'a'.repeat(32), percentage: 0.5, progress: '/body', timestamp: 1 }, 'progress', 1);
  }
  let release!: () => void;
  const hung = new Promise<void>((resolve) => { release = resolve; });
  const http: HttpTransport = async (url) => {
    if (url.includes('hung.test')) await hung;
    return { status: 200, headers: new Headers(), body: null, text: async () => '{}', json: async () => ({}) };
  };
  const drain = drainQueue(db, http, 50, 10);
  const status = (user: number) => (db.prepare('SELECT status FROM connector_queue WHERE user_id = ?').get(user) as { status: string }).status;
  await vi.waitFor(() => expect(status(2)).toBe('done'));
  expect(status(1)).toBe('pending');
  release();
  await drain;
  expect(status(1)).toBe('done');
  db.close();
});
