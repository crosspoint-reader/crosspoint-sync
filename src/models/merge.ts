import { withTransaction, type DB } from '../db/db.js';
import { nextChangeSeq } from './changes.js';
import { md5Hex } from '../auth/password.js';
import { autoUnpause } from './pause.js';
import { mergeMicroblogClippings, scheduleMicroblogClippings } from '../connectors/microblog-clippings.js';
import { MANUAL_COLUMNS, mergeManualSql } from './manual-details.js';
import { enqueue, purgeDocumentStats } from '../connectors/queue.js';
import { fanOutHighlight, highlightFromRow, type ClippingHighlightRow } from '../connectors/fanout.js';
import { documentMeta } from '../connectors/store.js';
import type { OutboundEvent } from '../connectors/types.js';

/**
 * Manual document merges. The kosync document key is client-computed and
 * clients disagree (KOReader binary partial-MD5 vs CrossPoint filename MD5),
 * so one physical book can sync as two documents. A merge migrates the
 * existing rows onto one canonical document and records alias -> canonical so
 * future pushes under the old hash land on the canonical one.
 */

/** Resolve a device-sent document hash to its canonical merged document. */
export function resolveDocument(db: DB, userId: number, document: string): string {
  const row = db
    .prepare('SELECT document FROM document_aliases WHERE user_id = ? AND alias = ?')
    .get(userId, document) as { document: string } | undefined;
  return row?.document ?? document;
}

/**
 * A reader's two keys for one book are MD5(filename) and the binary partial-MD5,
 * and smart sync reads the other key's record but uploads under its own. A first
 * push under an unknown key that is a known book's filename hash (or whose
 * filename hashes to a known book) is aliased to that book instead of starting a
 * duplicate. Returns the document to write under.
 */
