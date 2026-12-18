import { createHash } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import { parseHTML } from 'linkedom';
import type { DB } from '../db/db.js';
import type { AttributedIssueArticle } from './newspaper.js';

const DAY = 86_400;
const KEEP_DAYS = 14;
const CHUNK = 1024;
const OFFSETS = [0, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864, 268435456, 1073741824];

export function pruneCrossPaperDeliveries(db: DB, at = Math.floor(Date.now() / 1000)): void {
  db.prepare('DELETE FROM crosspaper_deliveries WHERE delivered_at < ?').run(at - KEEP_DAYS * DAY);
}

export interface CrossPaperSource {
  kind: 'article' | 'kagi';
  title: string;
  feed: string;
  category?: string;
  url?: string;
}

export function crossPaperCredit(source: CrossPaperSource): string {
  const origin = source.kind === 'kagi'
    ? `Kagi News${source.category ? ` · ${source.category}` : ''}`
    : source.feed;
  return `${source.title} — ${origin} · via CrossPaper`;
}

/** Keep the edition marker intact when a destination limits its chapter field. */
export function limitedCrossPaperCredit(source: CrossPaperSource, limit: number): string {
  const credit = crossPaperCredit(source);
  if (credit.length <= limit) return credit;
  const suffix = ' · via CrossPaper';
  return `${credit.slice(0, Math.max(0, limit - suffix.length - 1)).trimEnd()}…${suffix}`;
}

export function noteWithCrossPaperCredit(note: string | null | undefined, source: CrossPaperSource): string {
  return `${note ? `${note}\n\n` : ''}${crossPaperCredit(source)}`;
}

export interface DeliveredArticle extends CrossPaperSource {
  sourceKey: string;
  spine: number;
  text: string;
}

export function binaryDocumentId(epub: Buffer): string {
  const md5 = createHash('md5');
  for (const offset of OFFSETS) {
    if (offset < epub.length) md5.update(epub.subarray(offset, offset + CHUNK));
  }
  return md5.digest('hex');
}

export function filenameDocumentId(filename: string): string {
  return createHash('md5').update(filename.split('/').at(-1) ?? filename).digest('hex');
}

export function normalizeCrossPaperText(value: string): string {
  return value.normalize('NFKC').replace(/\u00ad/g, '').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('en');
}

function articleText(content: string): string {
  // Text nodes on either side of an HTML block have no separator in textContent.
  const withBoundaries = content.replace(/<\/(?:p|div|li|h[1-6]|blockquote|section|article)\s*>|<br\s*\/?>/giu, ' $& ');
  return normalizeCrossPaperText(parseHTML(`<html><body>${withBoundaries}</body></html>`).document.body.textContent ?? '');
}

export function recordCrossPaperDelivery(
  db: DB, userId: number, date: string, filename: string, epub: Buffer,
  articles: AttributedIssueArticle[], deliveredAt: number
): void {
  const snapshots: DeliveredArticle[] = articles.map((article, index) => ({
    sourceKey: article.sourceKey,
    kind: article.sourceKind,
    title: article.title,
    feed: article.feed,
    ...(article.category ? { category: article.category } : {}),
    ...(article.url ? { url: article.url } : {}),
    spine: index + 1, // the EPUB's nav item is first in the spine
    text: articleText(article.content),
  }));
  // The article URL can change without changing the EPUB bytes, so both hashes
  // are needed to keep source details from distinct deliveries separate.
  const snapshotBytes = Buffer.from(JSON.stringify(snapshots));
  pruneCrossPaperDeliveries(db, deliveredAt);
  db.prepare(`INSERT INTO crosspaper_deliveries
    (user_id, binary_document, epub_sha256, source_sha256, filename_document, issue, filename, filesize, articles, delivered_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, epub_sha256, source_sha256) DO UPDATE SET delivered_at = excluded.delivered_at`)
    .run(userId, binaryDocumentId(epub), createHash('sha256').update(epub).digest('hex'),
      createHash('sha256').update(snapshotBytes).digest('hex'), filenameDocumentId(filename), date, filename, epub.length,
      deflateSync(snapshotBytes), deliveredAt);
}

interface DeliveryRow {
  binary_document: string;
  filename_document: string;
  issue: string;
  filename: string;
  filesize: number;
  articles: Buffer;
}

