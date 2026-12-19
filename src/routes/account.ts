import crypto from 'node:crypto';
import { Hono } from 'hono';
import { deleteCookie } from 'hono/cookie';
import { withTransaction, type DB } from '../db/db.js';
import type { Config } from '../config.js';
import { masterAuth, type AppEnv } from '../auth/middleware.js';
import { hashKey, verifyKey } from '../auth/password.js';
import { invalidateAuthCache, sessionStillValid, USERS_BY_NAME_SQL } from '../auth/middleware.js';
import { SESSION_COOKIE } from '../auth/session.js';
import { issueMasterToken, setSessionCookie } from './auth.js';
import { nowSeconds } from '../models/sync.js';
import { USERNAME_RE } from './kosync.js';
import { revocations, revokeSoon } from '../connectors/revoke.js';

/** Permanently delete a kosync user's reading data, and (unless keepUser) the user. */
export function deleteKosyncUserData(db: DB, userId: number, username: string, { keepUser = false } = {}): void {
  // Credentials services issued for this account's links stop working too.
  const links = revocations(db, userId);
  withTransaction(db, () => {
    for (const table of [
      'sleep_backgrounds',
      'reading_goals',
      'microblog_clipping_selections',
      'microblog_clipping_posts',
      'readwise_books_session_exports',
      'readwise_books_matches',
      'readwise_books_state',
      'bookorbit_session_exports',
      'news_kagi_issues',
      'crosspaper_deliveries',
      'news_kagi_settings',
      'news_articles',
      'news_feeds',
      'opds_sources',
      'bookorbit_session_destination',
      'reading_sessions',
      'reader_history_pages',
      'stats_counter_snapshots',
      'stats_counter_days',
      'connector_queue',
      'epub_maps',
      'connector_matches',
      'connector_reveals',
      'connector_accounts',
      'stats_device_book',
      'stats_device_book_day',
      'stats_device_global',
      'stats_device_day',
      'clippings',
      'clipping_document_watermarks',
      'bookmarks',
      'document_aliases',
      'documents',
      'progress',
      'progress_samples',
      'progress_log',
    ]) {
      db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(userId);
    }
    if (!keepUser) db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  });
  revokeSoon(links, userId);
  invalidateAuthCache(username);
}

/**
 * Manage the CrossPoint Sync (KOSync) account linked under a master account.
 * This is a standard KOReader-compatible sync account: the user picks a username
 * and password, exactly like any kosync server, and enters them in their
 * reader's KOReader Sync settings. It is where reading data + connectors live.
 * A master account owns at most one; it can create a fresh one or link an
 * existing (e.g. device-created) one by proving ownership with its password.
 *
 * The reader sends MD5(password); we store PBKDF2(MD5(password)) in
 * users.key_hash, same as any kosync password. The plaintext is never stored.
 */

function md5(s: string): string {
  return crypto.createHash('md5').update(s).digest('hex');
}

