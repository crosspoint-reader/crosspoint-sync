import crypto from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { DB } from '../db/db.js';
import { md5Hex, verifyKey } from './password.js';
import { SESSION_COOKIE, SESSIONS_EXPORT_PURPOSE, verifySession } from './session.js';

export interface AuthedUser {
  id: number;
  username: string;
}

export interface AuthedAccount {
  id: number;
  handle: string;
}

export type AppEnv = {
  Bindings: {
    /** Present when served by @hono/node-server; omitted by Hono's in-memory test helper. */
    incoming?: { socket?: { remoteAddress?: string } };
  };
  Variables: {
    /** The kosync sync identity that owns the reading data (device or resolved from web session). */
    user: AuthedUser;
    /** The master ("general login") account, set on web-session routes. */
    account: AuthedAccount;
  };
};

/**
 * Every account matching a username case-insensitively, exact case first. Bind
 * the username twice. Accounts differing only by case exist from before
 * usernames were lowercased, so callers try each row's key rather than the first.
 */
export const USERS_BY_NAME_SQL =
  'SELECT * FROM users WHERE lower(username) = lower(?) ORDER BY username = ? DESC, id';

/** kosync-style error bodies; firmware already parses these shapes. */
export function kosyncError(c: Context, status: 401 | 402 | 403, code: number, message: string) {
  return c.json({ code, message }, status);
}

// Verifying PBKDF2 on every request is wasteful; cache successful (user, key) pairs.
const verifiedCache = new Map<string, string>(); // username -> md5Key
const VERIFIED_CACHE_MAX = 10_000;

export function invalidateAuthCache(username: string): void {
  verifiedCache.delete(username);
}

// Why a device was rejected, without the key itself: JSON-quoting the username
// exposes stray whitespace/control chars; the key's shape shows MD5 vs raw.
function logAuthFailure(username: string, key: string, reason: string): void {
  console.warn(
    JSON.stringify({
      msg: 'kosync auth failed',
      reason,
      username,
      keyLength: key.length,
      keyIsMd5: /^[0-9a-f]{32}$/i.test(key),
    })
  );
}

/** The sync account a username and key (MD5 or raw password) belong to, or null. */
export function keyVerifier(db: DB): (username: string, key: string) => AuthedUser | null {
  const getUsers = db.prepare(USERS_BY_NAME_SQL);
  return (username, key) => {
    const rows = getUsers.all(username, username) as { id: number; username: string; key_hash: string }[];
    if (rows.length === 0) {
      logAuthFailure(username, key, 'no such user');
      return null;
    }
    // Stock kosync clients send x-auth-key as MD5(password); some third-party
    // clients (e.g. BookOrbit) send the raw password. Stored hashes are always
    // PBKDF2 of the MD5 form, so fall back to hashing the key before rejecting.
    const row = rows.find(
      (r) => verifiedCache.get(r.username) === key || verifyKey(key, r.key_hash) || verifyKey(md5Hex(key), r.key_hash)
    );
    if (!row) {
      logAuthFailure(username, key, 'wrong key');
      return null;
    }
    if (verifiedCache.get(row.username) !== key) {
      if (verifiedCache.size >= VERIFIED_CACHE_MAX) {
        verifiedCache.clear();
      }
      verifiedCache.set(row.username, key);
    }
    return { id: row.id, username: row.username };
  };
}

export function authMiddleware(db: DB): MiddlewareHandler<AppEnv> {
  const verify = keyVerifier(db);
  return async (c, next) => {
    const username = c.req.header('x-auth-user');
    const key = c.req.header('x-auth-key');
    const user = username && key ? verify(username, key) : null;
    if (!user) return kosyncError(c, 401, 2001, 'Unauthorized');
    c.set('user', user);
    await next();
  };
}

/** A short fingerprint of the stored master token hash, carried in session cookies. */
export function tokenFingerprint(tokenHash: string): string {
  return crypto.createHash('sha256').update(tokenHash).digest('base64url').slice(0, 16);
}

/**
 * The master account a session cookie signs in. A session ends when the master
 * token it was signed with is replaced; cookies from before fingerprints still pass.
 */
export function sessionAccount(db: DB, cookie: string | undefined): { id: number; handle: string } | null {
  const session = verifySession(cookie);
  if (!session) return null;
  const row = db.prepare('SELECT id, handle, token_hash FROM accounts WHERE id = ?').get(session.uid) as
    | { id: number; handle: string; token_hash: string }
    | undefined;
  if (!row || (session.tk && session.tk !== tokenFingerprint(row.token_hash))) return null;
  return { id: row.id, handle: row.handle };
}