export function adoptFilenameTwin(db: DB, userId: number, document: string, filename: string | null, now: number): string {
  const resolved = resolveDocument(db, userId, document);
  const hasProgress = (doc: string) =>
    db.prepare('SELECT 1 FROM progress WHERE user_id = ? AND document = ? LIMIT 1').get(userId, doc) !== undefined;
  if (resolved !== document || hasProgress(document)) return resolved;
  let twin: string | undefined;
  const named = filename ? resolveDocument(db, userId, md5Hex(filename)) : undefined;
  if (named && named !== document && hasProgress(named)) twin = named;
  else {
    const rows = db
      .prepare('SELECT document, filename FROM documents WHERE user_id = ? AND filename IS NOT NULL')
      .all(userId) as unknown as { document: string; filename: string }[];
    twin = rows.find((r) => md5Hex(r.filename) === document && hasProgress(r.document))?.document;
  }
  if (!twin) return document;
  const changedCanonicalIds = new Set<string>();
  withTransaction(db, () => {
    db.prepare(
      'INSERT INTO document_aliases (user_id, alias, document, created_at, merge_stats) VALUES (?, ?, ?, ?, 1)'
    ).run(userId, document, twin, now);
    const documents = clippingDocuments(db, userId, twin);
    type AdoptionRow = {
      id: string; document: string; deleted: number; revision: number; updated_at: number;
      note: string | null; reader_note: string | null; reader_note_known: number;
      web_note_override: number; web_note_revision: number;
    };
    // Compare every ID visible to either family before adoption. A canonical-
    // only ID becomes newly visible to clients of the incoming hash.
    const rows = db.prepare(`SELECT id, document, deleted, revision, updated_at, note,
        reader_note, reader_note_known, web_note_override, web_note_revision
      FROM clippings WHERE user_id = ? AND document IN (${documents.map(() => '?').join(',')})`)
      .all(userId, ...documents) as AdoptionRow[];
    const byId = new Map<string, AdoptionRow[]>();
    for (const row of rows) {
      const family = byId.get(row.id) ?? [];
      family.push(row);
      byId.set(row.id, family);
    }
    const physical = (family: AdoptionRow[]) => family.slice().sort((a, b) =>
      b.deleted - a.deleted || b.revision - a.revision || b.updated_at - a.updated_at ||
      Number(b.document === twin) - Number(a.document === twin) || a.document.localeCompare(b.document))[0];
    const protectedNote = (family: AdoptionRow[]) => family.filter((row) => !row.deleted && row.web_note_override === 1)
      .sort((a, b) => b.web_note_revision - a.web_note_revision || b.revision - a.revision ||
        b.updated_at - a.updated_at || a.document.localeCompare(b.document))[0];
    let nextTimestamp = Math.max(now, clippingTimestampFloor(db, userId, documents) + 1);
    const bump = db.prepare('UPDATE clipping_sync_clock SET revision = revision + 1 WHERE id = 1 RETURNING revision');
    const stamp = db.prepare('UPDATE clippings SET revision = ?, updated_at = MAX(updated_at + 1, ?) WHERE user_id = ? AND document = ? AND id = ?');
    const adoptNote = db.prepare(`UPDATE clippings SET note = ?,
      reader_note = CASE WHEN reader_note_known = 0 THEN ? ELSE reader_note END,
      reader_note_known = CASE WHEN reader_note_known = 0 THEN ? ELSE reader_note_known END,
      web_note_override = 1,
      web_note_revision = ?,
      revision = ?, updated_at = MAX(updated_at + 1, ?) WHERE user_id = ? AND document = ? AND id = ?`);
    for (const [id, family] of byId) {
      const before = family.filter((row) => row.document !== document);
      const oldPhysical = physical(before);
      const newPhysical = physical(family);
      if (!newPhysical) continue;
      const incoming = family.filter((row) => row.document === document);
      const incomingPhysical = physical(incoming);
      const oldNote = protectedNote(before);
      const newNote = protectedNote(family);
      const incomingNote = protectedNote(incoming);
      const noteChanged = oldNote?.web_note_revision !== newNote?.web_note_revision || oldNote?.note !== newNote?.note;
      const canonicalChanged = newPhysical.deleted
        ? !oldPhysical || oldPhysical.deleted === 0
        : !oldPhysical || oldPhysical.deleted === 1 || oldPhysical.document !== newPhysical.document || noteChanged;
      const incomingChanged = incomingPhysical && (incomingPhysical.deleted !== newPhysical.deleted ||
        incomingPhysical.document !== newPhysical.document ||
        incomingNote?.web_note_revision !== newNote?.web_note_revision || incomingNote?.note !== newNote?.note);
      const changed = canonicalChanged || incomingChanged || !incomingPhysical;
      if (!changed) continue;
      const revision = (bump.get() as { revision: number }).revision;
      if (newNote && !newPhysical.deleted) {
        adoptNote.run(newNote.note, newNote.reader_note, newNote.reader_note_known,
          newNote.web_note_revision, revision, nextTimestamp++, userId, newPhysical.document, id);
      } else stamp.run(revision, nextTimestamp++, userId, newPhysical.document, id);
      if (canonicalChanged && !newPhysical.deleted) changedCanonicalIds.add(id);
    }
    materializeProtectedClippingNotes(db, userId, twin, byId.keys());
    refreshPendingClippingHighlights(db, userId, twin, byId.keys());
  });
  if (changedCanonicalIds.size) {
    const documents = clippingDocuments(db, userId, twin);
    const readVisible = db.prepare(`${mergedClippingsCte(documents.length, true)}
      SELECT * FROM merged WHERE document = ? AND deleted = 0`);
    const meta = documentMeta(db, userId, twin);
    for (const id of changedCanonicalIds) {
      const row = readVisible.get(userId, ...documents, id, twin) as
        (ClippingHighlightRow & { updated_at: number }) | undefined;
      if (row) fanOutHighlight(db, userId, twin, id, highlightFromRow(row, meta), row.updated_at);
    }
  }
  return twin;
}

/** All alias hashes per canonical document for a user. */
export function aliasesByDocument(db: DB, userId: number): Map<string, string[]> {
  const rows = db
    .prepare('SELECT alias, document FROM document_aliases WHERE user_id = ?')
    .all(userId) as unknown as { alias: string; document: string }[];
  const map = new Map<string, string[]>();
  for (const r of rows) {
    const list = map.get(r.document) ?? [];
    list.push(r.alias);
    map.set(r.document, list);
  }
  return map;
}

/**
 * Document hashes whose per-book stats count toward `document`: itself plus
 * every alias merged with stats. Stats rows stay under the hash the device
 * uploaded them with (each upload replaces that device's cumulative snapshot),
 * so they are combined here on read instead of being moved at merge time.
 */
export function statsDocuments(db: DB, userId: number, document: string): string[] {
  const rows = db
    .prepare('SELECT alias FROM document_aliases WHERE user_id = ? AND document = ? AND merge_stats = 1')
    .all(userId, document) as unknown as { alias: string }[];
  return [document, ...rows.map((r) => r.alias)];
}

/** Map of stats-merged alias -> canonical document for a user. */
export function statsAliases(db: DB, userId: number): Map<string, string> {
  const rows = db
    .prepare('SELECT alias, document FROM document_aliases WHERE user_id = ? AND merge_stats = 1')
    .all(userId) as unknown as { alias: string; document: string }[];
  return new Map(rows.map((r) => [r.alias, r.document]));
}

