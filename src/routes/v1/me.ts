import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { AccountImportError, exportAccountData, importAccountData } from '../../models/account-data.js';
import { withTransaction, type DB } from '../../db/db.js';
import { invalidateAuthCache, sessionStillValid, type AppEnv } from '../../auth/middleware.js';
import { hashKey } from '../../auth/password.js';
import { deleteKosyncUserData } from '../account.js';
import { readTrackerCsv, trackerPreview, importTracker } from '../../models/tracker-import.js';
import { MAX_HISTORY_FILE, readHistoryFile, prepareHistory, historyPreview, importHistory, HistoryPageValidationError } from '../../models/koinsight-import.js';
import { autoPauseDays, setAutoPauseDays } from '../../models/pause.js';
import { goalTarget, goalYear, goalTimezone, readingGoals } from '../../models/reading-goals.js';
import { includeCrossPaperFinished, setIncludeCrossPaperFinished } from '../../models/crosspaper-counts.js';
import { claimMasterAccount, issueMasterToken, setSessionCookie } from '../auth.js';
import { decryptSecret } from '../../crypto/secrets.js';
import { validateSnapshot } from '../../models/reader-settings.js';

/**
 * The signed-in sync account, for the app (which signs in with the sync
 * username/password, not a website session): change its password, clear its
 * reading data, or delete it.
 */