export function accountRoutes(db: DB, config: Config): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', masterAuth(db));

  // Status of this account's linked kosync sync identity.
  app.get('/kosync', (c) => {
    const account = c.get('account');
    const row = db
      .prepare('SELECT username FROM users WHERE account_id = ?')
      .get(account.id) as { username: string } | undefined;
    return c.json({ linked: !!row, username: row?.username ?? null });
  });

  // Create a fresh CrossPoint Sync (KOSync) account with a user-chosen username
  // and password, then link it. Standard kosync: the reader uses the same creds.
  app.post('/kosync', async (c) => {
    const account = c.get('account');
    if (db.prepare('SELECT 1 FROM users WHERE account_id = ?').get(account.id)) {
      return c.json({ error: 'A sync account is already linked' }, 409);
    }
    let username: string | null = null;
    let password: string | null = null;
    try {
      const body = (await c.req.json()) as Record<string, unknown>;
      username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : null;
      password = typeof body.password === 'string' ? body.password : null;
    } catch {
      /* validation below */
    }
    if (!username || !USERNAME_RE.test(username)) {
      return c.json({ error: 'Invalid username' }, 400);
    }
    if (!password || password.length < 1 || password.length > 256) {
      return c.json({ error: 'Invalid password' }, 400);
    }
    if (db.prepare('SELECT 1 FROM users WHERE lower(username) = ?').get(username)) {
      return c.json({ error: 'That sync username is taken' }, 409);
    }
    db.prepare(
      'INSERT INTO users (username, key_hash, account_id, created_at) VALUES (?, ?, ?, ?)'
    ).run(username, hashKey(md5(password)), account.id, nowSeconds());
    return c.json({ username });
  });

  // Link an existing kosync account by proving ownership with its password.
  app.put('/kosync', async (c) => {
    const account = c.get('account');
    if (db.prepare('SELECT 1 FROM users WHERE account_id = ?').get(account.id)) {
      return c.json({ error: 'A sync account is already linked' }, 409);
    }
    let username: string | null = null;
    let password: string | null = null;
    try {
      const body = (await c.req.json()) as Record<string, unknown>;
      username = typeof body.username === 'string' ? body.username.trim() : null;
      password = typeof body.password === 'string' ? body.password : null;
    } catch {
      /* validation below */
    }
    if (!username || !password) {
      return c.json({ error: 'Username and password required' }, 400);
    }
    const rows = db.prepare(USERS_BY_NAME_SQL).all(username, username) as { id: number; key_hash: string; account_id: number | null }[];
    // The device sends MD5(password); the web form takes the plain password.
    const row = rows.find((r) => verifyKey(md5(password!), r.key_hash));
    if (!row) {
      return c.json({ error: 'Invalid sync account credentials' }, 401);
    }
    // Every sync account has a master account; proving its password moves it
    // here (that password signs into the old one anyway), and the old one,
    // left empty, is removed along with its token.
    db.prepare('UPDATE users SET account_id = ? WHERE id = ?').run(account.id, row.id);
    if (row.account_id && row.account_id !== account.id) {
      db.prepare('DELETE FROM accounts WHERE id = ?').run(row.account_id);
    }
    return c.json({ linked: true, username });
  });

  // Detach the kosync account (data stays; it just becomes an orphan again).
  app.delete('/kosync', (c) => {
    const account = c.get('account');
    db.prepare('UPDATE users SET account_id = NULL WHERE account_id = ?').run(account.id);
    return c.json({ linked: false });
  });

  // Permanently delete the linked kosync account and ALL its reading data.
  app.delete('/kosync/data', (c) => {
    const account = c.get('account');
    const row = db
      .prepare('SELECT id, username FROM users WHERE account_id = ?')
      .get(account.id) as { id: number; username: string } | undefined;
    if (!row) return c.json({ error: 'No sync account linked' }, 409);
    deleteKosyncUserData(db, row.id, row.username);
    return c.json({ deleted: true });
  });

  // Permanently delete the master account, its linked kosync account, and all
  // reading data. Signs the browser out.
  app.delete('/', (c) => {
    const account = c.get('account');
    const kosync = db
      .prepare('SELECT id, username FROM users WHERE account_id = ?')
      .get(account.id) as { id: number; username: string } | undefined;
    if (kosync) deleteKosyncUserData(db, kosync.id, kosync.username);
    db.prepare('DELETE FROM accounts WHERE id = ?').run(account.id);
    deleteCookie(c, SESSION_COOKIE, { path: config.basePath || '/' });
    return c.json({ deleted: true });
  });

  // Change the password of the linked kosync account (reader must be updated).
  app.post('/kosync/password', async (c) => {
    const account = c.get('account');
    const row = db
      .prepare('SELECT id, username FROM users WHERE account_id = ?')
      .get(account.id) as { id: number; username: string } | undefined;
    if (!row) return c.json({ error: 'No sync account linked' }, 409);
    let password: string | null = null;
    try {
      const body = (await c.req.json()) as Record<string, unknown>;
      password = typeof body.password === 'string' ? body.password : null;
    } catch {
      /* validation below */
    }
    if (!password || password.length < 1 || password.length > 256) {
      return c.json({ error: 'Invalid password' }, 400);
    }
    // The token may have been replaced while the body was arriving.
    if (!sessionStillValid(db, c)) return c.json({ error: 'Not signed in' }, 401);
    let token = '';
    withTransaction(db, () => {
      db.prepare('UPDATE users SET key_hash = ? WHERE id = ?').run(hashKey(md5(password!)), row.id);
      // Whoever had the old password could have read the token.
      token = issueMasterToken(db, account.id);
    });
    invalidateAuthCache(row.username);
    setSessionCookie(c, db, account.id, config.basePath);
    // The page shows the new token: the one the user saved no longer works.
    return c.json({ username: row.username, token });
  });

  return app;
}