/**
 * Merge `from` into `into`: migrate progress (furthest wins),
 * position samples, metadata (canonical's fields win, alias fills gaps),
 * bookmarks/clippings and connector matches, then record the alias. Per-book
 * stats are not moved; `mergeStats` decides whether they combine on read.
 * Callers must pass already-resolved, distinct documents.
 */
/**
 * library_fields after a merge: per detail, from the copy whose value mergeManualSql() keeps (the alias's
 * when only it was set by hand, else the kept document's when it has one, else the alias's), so a value
 * from another source isn't marked as the library's or the other way round.
 */
function mergeLibraryFieldsSql(): string {
  const fields: [field: string, flag: string][] = [['description', 'description'], ['genres', 'genres'], ['series', 'series'], ['release_year', 'release_year']];
  const pieces = fields.map(([field, flag]) => {
    const has = (row: string) => `instr(COALESCE(${row}.library_fields, ''), ',${field},') > 0`;
    const fromAlias = `excluded.${flag}_manual AND NOT documents.${flag}_manual`;
    const keepOwn = `documents.${flag}_manual OR documents.${field} IS NOT NULL`;
    return `CASE WHEN CASE WHEN ${fromAlias} THEN ${has('excluded')} WHEN ${keepOwn} THEN ${has('documents')} ELSE ${has('excluded')} END THEN '${field},' ELSE '' END`;
  });
  return `library_fields = NULLIF(',' || ${pieces.join(' || ')}, ',')`;
}