export function meRoutes(db: DB, basePath = ''): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get('/account/crosspaper-counts', (c) => c.json({ include_finished: includeCrossPaperFinished(db, c.get('user').id) }));
  app.put('/account/crosspaper-counts', async (c) => {
    let include: unknown;
    try { include = (await c.req.json())?.include_finished; } catch { /* validated below */ }
    if (typeof include !== 'boolean') return c.json({ message: 'Send { include_finished: boolean }' }, 400);
    setIncludeCrossPaperFinished(db, c.get('user').id, include);
    return c.json({ include_finished: include });
  });

  app.get('/account/reader-settings', (c) => {
    c.header('Cache-Control', 'no-store');
    const row = db.prepare('SELECT snapshot, source_device, firmware_family, firmware_version, saved_at FROM reader_settings_snapshot WHERE user_id=?').get(c.get('user').id) as
      | { snapshot: string; source_device: string; firmware_family: string; firmware_version: string; saved_at: number } | undefined;
    return c.json(row ? { ...row, snapshot: JSON.parse(row.snapshot) } : { snapshot: null });
  });
  app.put('/account/reader-settings', async (c) => {
    c.header('Cache-Control', 'no-store');
    let body: Record<string, unknown>;
    try { body = await c.req.json(); } catch { return c.json({ message: 'Invalid JSON.' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ message: 'Invalid settings snapshot.' }, 400);
    const snapshot = validateSnapshot(body.snapshot);
    const fields = ['source_device', 'firmware_family', 'firmware_version'] as const;
    if (!snapshot || JSON.stringify(snapshot).length > 12_000 || fields.some(k => typeof body[k] !== 'string' || !body[k] || String(body[k]).length > 80 || /[\p{Cc}]/u.test(String(body[k])))) {
      return c.json({ message: 'Invalid settings snapshot.' }, 400);
    }
    const savedAt = Math.floor(Date.now() / 1000);
    db.prepare(`INSERT INTO reader_settings_snapshot (user_id,snapshot,source_device,firmware_family,firmware_version,saved_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET snapshot=excluded.snapshot, source_device=excluded.source_device,
      firmware_family=excluded.firmware_family, firmware_version=excluded.firmware_version, saved_at=excluded.saved_at`)
      .run(c.get('user').id, JSON.stringify(snapshot), String(body.source_device), String(body.firmware_family), String(body.firmware_version), savedAt);
    return c.json({ snapshot, source_device: body.source_device, firmware_family: body.firmware_family, firmware_version: body.firmware_version, saved_at: savedAt });
  });
  app.delete('/account/reader-settings', (c) => {
    c.header('Cache-Control', 'no-store');
    db.prepare('DELETE FROM reader_settings_snapshot WHERE user_id=?').run(c.get('user').id);
    return c.json({ snapshot: null });
  });

  app.get('/account/reading-goals', (c) => c.json(readingGoals(db, c.get('user').id, goalTimezone(c.req.query('tz')))));
  app.put('/account/reading-goals/:year', async (c) => {
    const raw = c.req.param('year');
    const year = Number(raw);
    let target: unknown;
    try { target = (await c.req.json())?.target; } catch { /* validated below */ }
    if (!/^\d{4}$/.test(raw) || !goalYear(year) || !goalTarget(target)) return c.json({ message: 'Choose a year from 2000–9999 and a goal of 1–10,000 books.' }, 400);
    db.prepare('INSERT INTO reading_goals (user_id,year,target) VALUES (?,?,?) ON CONFLICT(user_id,year) DO UPDATE SET target=excluded.target').run(c.get('user').id, year, target);
    return c.json(readingGoals(db, c.get('user').id, goalTimezone(c.req.query('tz'))));
  });
  app.delete('/account/reading-goals/:year', (c) => {
    const raw = c.req.param('year');
    const year = Number(raw);
    if (!/^\d{4}$/.test(raw) || !goalYear(year)) return c.json({ message: 'Choose a year from 2000–9999.' }, 400);
    db.prepare('DELETE FROM reading_goals WHERE user_id=? AND year=?').run(c.get('user').id, year);
    return c.json(readingGoals(db, c.get('user').id, goalTimezone(c.req.query('tz'))));
  });

  app.get('/account/export', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Content-Disposition', 'attachment; filename="crosspoint-sync-account.json"');
    return c.json(exportAccountData(db, c.get('user').id));
  });

  app.post('/account/import', bodyLimit({ maxSize: 50 * 1024 * 1024 }), async (c) => {
    let body;
    try { body = await c.req.json(); }
    catch { return c.json({ message: 'Invalid JSON archive.' }, 400); }
    if (!body || typeof body !== 'object' || !['empty', 'replace'].includes(body.mode)) {
      return c.json({ message: 'Choose import mode: empty or replace.' }, 400);
    }
    try {
      return c.json(importAccountData(db, c.get('user').id, body.archive, body.mode === 'replace'));
    } catch (error) {
      if (error instanceof AccountImportError) return c.json({ message: error.message }, error.status);
      throw error;
    }
  });

  app.on('POST', ['/account/import/history', '/account/import/koinsight'], bodyLimit({ maxSize: MAX_HISTORY_FILE + 1024 * 1024 }), async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      const form = await c.req.formData();
      const file = form.get('file');
      const timezone = form.get('timezone');
      if (!(file instanceof File) || typeof timezone !== 'string') {
        return c.json({ message: 'Choose a reading-history file and time zone.' }, 400);
      }
      const bytes = Buffer.from(await file.arrayBuffer());
      if (bytes.subarray(0, 16).toString() !== 'SQLite format 3\0' && bytes.subarray(0, 2).toString() !== 'PK') {
        const tracker = readTrackerCsv(bytes);
        if (c.req.query('preview') === '1') return c.json(trackerPreview(db, c.get('user').id, tracker));
        let choices: unknown;
        try { choices = JSON.parse(String(form.get('choices') ?? form.get('finishes'))); }
        catch { return c.json({ message: 'Review the books before importing.' }, 400); }
        return c.json(importTracker(db, c.get('user').id, tracker, choices));
      }
      const history = await readHistoryFile(bytes);
      const skippedReasons = history.skipped ?? { nonpositive_duration: 0, unknown_page_count: 0 };
      const skippedRecords = skippedReasons.nonpositive_duration + skippedReasons.unknown_page_count;
      const preview = c.req.query('preview') === '1';
      console.info(JSON.stringify({ msg: 'reading history file parsed', action: preview ? 'preview' : 'import',
        source: history.source ?? 'unknown', books: history.books.length, accepted_pages: history.pages.length,
        skipped_pages: skippedRecords, skipped_reasons: skippedReasons,
        adjusted_pages: history.adjusted_pages ?? 0 }));
      const prepared = prepareHistory(db, c.get('user').id, history, timezone);
      if (preview) return c.json({ kind: 'activity', source: history.source,
        skipped_records: skippedRecords, skipped_reasons: skippedReasons,
        adjusted_records: history.adjusted_pages ?? 0, ...historyPreview(prepared) });
      let finishes: unknown;
      try { finishes = JSON.parse(String(form.get('choices') ?? form.get('finishes'))); }
      catch { return c.json({ message: 'Review the finished books before importing.' }, 400); }
      return c.json(importHistory(db, c.get('user').id, prepared, finishes));
    } catch (error) {
      if (error instanceof AccountImportError) {
        console.warn(JSON.stringify({ msg: 'reading history import rejected',
          source: error instanceof HistoryPageValidationError ? error.source : 'unknown',
          reason: error instanceof HistoryPageValidationError ? error.reason : 'validation_error',
          rejected_records: error instanceof HistoryPageValidationError ? error.rejectedRecords : 0,
          action: c.req.query('preview') === '1' ? 'preview' : 'import' }));
        return c.json({ message: error.message }, error.status);
      }
      if (error instanceof TypeError) return c.json({ message: 'Invalid history upload.' }, 400);
      throw error;
    }
  });

  // New password, as the reader would send it: MD5 of the plain password.
  app.post('/account/password', async (c) => {
    const user = c.get('user');
    let key: unknown;
    try {
      key = ((await c.req.json()) as Record<string, unknown>).key;
    } catch {
      /* validated below */
    }
    if (typeof key !== 'string' || !/^[0-9a-f]{32}$/i.test(key)) {
      return c.json({ code: 2003, message: 'Send the new password as its MD5 (key)' }, 400);
    }
    // The token may have been replaced while the body was arriving.
    if (!sessionStillValid(db, c)) return c.json({ code: 2001, message: 'Not signed in' }, 401);
    const accountId = syncUser(user.id).account_id;
    let token: string | null = null;
    withTransaction(db, () => {
      db.prepare('UPDATE users SET key_hash = ? WHERE id = ?').run(hashKey((key as string).toLowerCase()), user.id);
      // Whoever had the old password could have read the token.
      if (accountId) token = issueMasterToken(db, accountId);
    });
    invalidateAuthCache(user.username);
    // Keep the browser that made the change signed in.
    if (accountId && c.get('account')?.id === accountId) setSessionCookie(c, db, accountId, basePath);
    // The app shows the new recovery token until the user saves it.
    return c.json({ username: user.username, token });
  });

  const syncUser = (id: number) =>
    db.prepare('SELECT id, username, account_id FROM users WHERE id = ?').get(id) as { id: number; username: string; account_id: number | null };

  // The recovery token (master login token) that resets this account's password
  // from the sign-in screen. null when it can't be shown: issued before tokens
  // were stored encrypted, or TOKEN_ENC_KEY is unset.
  app.get('/account/recovery-token', (c) => {
    c.header('Cache-Control', 'no-store');
    const accountId = claimMasterAccount(db, syncUser(c.get('user').id));
    const row = db.prepare('SELECT token_enc FROM accounts WHERE id = ?').get(accountId) as { token_enc: string | null };
    let token: string | null = null;
    try { token = row.token_enc ? decryptSecret(row.token_enc) : null; } catch { /* key changed: issue a new one */ }
    return c.json({ token });
  });

  // Issue a new recovery token, revoking the old one.
  // Issuing a new one also signs out every other browser, which may have used the old one.
  app.post('/account/recovery-token', (c) => {
    c.header('Cache-Control', 'no-store');
    const accountId = claimMasterAccount(db, syncUser(c.get('user').id));
    const token = issueMasterToken(db, accountId);
    if (c.get('account')?.id === accountId) setSessionCookie(c, db, accountId, basePath);
    return c.json({ token });
  });

  // Days without progress before a book in progress is paused (0 = never).
  app.get('/account/auto-pause', (c) => c.json({ days: autoPauseDays(db, c.get('user').id) }));

  app.put('/account/auto-pause', async (c) => {
    const user = c.get('user');
    let days: unknown;
    try {
      days = ((await c.req.json()) as Record<string, unknown>).days;
    } catch {
      /* validated below */
    }
    if (days !== null && !(Number.isInteger(days) && (days as number) >= 0 && (days as number) <= 365)) {
      return c.json({ code: 2003, message: 'Send { days: 0-365 } (0 = never, null = default)' }, 400);
    }
    setAutoPauseDays(db, user.id, days as number | null);
    return c.json({ days: autoPauseDays(db, user.id) });
  });

  // Wipe reading data (progress, clippings, stats, linked services) but keep the account.
  app.delete('/account/data', (c) => {
    const user = c.get('user');
    deleteKosyncUserData(db, user.id, user.username, { keepUser: true });
    return c.json({ deleted: true });
  });

  // Delete the account and everything in it.
  app.delete('/account', (c) => {
    const user = c.get('user');
    deleteKosyncUserData(db, user.id, user.username);
    return c.json({ deleted: true });
  });

  return app;
}