/**
 * For a handler that awaited the request body: whether what authorized it still does.
 * A session cookie must still sign in the same account; a header key must still match
 * the stored password (checked against the database, not the verified-key cache).
 */
export function sessionStillValid(db: DB, c: Context<AppEnv>): boolean {
  const account = c.get('account');
  if (account) return sessionAccount(db, getCookie(c, SESSION_COOKIE))?.id === account.id;
  const key = c.req.header('x-auth-key');
  if (key === undefined) return true;
  const row = db.prepare('SELECT key_hash FROM users WHERE id = ?').get(c.get('user').id) as { key_hash: string } | undefined;
  return !!row && (verifyKey(key, row.key_hash) || verifyKey(md5Hex(key), row.key_hash));
}

/**
 * Require a valid master ("general login") session cookie. Sets `account`.
 * Used for the /account management surface (kosync link, master token rotate).
 */
export function masterAuth(db: DB): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const row = sessionAccount(db, getCookie(c, SESSION_COOKIE));
    if (!row) return kosyncError(c, 401, 2001, 'Not signed in');
    c.set('account', row);
    await next();
  };
}

/**
 * Accept EITHER a web session cookie OR the device x-auth headers, resolving to
 * the kosync sync identity that owns the reading data. Used for the /api/v1
 * surface so both the browser and the firmware reach the same endpoints:
 *  - device: x-auth headers -> the kosync user directly.
 *  - web: master session cookie -> the account's linked native kosync user.
 * A signed-in master account with no kosync account linked yet gets 409 (the
 * web UI prompts to create/link one before showing data).
 */
export function sessionOrKeyAuth(db: DB): MiddlewareHandler<AppEnv> {
  const headerAuth = authMiddleware(db);
  const getKosyncForAccount = db.prepare(
    'SELECT id, username FROM users WHERE account_id = ?'
  );
  const getUser = db.prepare('SELECT id, username FROM users WHERE id = ?');
  return async (c, next) => {
    c.header('Cache-Control', 'no-store');
    // A link from GET /stats/sessions/export-link: readers download it to the SD card with no headers.
    const exportToken = c.req.query('export_token');
    if (exportToken !== undefined) {
      const token = c.req.method === 'GET' && c.req.path.endsWith('/stats/sessions/export')
        ? verifySession(exportToken, process.env, SESSIONS_EXPORT_PURPOSE) : null;
      const user = token && (getUser.get(token.uid) as { id: number; username: string } | undefined);
      if (!user) return kosyncError(c, 401, 2001, 'Unauthorized');
      c.set('user', user);
      return next();
    }
    // An app/device explicitly selects its sync account. A browser cookie left
    // by the web dashboard must not override that choice (or mask a bad key).
    if (c.req.header('x-auth-user') !== undefined || c.req.header('x-auth-key') !== undefined) {
      return headerAuth(c, next);
    }
    {
      const account = sessionAccount(db, getCookie(c, SESSION_COOKIE));
      if (account) {
        c.set('account', account);
        const kosync = getKosyncForAccount.get(account.id) as
          | { id: number; username: string }
          | undefined;
        if (!kosync) {
          return c.json({ code: 2005, message: 'No sync account linked' }, 409);
        }
        c.set('user', kosync);
        return next();
      }
    }
    return headerAuth(c, next);
  };
}

/** Minimal in-memory per-IP fixed-window rate limiter. */
export function rateLimiter(limitPerMinute: number): MiddlewareHandler {
  const hits = new Map<string, { windowStart: number; count: number }>();
  return async (c, next) => {
    if (limitPerMinute <= 0) return next();
    const ip =
      c.req.header('cf-connecting-ip') ??
      c.req.header('x-forwarded-for')?.split(',')[0].trim() ??
      'unknown';
    const now = Date.now();
    const entry = hits.get(ip);
    if (!entry || now - entry.windowStart >= 60_000) {
      if (hits.size > 50_000) hits.clear();
      hits.set(ip, { windowStart: now, count: 1 });
    } else {
      entry.count++;
      if (entry.count > limitPerMinute) {
        return c.json({ code: 2001, message: 'Too many requests' }, 429);
      }
    }
    await next();
  };
}