export function mergeDocuments(
  db: DB,
  userId: number,
  from: string,
  into: string,
  now: number,
  mergeStats = true
): void {
  const highlightsToQueue: { id: string; row: ClippingHighlightRow; timestamp: number }[] = [];
  withTransaction(db, () => {
    type VisibleClipping = ClippingHighlightRow & {
      id: string; deleted: number; revision: number; updated_at: number;
      web_note_override: number; web_note_revision: number; [key: string]: unknown;
    };
    const visibleClippings = (document: string) => {
      const documents = clippingDocuments(db, userId, document);
      const rows = db.prepare(`${mergedClippingsCte(documents.length)} SELECT * FROM merged WHERE document = ?`)
        .all(userId, ...documents, document) as VisibleClipping[];
      return new Map(rows.map((row) => [row.id, row]));
    };
    const beforeClippings = visibleClippings(into);
    const beforeSourceClippings = visibleClippings(from);
    const preMergeTimestamp = Math.max(
      clippingTimestampFloor(db, userId, clippingDocuments(db, userId, into)),
      clippingTimestampFloor(db, userId, clippingDocuments(db, userId, from)));
    // progress PK (user, document, device_id): keep the furthest row per device.
    db.prepare(
      `DELETE FROM progress WHERE user_id = ? AND document = ? AND EXISTS (
         SELECT 1 FROM progress b WHERE b.user_id = progress.user_id AND b.document = ?
           AND b.device_id = progress.device_id AND b.percentage >= progress.percentage)`
    ).run(userId, from, into);
    db.prepare(
      `DELETE FROM progress WHERE user_id = ? AND document = ? AND EXISTS (
         SELECT 1 FROM progress b WHERE b.user_id = progress.user_id AND b.document = ?
           AND b.device_id = progress.device_id AND b.percentage > progress.percentage)`
    ).run(userId, into, from);
    db.prepare('UPDATE progress SET document = ? WHERE user_id = ? AND document = ?').run(
      into,
      userId,
      from
    );
    // Reads serve the newest row, so make the furthest one the newest.
    db.prepare(
      `UPDATE progress SET updated_at = MAX(?, (SELECT MAX(updated_at) + 1 FROM progress WHERE user_id = ? AND document = ?))
       WHERE rowid = (
         SELECT rowid FROM progress WHERE user_id = ? AND document = ?
         ORDER BY percentage DESC, updated_at DESC LIMIT 1)`
    ).run(now, userId, into, userId, into);
    // The merge bypasses upsertProgress, so stamp the canonical rows itself;
    // otherwise devices never see the merged position until the next write.
    const seq = nextChangeSeq(db);
    db.prepare('UPDATE progress SET change_seq = ?, server_change_seq = ? WHERE user_id = ? AND document = ?').run(
      seq,
      seq,
      userId,
      into
    );

    // progress_samples PK (user, document, pct_bucket): newest sample per bucket.
    db.prepare(
      `DELETE FROM progress_samples WHERE user_id = ? AND document = ? AND EXISTS (
         SELECT 1 FROM progress_samples b WHERE b.user_id = progress_samples.user_id AND b.document = ?
           AND b.pct_bucket = progress_samples.pct_bucket AND b.updated_at >= progress_samples.updated_at)`
    ).run(userId, from, into);
    db.prepare('UPDATE OR REPLACE progress_samples SET document = ? WHERE user_id = ? AND document = ?').run(
      into,
      userId,
      from
    );

    // progress_log is an append-only history: just re-home it.
    db.prepare('UPDATE progress_log SET document = ? WHERE user_id = ? AND document = ?').run(into, userId, from);

    // documents: canonical metadata wins, alias fills the gaps.
    const manual = MANUAL_COLUMNS.join(', ');
    db.prepare(
      `INSERT INTO documents (user_id, document, title, author, filename, filesize, status, status_at, pause_reason, start_date, finished_date, cover_url, cover_manual, cover_library, library_fields, page_count, language, isbn, user_rating, ${manual}, updated_at)
       SELECT user_id, ?, title, author, filename, filesize, status, status_at, pause_reason, start_date, finished_date, cover_url, cover_manual, cover_library, library_fields, page_count, language, isbn, user_rating, ${manual}, ? FROM documents WHERE user_id = ? AND document = ?
       ON CONFLICT(user_id, document) DO UPDATE SET
         title = COALESCE(documents.title, excluded.title),
         author = COALESCE(documents.author, excluded.author),
         filename = COALESCE(documents.filename, excluded.filename),
         filesize = COALESCE(documents.filesize, excluded.filesize),
         status = COALESCE(documents.status, excluded.status),
         status_at = COALESCE(documents.status_at, excluded.status_at),
         pause_reason = CASE WHEN documents.status IS NULL THEN excluded.pause_reason ELSE documents.pause_reason END,
         start_date = COALESCE(documents.start_date, excluded.start_date),
         finished_date = COALESCE(documents.finished_date, excluded.finished_date),
         -- A cover picked by hand beats an automatic one, whichever copy has it.
         cover_manual = CASE WHEN documents.cover_url IS NULL OR (excluded.cover_manual AND NOT documents.cover_manual)
           THEN excluded.cover_manual ELSE documents.cover_manual END,
         ${mergeLibraryFieldsSql()},
         cover_library = CASE WHEN documents.cover_url IS NULL OR (excluded.cover_manual AND NOT documents.cover_manual)
           THEN excluded.cover_library ELSE documents.cover_library END,
         cover_url = CASE WHEN excluded.cover_manual AND NOT documents.cover_manual THEN excluded.cover_url
           ELSE COALESCE(documents.cover_url, excluded.cover_url) END,
         page_count = COALESCE(documents.page_count, excluded.page_count),
         language = COALESCE(documents.language, excluded.language),
         isbn = COALESCE(documents.isbn, excluded.isbn),
         user_rating = COALESCE(documents.user_rating, excluded.user_rating),
         ${mergeManualSql()},
         -- A Hardcover match set by hand on the alias replaces the kept one's: the kept details are the old
         -- match's, so the book is looked up again.
         hc_checked_at = CASE WHEN excluded.hc_manual AND NOT documents.hc_manual AND excluded.hc_id IS NOT documents.hc_id
           THEN NULL ELSE documents.hc_checked_at END,
         updated_at = excluded.updated_at`
    ).run(into, now, userId, from);
    db.prepare('DELETE FROM documents WHERE user_id = ? AND document = ?').run(userId, from);
    // A pause carried over from either side gives way to progress made since.
    const last = db.prepare('SELECT MAX(at) AS at FROM progress_log WHERE user_id = ? AND document = ?').get(userId, into) as { at: number | null };
    if (last.at !== null) autoUnpause(db, userId, into, last.at);

    mergeMicroblogClippings(db, userId, from, into);
    if (!mergeStats) purgeDocumentStats(db, userId, from);
    const destinationDocuments = clippingDocuments(db, userId, into);
    // A duplicate clipping ID can represent the same highlight under two reader
    // hashes. Keep verified attribution only when the surviving book is still
    // CrossPaper and both copies contain the exact same passage.
    const sourceTransfers = db.prepare(`SELECT kept.id, kept.text, old.source_document, old.source_json FROM clippings AS kept
      JOIN documents AS book ON book.user_id = kept.user_id AND book.document = kept.document
      JOIN clippings AS old ON old.user_id = kept.user_id AND old.document = ? AND old.id = kept.id
      WHERE kept.user_id = ? AND kept.document = ? AND kept.deleted = 0 AND kept.source_json IS NULL
        AND book.title GLOB 'CrossPaper *' AND book.author = 'CrossPoint'
        AND old.deleted = 0 AND old.text = kept.text AND old.source_json IS NOT NULL
      ORDER BY kept.id`).all(from, userId, into) as unknown as {
        id: string; text: string; source_document: string | null; source_json: string;
      }[];
    const bumpClippingRevision = db.prepare('UPDATE clipping_sync_clock SET revision = revision + 1 WHERE id = 1');
    const sourceTarget = db.prepare(`SELECT document, text, source_json FROM clippings
      WHERE user_id = ? AND document IN (${destinationDocuments.map(() => '?').join(',')}) AND id = ? AND deleted = 0
      ORDER BY revision DESC, updated_at DESC, (document = ?) DESC, document LIMIT 1`);
    const copyClippingSource = db.prepare(`UPDATE clippings SET source_document = ?, source_json = ?
      WHERE user_id = ? AND document = ? AND id = ? AND deleted = 0 AND source_json IS NULL`);
    for (const clipping of sourceTransfers) {
      const winner = sourceTarget.get(userId, ...destinationDocuments, clipping.id, into) as
        { document: string; text: string; source_json: string | null } | undefined;
      const target = winner?.text === clipping.text && winner.source_json === null ? winner.document : into;
      copyClippingSource.run(clipping.source_document, clipping.source_json, userId, target, clipping.id);
    }
    // A conflicting source row will be deleted below. Preserve its newer web
    // note on the surviving clipping, while retaining the surviving reader
    // baseline when that reader already supplied one.
    const noteTransfers = db.prepare(`SELECT kept.id, old.note, old.reader_note, old.reader_note_known,
        old.web_note_revision
      FROM clippings AS kept JOIN clippings AS old
        ON old.user_id = kept.user_id AND old.document = ? AND old.id = kept.id
      WHERE kept.user_id = ? AND kept.document = ? AND kept.deleted = 0 AND old.deleted = 0
        AND old.web_note_override = 1
        AND (kept.web_note_override = 0 OR old.web_note_revision > kept.web_note_revision)
      ORDER BY kept.id`).all(from, userId, into) as unknown as {
        id: string; note: string | null; reader_note: string | null;
        reader_note_known: number; web_note_revision: number;
      }[];
    const copyClippingNote = db.prepare(`UPDATE clippings SET note = ?,
      reader_note = CASE WHEN reader_note_known = 0 THEN ? ELSE reader_note END,
      reader_note_known = CASE WHEN reader_note_known = 0 THEN ? ELSE reader_note_known END,
      web_note_override = 1, web_note_revision = ?
      WHERE user_id = ? AND document = ? AND id = ?`);
    const newerDestinationNote = db.prepare(`SELECT 1 FROM clippings
      WHERE user_id = ? AND document IN (${destinationDocuments.map(() => '?').join(',')})
        AND id = ? AND deleted = 0 AND web_note_override = 1 AND web_note_revision >= ? LIMIT 1`);
    for (const clipping of noteTransfers) {
      if (newerDestinationNote.get(userId, ...destinationDocuments, clipping.id, clipping.web_note_revision)) continue;
      const winner = sourceTarget.get(userId, ...destinationDocuments, clipping.id, into) as
        { document: string } | undefined;
      copyClippingNote.run(clipping.note, clipping.reader_note, clipping.reader_note_known,
        clipping.web_note_revision, userId, winner?.document ?? into, clipping.id);
    }
    const sourceDeletes = db.prepare(`SELECT kept.id FROM clippings AS kept
      JOIN clippings AS old ON old.user_id = kept.user_id AND old.document = ? AND old.id = kept.id
      WHERE kept.user_id = ? AND kept.document = ? AND kept.deleted = 0 AND old.deleted = 1
      ORDER BY kept.id`).all(from, userId, into) as unknown as { id: string }[];
    const deleteClipping = db.prepare(`UPDATE clippings SET deleted = 1,
      revision = (SELECT revision FROM clipping_sync_clock WHERE id = 1),
      updated_at = MAX(updated_at + 1, ?)
      WHERE user_id = ? AND document = ? AND id = ?`);
    for (const clipping of sourceDeletes) {
      bumpClippingRevision.run();
      const latest = clippingTimestampFloor(db, userId,
        [...destinationDocuments, ...clippingDocuments(db, userId, from)]);
      deleteClipping.run(Math.max(now, latest + 1), userId, into, clipping.id);
    }
    // Prefer a manual Books match over an automatic one, and any match over an unresolved row.
    db.prepare(`DELETE FROM readwise_books_matches WHERE user_id=? AND document=? AND manual=0
      AND EXISTS (SELECT 1 FROM readwise_books_matches src WHERE src.user_id=? AND src.document=?
        AND src.book_id IS NOT NULL AND (src.manual=1 OR readwise_books_matches.book_id IS NULL))`)
      .run(userId, into, userId, from);
    // Uniquely-keyed side tables: move what fits, drop the (rare) conflicts.
    for (const table of ['bookmarks', 'clippings', 'connector_matches', 'readwise_books_matches', 'connector_queue']) {
      db.prepare(`UPDATE OR IGNORE ${table} SET document = ? WHERE user_id = ? AND document = ?`).run(
        into,
        userId,
        from
      );
      db.prepare(`DELETE FROM ${table} WHERE user_id = ? AND document = ?`).run(userId, from);
    }
    // Flatten chains (anything aliased to `from` now points at `into`; its
    // stats were part of `from`'s, so they follow this merge's choice), then
    // record the merge itself.
    db.prepare(
      'UPDATE document_aliases SET document = ?, merge_stats = merge_stats AND ? WHERE user_id = ? AND document = ?'
    ).run(into, mergeStats ? 1 : 0, userId, from);
    db.prepare(
      'INSERT OR REPLACE INTO document_aliases (user_id, alias, document, created_at, merge_stats) VALUES (?, ?, ?, ?, ?)'
    ).run(userId, from, into, now, mergeStats ? 1 : 0);
    // Reparenting aliases can reveal a different clipping or protected note
    // even when neither canonical hash has a physical row to transfer.
    // Compare the complete visible family, then version every changed result
    // beyond the family-wide legacy timestamp watermark.
    const afterClippings = visibleClippings(into);
    const documents = clippingDocuments(db, userId, into);
    materializeProtectedClippingNotes(db, userId, into, afterClippings.keys());
    let nextTimestamp = Math.max(now, preMergeTimestamp + 1,
      clippingTimestampFloor(db, userId, documents) + 1);
    const signature = (row: VisibleClipping | undefined) => {
      if (!row) return null;
      const { revision: _revision, updated_at: _updatedAt, web_note_revision: _noteRevision, ...visible } = row;
      return JSON.stringify(visible);
    };
    const winningRow = db.prepare(`SELECT document FROM clippings
      WHERE user_id = ? AND document IN (${documents.map(() => '?').join(',')}) AND id = ?
      ORDER BY deleted DESC, revision DESC, updated_at DESC, (document = ?) DESC, document LIMIT 1`);
    const stampVisibleClipping = db.prepare(`UPDATE clippings SET
      revision = (SELECT revision FROM clipping_sync_clock WHERE id = 1),
      updated_at = MAX(updated_at + 1, ?)
      WHERE user_id = ? AND document = ? AND id = ?`);
    for (const [id, after] of afterClippings) {
      if (signature(beforeClippings.get(id)) === signature(after) &&
          signature(beforeSourceClippings.get(id)) === signature(after)) continue;
      const winner = winningRow.get(userId, ...documents, id, into) as { document: string } | undefined;
      if (!winner) continue;
      bumpClippingRevision.run();
      const stampedAt = nextTimestamp++;
      stampVisibleClipping.run(stampedAt, userId, winner.document, id);
      if (after.deleted === 0) highlightsToQueue.push({ id, row: after, timestamp: stampedAt });
    }
    refreshPendingClippingHighlights(db, userId, into, afterClippings.keys());
  });
  const meta = documentMeta(db, userId, into);
  for (const { id, row, timestamp } of highlightsToQueue) {
    fanOutHighlight(db, userId, into, id, highlightFromRow(row, meta), timestamp);
  }
  // Selections from an unmatched duplicate may now belong to a matched book.
  // Schedule only after all clippings, matches, and aliases have been settled.
  try {
    scheduleMicroblogClippings(db, userId, into);
  } catch (err) {
    console.error(JSON.stringify({ msg: 'microblog schedule failed', user_id: userId, document: into,
      error: err instanceof Error ? err.message : String(err) }));
  }
}

