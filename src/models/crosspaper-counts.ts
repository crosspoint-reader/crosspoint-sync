import type { DB } from '../db/db.js';

const edition = /^CrossPaper (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:[1-9]|[12]\d|3[01]) \d{4}$/;

export function isCrossPaperEdition(book: { title?: string | null; filename?: string | null }): boolean {
  return edition.test(book.title ?? '') || edition.test(book.filename?.replace(/\.epub$/i, '') ?? '');
}

export function includeCrossPaperFinished(db: DB, userId: number): boolean {
  return !!db.prepare('SELECT include_crosspaper_finished FROM users WHERE id = ?').get(userId)?.include_crosspaper_finished;
}

export function setIncludeCrossPaperFinished(db: DB, userId: number, include: boolean): void {
  db.prepare('UPDATE users SET include_crosspaper_finished = ? WHERE id = ?').run(include ? 1 : 0, userId);
}

export function excludedCrossPaperDocuments(db: DB, userId: number): Set<string> {
  if (includeCrossPaperFinished(db, userId)) return new Set();
  const rows = db.prepare('SELECT document, title, filename FROM documents WHERE user_id = ?').all(userId);
  return new Set(rows.filter(isCrossPaperEdition).map((row) => String(row.document)));
}