function editionTitle(issue: string): string {
  return `CrossPaper ${new Date(`${issue}T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  }).replace(',', '')}`;
}

function filenameMetadataMatches(db: DB, userId: number, document: string, row: DeliveryRow): boolean {
  const meta = db.prepare(`SELECT title, author, filename, filesize FROM documents
    WHERE user_id = ? AND document = COALESCE(
      (SELECT document FROM document_aliases WHERE user_id = ? AND alias = ?), ?)`)
    .get(userId, userId, document, document) as {
      title: string | null; author: string | null; filename: string | null; filesize: number | null;
    } | undefined;
  const renamed = `${editionTitle(row.issue)} - CrossPoint.epub`;
  return meta?.title === editionTitle(row.issue) && meta.author === 'CrossPoint' &&
    (meta.filename === row.filename || meta.filename === renamed || meta.filesize === row.filesize);
}

export function matchCrossPaperSource(
  db: DB, userId: number, document: string, quote: string, chapter: string, spine: number, at: number
): CrossPaperSource | null {
  const normalized = normalizeCrossPaperText(quote);
  if (normalized.length < 40 || normalized.split(' ').length < 6) return null;
  // The companion app may optimize an EPUB and rename it from its metadata
  // before sending it to the reader. Neither hash then matches the served file.
  // Metadata plus exact passage, chapter, and spine still identifies that copy.
  const rows = db.prepare(`SELECT binary_document, filename_document, issue, filename, filesize, articles
    FROM crosspaper_deliveries WHERE user_id = ? AND delivered_at >= ?`)
    .all(userId, at - KEEP_DAYS * DAY) as unknown as DeliveryRow[];
  const binaryRows = rows.filter((row) => row.binary_document === document);
  const matches = new Map<string, { source: CrossPaperSource; corroborated: boolean; conflicted: boolean }>();
  for (const row of binaryRows.length ? binaryRows : rows) {
    const binary = row.binary_document === document;
    if (!binary && !filenameMetadataMatches(db, userId, document, row)) continue;
    let articles: DeliveredArticle[];
    try { articles = JSON.parse(inflateSync(row.articles).toString()) as DeliveredArticle[]; }
    catch { continue; }
    for (const article of articles) {
      if (!article.text.includes(normalized)) continue;
      const shortChapter = normalizeCrossPaperText(chapter).replace(/(?:…|\.{3})$/u, '').trimEnd();
      const articleTitle = normalizeCrossPaperText(article.title);
      const transformed = !binary && row.filename_document !== document;
      const chapterMatches = !!shortChapter && articleTitle.startsWith(shortChapter);
      const corroborated = binary || (transformed
        ? article.spine === spine && chapterMatches
        : article.spine === spine || chapterMatches);
      const { kind, title, feed, category, url } = article;
      const source = { kind, title, feed, ...(category ? { category } : {}), ...(url ? { url } : {}) };
      const previous = matches.get(article.sourceKey);
      matches.set(article.sourceKey, {
        source: previous?.source ?? source,
        corroborated: corroborated || (previous?.corroborated ?? false),
        conflicted: (previous?.conflicted ?? false) || (previous !== undefined && JSON.stringify(previous.source) !== JSON.stringify(source)),
      });
    }
  }
  if (matches.size !== 1) return null;
  const match = matches.values().next().value!;
  return match.corroborated && !match.conflicted ? match.source : null;
}

export function sourceFromClipping(row: { source_json?: string | null }): CrossPaperSource | null {
  if (!row.source_json) return null;
  try {
    const source: unknown = JSON.parse(row.source_json);
    if (!source || typeof source !== 'object') return null;
    const value = source as Record<string, unknown>;
    if ((value.kind !== 'article' && value.kind !== 'kagi') ||
      typeof value.title !== 'string' || !value.title || typeof value.feed !== 'string' || !value.feed ||
      (value.category !== undefined && typeof value.category !== 'string') ||
      (value.url !== undefined && typeof value.url !== 'string')) return null;
    return value as unknown as CrossPaperSource;
  }
  catch { return null; }
}

/** Metadata can arrive after the first clipping sync in filename matching mode. */
export function reconcileCrossPaperClippings(db: DB, userId: number, document: string, at: number): string[] {
  const rows = db.prepare(`SELECT id, text, chapter_title, spine_index, source_document FROM clippings
    WHERE user_id = ? AND document = ? AND deleted = 0 AND source_json IS NULL AND source_document IS NOT NULL`)
    .all(userId, document) as unknown as { id: string; text: string; chapter_title: string; spine_index: number; source_document: string }[];
  const bump = db.prepare('UPDATE clipping_sync_clock SET revision = revision + 1 WHERE id = 1');
  const latest = db.prepare(`SELECT MAX(timestamp) AS timestamp FROM (
    SELECT MAX(updated_at) AS timestamp FROM clippings WHERE user_id = ?
      AND (document = ? OR document IN (SELECT alias FROM document_aliases WHERE user_id = ? AND document = ?))
    UNION ALL SELECT MAX(timestamp) FROM clipping_document_watermarks WHERE user_id = ?
      AND (document = ? OR document IN (SELECT alias FROM document_aliases WHERE user_id = ? AND document = ?)))`);
  const update = db.prepare(`UPDATE clippings SET source_json = ?,
    revision = (SELECT revision FROM clipping_sync_clock WHERE id = 1),
    updated_at = MAX(updated_at + 1, ?)
    WHERE user_id = ? AND document = ? AND id = ?`);
  const matched: string[] = [];
  for (const row of rows) {
    const source = matchCrossPaperSource(db, userId, row.source_document, row.text, row.chapter_title, row.spine_index, at);
    if (!source) continue;
    bump.run();
    const timestamp = (latest.get(userId, document, userId, document,
      userId, document, userId, document) as { timestamp: number | null }).timestamp ?? 0;
    update.run(JSON.stringify(source), Math.max(at, timestamp + 1), userId, document, row.id);
    matched.push(row.id);
  }
  return matched;
}