/**
 * Remove an alias mapping. Already-migrated rows stay on the canonical
 * document; the old hash just starts accumulating its own progress again.
 * Its per-book stats were never moved, so they go back with it.
 */
export function unmergeDocument(db: DB, userId: number, alias: string): boolean {
  const mapping = db.prepare('SELECT document FROM document_aliases WHERE user_id = ? AND alias = ?')
    .get(userId, alias) as { document: string } | undefined;
  if (!mapping) return false;
  withTransaction(db, () => {
    const family = clippingDocuments(db, userId, mapping.document);
    const watermark = clippingTimestampFloor(db, userId, family);
    const reserve = db.prepare(`INSERT INTO clipping_document_watermarks(user_id, document, timestamp)
      VALUES (?, ?, ?) ON CONFLICT(user_id, document) DO UPDATE SET timestamp = MAX(timestamp, excluded.timestamp)`);
    reserve.run(userId, mapping.document, watermark);
    reserve.run(userId, alias, watermark);
    db.prepare('DELETE FROM document_aliases WHERE user_id = ? AND alias = ?').run(userId, alias);
  });
  return true;
}

/** Canonical clipping hash plus its aliases, irrespective of stats merge policy. */
export function clippingDocuments(db: DB, userId: number, document: string): string[] {
  const rows = db.prepare('SELECT alias FROM document_aliases WHERE user_id = ? AND document = ?')
    .all(userId, document) as unknown as { alias: string }[];
  return [document, ...rows.map((r) => r.alias)];
}

