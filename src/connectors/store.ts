import { bookorbitDestination } from '../models/reading-sessions.js';
import { withTransaction, type DB } from '../db/db.js';
import { nowSeconds } from '../models/sync.js';
import { decryptSecret, encryptSecret } from '../crypto/secrets.js';
import { getConnector } from './registry.js';
import { SAVE_CREDENTIAL, type Connector, type Credential, type DataKind, type DocumentMeta, type Match, type SavableCredential } from './types.js';
import { destinationForPost, selectedMicroblogDestination } from './microblog-destinations.js';
import { baseUrl } from './audiobookshelf.js';
import { purgeStatsQueue } from './queue.js';

export interface AccountRow {
  user_id: number;
  connector_id: string;
  cred_enc: string;
  account_label: string | null;
  status: string;
  enabled: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export function upsertAccount(
  db: DB,
  userId: number,
  connectorId: string,
  cred: Credential,
  accountLabel: string | null,
  now = nowSeconds()
): void {
  const enc = encryptSecret(JSON.stringify(cred));
  const previous = connectorId === 'bookorbit' || connectorId === 'microblog' || connectorId === 'seekquel'
    ? getAccount(db, userId, connectorId)
    : null;
  let changedSeekquelAccount = false;
  if (connectorId === 'seekquel' && previous) {
    try {
      const old = decryptCredential(previous);
      changedSeekquelAccount = old.server !== cred.server || old.key !== cred.key;
    } catch {
      changedSeekquelAccount = true;
    }
  }
  let changedMicroblogAccount = false;
  let verifyMicroblogPosts = false;
  if (connectorId === 'microblog' && previous) {
    try {
      const old = decryptCredential(previous);
      if (old.token !== cred.token) {
        // Existing installs may have published before destination discovery was
        // added. Location URLs provide a conservative same-blog identity hint.
        const posts = db.prepare('SELECT url,destination FROM microblog_clipping_posts WHERE user_id=?')
          .all(userId) as { url: string | null; destination: string | null }[];
        const origins = new Set(posts.flatMap((r) => { try { return r.url ? [new URL(r.url).origin + '/'] : []; } catch { return []; } }));
        const oldDestination = old.microblogDestination ?? (origins.size === 1 ? [...origins][0] : null);
        const available = Array.isArray(cred.microblogDestinations) ? cred.microblogDestinations as { uid?: string }[] : [];
        const availableBlogs = available.flatMap((d) => typeof d?.uid === 'string'
          ? [{ uid: d.uid, name: d.uid, isDefault: false }] : []);
        const accessibleLegacyPost = posts.some((p) => !p.destination && p.url && destinationForPost(p.url, availableBlogs));
        const selectedBlog = selectedMicroblogDestination(db, userId);
        if (accessibleLegacyPost || available.some((d) => d.uid === oldDestination || d.uid === selectedBlog || posts.some((p) => p.destination === d.uid))) changedMicroblogAccount = false;
        else if (oldDestination && cred.microblogDestination) changedMicroblogAccount = oldDestination !== cred.microblogDestination;
        else verifyMicroblogPosts = true;
      }
    } catch { verifyMicroblogPosts = true; }
  }
  let sameOrbitAccount = false;
  if (previous) {
    try {
      const old = decryptCredential(previous);
      sameOrbitAccount = baseUrl(String(old.server)) === baseUrl(String(cred.server)) && old.username === cred.username;
    } catch { /* Reconnecting also recovers an unreadable old credential. */ }
  }
  withTransaction(db, () => {
    if (changedSeekquelAccount) purgeStatsQueue(db, userId, connectorId);
    if (verifyMicroblogPosts) {
      // Retain URL/destination/history. Publication validates access to each
      // original blog and its source URL before any further update.
      db.prepare("DELETE FROM connector_queue WHERE user_id=? AND connector_id='microblog'").run(userId);
    }
    if (changedMicroblogAccount) {
      // A new token's default blog cannot prove that older collections should
      // be forgotten. Only explicit unlink erases their publication history.
      for (const table of ['connector_matches', 'connector_queue']) db.prepare(`DELETE FROM ${table} WHERE user_id=? AND connector_id='microblog'`).run(userId);
      db.prepare("UPDATE connector_accounts SET options='{}' WHERE user_id=? AND connector_id='microblog'").run(userId);
    }
    db.prepare(
      `INSERT INTO connector_accounts
         (user_id, connector_id, cred_enc, account_label, status, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'ok', 1, ?, ?)
       ON CONFLICT(user_id, connector_id) DO UPDATE SET
         cred_enc = excluded.cred_enc,
         account_label = excluded.account_label,
         status = 'ok',
         enabled = 1,
         last_error = NULL,
         updated_at = excluded.updated_at`
    ).run(userId, connectorId, enc, accountLabel, now, now);
    if (connectorId === 'readwise-reader') {
      const state = db.prepare('SELECT cutover FROM readwise_books_state WHERE user_id=?').get(userId);
      db.prepare(`UPDATE connector_accounts SET options=json_set(CASE WHEN json_valid(options) THEN options ELSE '{}' END,
        '$.books_sessions_enabled', json('false'), '$.books_sessions_cutover', ?) WHERE user_id=? AND connector_id=?`)
        .run(String(state?.cutover ?? ''), userId, connectorId);
    }
    if (connectorId === 'bookorbit') {
      db.prepare(`INSERT INTO bookorbit_session_destination VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET destination=excluded.destination`)
        .run(userId, bookorbitDestination(cred));
      // A replacement account must not inherit sessions or external book IDs.
      db.prepare('DELETE FROM bookorbit_stats_sync WHERE user_id = ?').run(userId);
      if (previous && !sameOrbitAccount) {
        for (const table of ['connector_matches', 'connector_queue', 'epub_maps']) {
          db.prepare(`DELETE FROM ${table} WHERE user_id = ? AND connector_id = ?`).run(userId, connectorId);
        }
      }
    }
  });
}

export function getAccount(db: DB, userId: number, connectorId: string): AccountRow | null {
  return (
    (db
      .prepare('SELECT * FROM connector_accounts WHERE user_id = ? AND connector_id = ?')
      .get(userId, connectorId) as AccountRow | undefined) ?? null
  );
}

/** False once the link was replaced or removed. A token the connector refreshed saves onto the row it was read from, so it still counts. */
export function stillLinkedAs(db: DB, account: AccountRow): boolean {
  return getAccount(db, account.user_id, account.connector_id)?.cred_enc === account.cred_enc;
}

export function listAccounts(db: DB, userId: number): AccountRow[] {
  return db
    .prepare('SELECT * FROM connector_accounts WHERE user_id = ?')
    .all(userId) as unknown as AccountRow[];
}

/** Decrypt an account's credential. With `db`, it can save itself back (see SAVE_CREDENTIAL). */
export function decryptCredential(row: AccountRow, db?: DB): Credential {
  const cred = JSON.parse(decryptSecret(row.cred_enc)) as SavableCredential;
  if (db) {
    cred[SAVE_CREDENTIAL] = () => {
      const enc = encryptSecret(JSON.stringify(cred));
      // Only over the credential this copy was read from: a link replaced meanwhile keeps its own.
      const saved = db.prepare('UPDATE connector_accounts SET cred_enc = ?, updated_at = ? WHERE user_id = ? AND connector_id = ? AND cred_enc = ?').run(
        enc, nowSeconds(), row.user_id, row.connector_id, row.cred_enc
      );
      if (saved.changes) row.cred_enc = enc;
    };
  }
  return cred;
}

export function deleteAccount(db: DB, userId: number, connectorId: string): void {
  if (connectorId === 'microblog') {
    for (const table of ['microblog_clipping_selections', 'microblog_clipping_posts']) db.prepare(`DELETE FROM ${table} WHERE user_id=?`).run(userId);
  }
  db.prepare('DELETE FROM connector_accounts WHERE user_id = ? AND connector_id = ?').run(
    userId,
    connectorId
  );
}

export function setAccountStatus(
  db: DB,
  userId: number,
  connectorId: string,
  status: string,
  error: string | null,
  now = nowSeconds()
): void {
  db.prepare(
    'UPDATE connector_accounts SET status = ?, last_error = ?, updated_at = ? WHERE user_id = ? AND connector_id = ?'
  ).run(status, error, now, userId, connectorId);
}

export type OptionValues = Record<string, boolean | string>;

/** This user's options for a connector: what they set, over the connector's defaults. */
export function connectorOptions(db: DB, userId: number, conn: Connector): OptionValues {
  const row = db.prepare('SELECT options FROM connector_accounts WHERE user_id = ? AND connector_id = ?')
    .get(userId, conn.id) as { options: string | null } | undefined;
  let saved: OptionValues = {};
  try {
    saved = row?.options ? (JSON.parse(row.options) as OptionValues) : {};
  } catch {
    saved = {};
  }
  return Object.fromEntries((conn.options ?? []).map((o) => [o.key, saved?.[o.key] ?? o.default]));
}

export function setConnectorOptions(db: DB, userId: number, connectorId: string, options: OptionValues, now = nowSeconds()): void {
  db.prepare('UPDATE connector_accounts SET options = ?, updated_at = ? WHERE user_id = ? AND connector_id = ?')
    .run(JSON.stringify(options), now, userId, connectorId);
}

/** Whether this connector should get `kind` events for this user: it carries them and no option turned them off. */
export function carriesFor(db: DB, userId: number, conn: Connector, kind: DataKind): boolean {
  if (!conn.carries.includes(kind)) return false;
  const gate = conn.options?.find((o) => o.gates === kind);
  return !gate || connectorOptions(db, userId, conn)[gate.key] === true;
}

/** All connector accounts that are linked, enabled, and healthy for fan-out. */
export function activeConnectorIds(db: DB, userId: number): string[] {
  return (
    db
      .prepare(
        `SELECT connector_id FROM connector_accounts WHERE user_id = ? AND enabled = 1 AND status != 'error'`
      )
      .all(userId) as { connector_id: string }[]
  ).map((r) => r.connector_id);
}

export interface MatchRow {
  user_id: number;
  connector_id: string;
  document: string;
  external_id: string | null;
  external_edition: string | null;
  confidence: number;
  source: string;
  query_used: string | null;
  matched_title: string | null;
  matched_author: string | null;
  push_note: string | null;
  first_pull_pending: number;
  updated_at: number;
}

// How a match was resolved. 'sidecar' = an exact service id the device sent in
// the book's plugin sidecar; it outranks fuzzy 'auto' search but yields to a
// user's 'manual' pick.
export type MatchSource = 'auto' | 'manual' | 'none' | 'sidecar';

export function getMatch(
  db: DB,
  userId: number,
  connectorId: string,
  document: string
): MatchRow | null {
  return (
    (db
      .prepare(
        'SELECT * FROM connector_matches WHERE user_id = ? AND connector_id = ? AND document = ?'
      )
      .get(userId, connectorId, document) as MatchRow | undefined) ?? null
  );
}

export function saveMatch(
  db: DB,
  userId: number,
  connectorId: string,
  document: string,
  match: Match | null,
  source: MatchSource,
  now = nowSeconds()
): void {
  const before = getMatch(db, userId, connectorId, document)?.external_id;
  db.prepare(
    `INSERT INTO connector_matches
       (user_id, connector_id, document, external_id, external_edition, confidence, source, query_used, matched_title, matched_author, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, connector_id, document) DO UPDATE SET
       external_id = excluded.external_id,
       external_edition = excluded.external_edition,
       confidence = excluded.confidence,
       source = excluded.source,
       query_used = excluded.query_used,
       matched_title = excluded.matched_title,
       matched_author = excluded.matched_author,
       -- a book that stays unmatched keeps the note on where its clippings went
       push_note = CASE WHEN excluded.external_id IS NULL AND connector_matches.external_id IS NULL
                         AND excluded.source = connector_matches.source THEN connector_matches.push_note ELSE NULL END,
       snapshot = CASE WHEN connector_matches.connector_id = 'hardcover'
                         AND excluded.external_id = connector_matches.external_id THEN connector_matches.snapshot ELSE NULL END,
       anchor = CASE WHEN excluded.external_id IS connector_matches.external_id THEN connector_matches.anchor ELSE NULL END,
       updated_at = excluded.updated_at`
  ).run(
    userId,
    connectorId,
    document,
    match?.externalId ?? null,
    match?.externalEdition ?? null,
    match?.confidence ?? 0,
    source,
    match?.queryUsed ?? null,
    connectorId === 'readwise-reader' ? match?.title ?? null : null,
    connectorId === 'readwise-reader' ? match?.author ?? null : null,
    now
  );
  // Clippings delivered to the old book never reached the new one.
  if (before != null && match?.externalId != null && match.externalId !== before) {
    db.prepare(
      `DELETE FROM connector_queue WHERE user_id = ? AND connector_id = ? AND document = ?
         AND status = 'done' AND kind LIKE 'highlight:%'`
    ).run(userId, connectorId, document);
  }
}

/**
 * Pre-seed the match cache from the exact service ids a device sent in a book's
 * plugin sidecar (`externalIds`, keyed by connector id). This lets the runner
 * push to the right record without a fuzzy title search. Only connectors that
 * exist are seeded. A user's manual pick is never overwritten; an unchanged id
 * is left alone so its updated_at (and any richer edition) survives.
 */
export function seedSidecarMatches(
  db: DB,
  userId: number,
  document: string,
  externalIds: Record<string, string>,
  connectorExists: (id: string) => boolean,
  now = nowSeconds()
): void {
  for (const [connectorId, externalId] of Object.entries(externalIds)) {
    if (!externalId || !connectorExists(connectorId)) continue;
    const existing = getMatch(db, userId, connectorId, document);
    if (existing && existing.source === 'manual') continue; // respect user choice
    if (existing && existing.external_id === externalId && existing.source === 'sidecar') continue;
    saveMatch(
      db,
      userId,
      connectorId,
      document,
      { externalId, confidence: 1 },
      'sidecar',
      now
    );
  }
}

/** Record (or clear) a per-book push condition for the review UI. */
/** Mark whether a new match still needs its pull before its first push. */
export function setFirstPullPending(db: DB, userId: number, connectorId: string, document: string, pending: boolean): void {
  db.prepare('UPDATE connector_matches SET first_pull_pending = ? WHERE user_id = ? AND connector_id = ? AND document = ?')
    .run(pending ? 1 : 0, userId, connectorId, document);
}

export function setMatchNote(
  db: DB,
  userId: number,
  connectorId: string,
  document: string,
  note: string | null
): void {
  db.prepare(
    'UPDATE connector_matches SET push_note = ? WHERE user_id = ? AND connector_id = ? AND document = ?'
  ).run(note, userId, connectorId, document);
}

/** Replace a match's edition only if it still holds the one the caller saw. */
export function replaceMatchEdition(
  db: DB, userId: number, connectorId: string, document: string, externalId: string, from: string, to: string
): void {
  const changed = db.prepare(
    `UPDATE connector_matches SET external_edition = ?
     WHERE user_id = ? AND connector_id = ? AND document = ? AND external_id = ? AND external_edition = ?`
  ).run(to, userId, connectorId, document, externalId, from).changes;
  if (changed) {
    db.prepare('DELETE FROM epub_maps WHERE user_id = ? AND connector_id = ? AND external_id = ?')
      .run(userId, connectorId, externalId);
  }
}

/** A connector's last-seen remote position on a matched book (Spotify), or null. */
export function getMatchSnapshot<T>(db: DB, userId: number, connectorId: string, externalId: string): T | null {
  const row = db.prepare(
    'SELECT snapshot FROM connector_matches WHERE user_id = ? AND connector_id = ? AND external_id = ? AND snapshot IS NOT NULL LIMIT 1'
  ).get(userId, connectorId, externalId) as { snapshot: string } | undefined;
  return row ? (JSON.parse(row.snapshot) as T) : null;
}

export function setMatchSnapshot(db: DB, userId: number, connectorId: string, externalId: string, snapshot: unknown): void {
  db.prepare('UPDATE connector_matches SET snapshot = ? WHERE user_id = ? AND connector_id = ? AND external_id = ?')
    .run(JSON.stringify(snapshot), userId, connectorId, externalId);
}

/** A matched audiobook's calibration: reading position `text` is listening position `audio` (0..1 each). */
export interface MatchAnchor { text: number; audio: number }

export function getMatchAnchor(db: DB, userId: number, connectorId: string, externalId: string): MatchAnchor | null {
  const row = db.prepare(
    'SELECT anchor FROM connector_matches WHERE user_id = ? AND connector_id = ? AND external_id = ? AND anchor IS NOT NULL LIMIT 1'
  ).get(userId, connectorId, externalId) as { anchor: string } | undefined;
  return row ? (JSON.parse(row.anchor) as MatchAnchor) : null;
}

export function setMatchAnchor(db: DB, userId: number, connectorId: string, document: string, anchor: MatchAnchor | null): void {
  db.prepare('UPDATE connector_matches SET anchor = ? WHERE user_id = ? AND connector_id = ? AND document = ?')
    .run(anchor ? JSON.stringify(anchor) : null, userId, connectorId, document);
}

/** Give every matched book without a snapshot this one (a first-sync baseline). */
export function seedMatchSnapshots(db: DB, userId: number, connectorId: string, snapshot: unknown): void {
  db.prepare(
    `UPDATE connector_matches SET snapshot = ?
      WHERE user_id = ? AND connector_id = ? AND external_id IS NOT NULL AND snapshot IS NULL`
  ).run(JSON.stringify(snapshot), userId, connectorId);
}

/** Books in progress: not finished or did-not-finish, and under 98%. */
export function inProgressDocuments(db: DB, userId: number): string[] {
  return (db.prepare(
    `SELECT DISTINCT p.document FROM progress p
       LEFT JOIN documents d ON d.user_id = p.user_id AND d.document = p.document
      WHERE p.user_id = ? AND COALESCE(d.status, 'reading') IN ('reading', 'paused')
        AND (SELECT p2.percentage FROM progress p2 WHERE p2.user_id = p.user_id AND p2.document = p.document
              ORDER BY p2.updated_at DESC, p2.device_id LIMIT 1) < 0.98`
  ).all(userId) as { document: string }[]).map((r) => r.document);
}

/** Users with this connector enabled, linked and healthy, and at least one matched book. */
export function usersWithMatches(db: DB, connectorId: string, revealed = true): number[] {
  return (db.prepare(
    `SELECT DISTINCT a.user_id FROM connector_accounts a
       ${revealed ? 'JOIN connector_reveals r ON r.user_id = a.user_id AND r.connector_id = a.connector_id' : ''}
       JOIN connector_matches m ON m.user_id = a.user_id AND m.connector_id = a.connector_id
      WHERE a.connector_id = ? AND a.enabled = 1 AND a.status = 'ok' AND m.external_id IS NOT NULL ORDER BY a.user_id`
  ).all(connectorId) as { user_id: number }[]).map((r) => r.user_id);
}

export function listMatches(db: DB, userId: number, connectorId: string): MatchRow[] {
  return db
    .prepare(
      'SELECT * FROM connector_matches WHERE user_id = ? AND connector_id = ? ORDER BY updated_at DESC'
    )
    .all(userId, connectorId) as unknown as MatchRow[];
}

/**
 * Fill in a document's title/author from a resolved match, but only where they
 * are currently missing — never overwrite metadata the device sent. This is how
 * a match (or a manual pick) durably teaches us a book's identity, so later
 * metadata-less syncs (e.g. from another device) still match. See docs/design.
 */
export function backfillDocumentMeta(
  db: DB,
  userId: number,
  document: string,
  title: string | null | undefined,
  author: string | null | undefined,
  now = nowSeconds()
): void {
  if (!title && !author) return;
  db.prepare(
    `INSERT INTO documents (user_id, document, title, author, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, document) DO UPDATE SET
       title = COALESCE(documents.title, excluded.title),
       author = COALESCE(documents.author, excluded.author),
       updated_at = excluded.updated_at`
  ).run(userId, document, title ?? null, author ?? null, now);
}

/** Mark a stealth connector revealed for a user (idempotent). */
export function revealConnector(db: DB, userId: number, connectorId: string, now = nowSeconds()): void {
  db.prepare(
    'INSERT OR IGNORE INTO connector_reveals (user_id, connector_id, revealed_at) VALUES (?, ?, ?)'
  ).run(userId, connectorId, now);
}

/** A user's own OAuth client id for a connector, or null for the server's. */
export function getClientId(db: DB, userId: number, connectorId: string): string | null {
  const row = db.prepare('SELECT client_id FROM connector_reveals WHERE user_id = ? AND connector_id = ?')
    .get(userId, connectorId) as { client_id: string | null } | undefined;
  return row?.client_id ?? null;
}

export function setClientId(db: DB, userId: number, connectorId: string, clientId: string | null, now = nowSeconds()): void {
  db.prepare(
    `INSERT INTO connector_reveals (user_id, connector_id, revealed_at, client_id) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, connector_id) DO UPDATE SET client_id = excluded.client_id`
  ).run(userId, connectorId, now, clientId);
}

/** The connector ids this user has revealed. */
export function listReveals(db: DB, userId: number): string[] {
  return (
    db.prepare('SELECT connector_id FROM connector_reveals WHERE user_id = ?').all(userId) as {
      connector_id: string;
    }[]
  ).map((r) => r.connector_id);
}

export function getPullCursor(db: DB, userId: number, connectorId: string): number {
  const row = db
    .prepare('SELECT pull_cursor FROM connector_accounts WHERE user_id = ? AND connector_id = ?')
    .get(userId, connectorId) as { pull_cursor: number } | undefined;
  return row?.pull_cursor ?? 0;
}

export function setPullCursor(
  db: DB,
  userId: number,
  connectorId: string,
  cursor: number
): void {
  db.prepare(
    'UPDATE connector_accounts SET pull_cursor = ? WHERE user_id = ? AND connector_id = ?'
  ).run(cursor, userId, connectorId);
}

/** Reverse-lookup: which of our documents is matched to this connector book id. */
export function documentForExternal(
  db: DB,
  userId: number,
  connectorId: string,
  externalId: string
): string | null {
  const row = db
    .prepare(
      'SELECT document FROM connector_matches WHERE user_id = ? AND connector_id = ? AND external_id = ? LIMIT 1'
    )
    .get(userId, connectorId, externalId) as { document: string } | undefined;
  return row?.document ?? null;
}

/** Canonical progress, using the same ordering as the KOSync endpoint. */
export function latestProgress(db: DB, userId: number, document: string): {
  percentage: number; progress: string; updated_at: number;
} | null {
  return db.prepare(
    'SELECT percentage, progress, updated_at FROM progress WHERE user_id = ? AND document = ? ORDER BY updated_at DESC, device_id LIMIT 1'
  ).get(userId, document) as { percentage: number; progress: string; updated_at: number } | undefined ?? null;
}

const CROSSPOINT_FAMILY_DEVICE_ID = /^(crosspoint|crossink)-/;

/**
 * Whether a device other than CrossPoint firmware has synced this book. Such a
 * reader (stock KOReader) resolves a place as a path into the file and cannot
 * open a bare percentage, so a percentage-only update must not reach it. The
 * firmware is told apart by its `device_id` prefix: `device` is whatever the
 * owner named the reader. Rows a connector wrote are never a reader, whether or
 * not that connector is still linked.
 */
export function hasPathOnlyReader(db: DB, userId: number, document: string): boolean {
  const rows = db.prepare(
    'SELECT device_id FROM progress WHERE user_id = ? AND document = ?'
  ).all(userId, document) as { device_id: string }[];
  return rows.some((row) => !getConnector(row.device_id) && !CROSSPOINT_FAMILY_DEVICE_ID.test(row.device_id));
}

export function latestPercentage(db: DB, userId: number, document: string): number | null {
  return latestProgress(db, userId, document)?.percentage ?? null;
}

/** All linked, enabled connector accounts across users (for the fan-in worker). */
export function listAllEnabledAccounts(db: DB): { user_id: number; connector_id: string }[] {
  return db
    .prepare(`SELECT user_id, connector_id FROM connector_accounts WHERE enabled = 1 AND status != 'error'`)
    .all() as { user_id: number; connector_id: string }[];
}

export function documentMeta(db: DB, userId: number, document: string): DocumentMeta {
  const row = db
    .prepare('SELECT title, author, filename FROM documents WHERE user_id = ? AND document = ?')
    .get(userId, document) as
    | { title: string | null; author: string | null; filename: string | null }
    | undefined;
  return {
    document,
    title: row?.title ?? null,
    author: row?.author ?? null,
    filename: row?.filename ?? null,
  };
}