/** Include previously issued legacy cursors whose rows later left this family. */
export function clippingTimestampFloor(db: DB, userId: number, documents: string[]): number {
  const placeholders = documents.map(() => '?').join(',');
  const physical = db.prepare(`SELECT MAX(updated_at) AS timestamp FROM clippings
    WHERE user_id = ? AND document IN (${placeholders})`)
    .get(userId, ...documents) as { timestamp: number | null };
  const reserved = db.prepare(`SELECT MAX(timestamp) AS timestamp FROM clipping_document_watermarks
    WHERE user_id = ? AND document IN (${placeholders})`)
    .get(userId, ...documents) as { timestamp: number | null };
  return Math.max(physical.timestamp ?? 0, reserved.timestamp ?? 0);
}

/** Keep resolved web notes on physical rows used by connector backfills. */
function materializeProtectedClippingNotes(db: DB, userId: number, document: string, ids: Iterable<string>): void {
  const documents = clippingDocuments(db, userId, document);
  const readVisible = db.prepare(`${mergedClippingsCte(documents.length, true)} SELECT note, web_note_revision,
    web_note_override, deleted FROM merged WHERE document = ?`);
  const materialize = db.prepare(`UPDATE clippings SET note = ?, web_note_override = 1,
    web_note_revision = ? WHERE user_id = ? AND document IN (${documents.map(() => '?').join(',')})
    AND id = ? AND deleted = 0 AND (note IS NOT ? OR web_note_override != 1 OR web_note_revision != ?)`);
  for (const id of ids) {
    const row = readVisible.get(userId, ...documents, id, document) as
      { note: string | null; web_note_revision: number; web_note_override: number; deleted: number } | undefined;
    if (!row || row.deleted || row.web_note_override !== 1) continue;
    materialize.run(row.note, row.web_note_revision, userId, ...documents, id, row.note, row.web_note_revision);
  }
}

/** Refresh queued snapshots after an alias change or web note save. */
export function refreshPendingClippingHighlights(db: DB, userId: number, document: string, ids: Iterable<string>): void {
  const wanted = new Set(ids);
  if (!wanted.size) return;
  const documents = clippingDocuments(db, userId, document);
  const readVisible = db.prepare(`${mergedClippingsCte(documents.length, true)}
    SELECT * FROM merged WHERE document = ? AND deleted = 0`);
  const pendingJobs = db.prepare(`SELECT connector_id, document, kind, payload FROM connector_queue
    WHERE user_id = ? AND document IN (${documents.map(() => '?').join(',')})
      AND kind LIKE 'highlight:%' AND status = 'pending'`)
    .all(userId, ...documents) as
      { connector_id: string; document: string; kind: string; payload: string }[];
  const jobsById = new Map<string, typeof pendingJobs>();
  for (const job of pendingJobs) {
    if (!job.kind.startsWith('highlight:')) continue;
    const id = job.kind.slice('highlight:'.length);
    if (!wanted.has(id)) continue;
    const jobs = jobsById.get(id) ?? [];
    jobs.push(job);
    jobsById.set(id, jobs);
  }
  const meta = documentMeta(db, userId, document);
  for (const id of wanted) {
    const jobs = jobsById.get(id) ?? [];
    if (!jobs.length) continue;
    const visible = readVisible.get(userId, ...documents, id, document) as
      (ClippingHighlightRow & { updated_at: number }) | undefined;
    if (!visible) continue;
    const highlight = highlightFromRow(visible, meta);
    for (const job of jobs) {
      let previous: OutboundEvent;
      try { previous = JSON.parse(job.payload) as OutboundEvent; } catch { continue; }
      if (previous.kind !== 'highlight' || JSON.stringify(previous.highlight) === JSON.stringify(highlight)) continue;
      enqueue(db, userId, job.connector_id,
        { ...previous, document: job.document, timestamp: visible.updated_at, highlight }, job.kind);
    }
  }
}

/**
 * Read legacy side data without moving/deleting rows. Old server versions wrote
 * alias hashes even after a merge. Rank before filtering a delta so an older
 * duplicate cannot reappear when the newest row is outside the requested range.
 * A clipping tombstone anywhere in the family wins; its effective cursor includes
 * newer alias copies so upload-only clients cannot revive a deletion.
 */
export function mergedClippingsCte(documentCount = 0, byId = false): string {
  // Restrict the indexed source before ranking; keep every duplicate in the
  // requested family so annotations, tombstones and cursors remain consistent.
  const scope = documentCount ? ` AND c.document IN (${Array(documentCount).fill('?').join(',')})` : '';
  return `WITH candidates AS (
  SELECT c.*, COALESCE(a.document, c.document) AS canonical_document,
    MAX(c.revision) OVER (PARTITION BY COALESCE(a.document, c.document), c.id) AS sync_revision,
    MAX(c.updated_at) OVER (PARTITION BY COALESCE(a.document, c.document), c.id) AS sync_updated_at,
    MAX(c.web_note_override) OVER (PARTITION BY COALESCE(a.document, c.document), c.id) AS family_web_note_override,
    FIRST_VALUE(c.note) OVER (PARTITION BY COALESCE(a.document, c.document), c.id
      ORDER BY c.web_note_override DESC, c.web_note_revision DESC, c.revision DESC) AS family_web_note,
    FIRST_VALUE(c.web_note_revision) OVER (PARTITION BY COALESCE(a.document, c.document), c.id
      ORDER BY c.web_note_override DESC, c.web_note_revision DESC, c.revision DESC) AS family_web_note_revision,
    FIRST_VALUE(c.reader_note) OVER (PARTITION BY COALESCE(a.document, c.document), c.id
      ORDER BY c.web_note_override DESC, c.web_note_revision DESC, c.revision DESC) AS family_reader_note,
    FIRST_VALUE(c.reader_note_known) OVER (PARTITION BY COALESCE(a.document, c.document), c.id
      ORDER BY c.web_note_override DESC, c.web_note_revision DESC, c.revision DESC) AS family_reader_note_known,
    ROW_NUMBER() OVER (
      PARTITION BY COALESCE(a.document, c.document), c.id
      ORDER BY c.deleted DESC, c.revision DESC, c.updated_at DESC,
               (c.document = COALESCE(a.document, c.document)) DESC, c.document
    ) AS row_rank,
    COALESCE(c.note, own.note) AS saved_note,
    COALESCE(c.color, own.color) AS saved_color,
    CASE WHEN c.note IS NULL AND own.note IS NOT NULL THEN own.reader_note ELSE c.reader_note END AS saved_reader_note,
    CASE WHEN c.note IS NULL AND own.note IS NOT NULL THEN own.reader_note_known ELSE c.reader_note_known END AS saved_reader_note_known,
    CASE WHEN c.note IS NULL AND own.note IS NOT NULL THEN own.web_note_override ELSE c.web_note_override END AS saved_web_note_override
  FROM clippings c LEFT JOIN document_aliases a ON a.user_id = c.user_id AND a.alias = c.document
  LEFT JOIN clippings own ON own.user_id = c.user_id AND own.document = a.document AND own.id = c.id
  WHERE c.user_id = ?${scope}${byId ? ' AND c.id = ?' : ''}
), merged AS (
  SELECT canonical_document AS document, id, spine_index, start_page, end_page, page_count,
    start_word, end_word, word_count, paragraph_index, chapter_title, text,
    CASE WHEN family_web_note_override = 1 THEN family_web_note ELSE saved_note END AS note,
    CASE WHEN family_web_note_override = 1 THEN family_reader_note ELSE saved_reader_note END AS reader_note,
    CASE WHEN family_web_note_override = 1 THEN family_reader_note_known ELSE saved_reader_note_known END AS reader_note_known,
    family_web_note_override AS web_note_override, family_web_note_revision AS web_note_revision,
    saved_color AS color, created_at, deleted,
    sync_updated_at AS updated_at, sync_revision AS revision, layout_signature, start_offset, end_offset,
    source_document, source_json
  FROM candidates WHERE row_rank = 1
)`;
}
