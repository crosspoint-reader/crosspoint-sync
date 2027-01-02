import { createHash } from 'node:crypto';
import type { DB } from '../db/db.js';
import type { HttpTransport } from '../connectors/types.js';
import { fetchTransport } from '../connectors/registry.js';
import { documentMeta } from '../connectors/store.js';
import { extractTitleAuthor, scoreCandidate, type Candidate } from '../connectors/matching.js';
import { nowSeconds } from './sync.js';
import { cacheKey, cachedHardcoverBook, hardcoverBook, metadataApiUrl, tidy, type HardcoverBook } from './hardcover-catalog.js';
import {
  LIBRARY_HIT_TTL, hasLibraryCover, isLibraryCoverPath, libraryBook, libraryConfig, MAX_COVER_BYTES, pruneLibraryCovers, readCapped, sameAuthor, sameTitle,
  storeLibraryCover,
  type LibraryBook,
} from './library.js';
import { keepManual } from './manual-details.js';
import { issueTitle, PAPER_NAME } from './newspaper.js';
import { renderCover } from '../render/crosspaper-cover.js';

// A browser cannot read the bytes of a cross-origin cover unless the image host sends
// CORS headers. The share-image fallback fetches one already-chosen cover through the sync
// server instead; redirects and private addresses stay behind safe-fetch's checks.
const SHARE_IMAGE_TYPES = /^image\/(jpeg|png|gif|webp)$/;
export async function fetchCoverImage(http: HttpTransport, source: string): Promise<{ contentType: string; data: Buffer } | null> {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const signal = AbortSignal.timeout(15000);
  for (let hop = 0; hop < 6; hop++) {
    let res: Awaited<ReturnType<HttpTransport>>;
    try {
      res = await http(url.href, {
        method: 'GET',
        headers: { accept: 'image/jpeg,image/png,image/gif,image/webp', 'user-agent': 'CrossPoint Sync' },
        redirect: 'manual',
        signal,
      });
    } catch {
      return null;
    }
    const location = res.headers?.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {});
      try {
        url = new URL(location, url);
      } catch {
        return null;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      continue;
    }
    const contentType = res.headers?.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
    if (res.status !== 200 || !SHARE_IMAGE_TYPES.test(contentType)) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const data = await readCapped(res, MAX_COVER_BYTES).catch(() => null);
    return data?.length ? { contentType, data } : null;
  }
  return null;
}

/** The public cover is the same deterministic image embedded in the edition EPUB. */
export function crossPaperCoverPath(title: string | null, author: string | null): string | null {
  if (author !== 'CrossPoint' || !title) return null;
  const match = /^CrossPaper ([A-Z][a-z]{2}) (\d{1,2}) (\d{4})$/.exec(title);
  if (!match) return null;
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(match[1]);
  if (month < 0) return null;
  const date = new Date(Date.UTC(Number(match[3]), month, Number(match[2]))).toISOString().slice(0, 10);
  return issueTitle(date) === title ? `/api/v1/library/covers/crosspaper-${date}` : null;
}

/** Persist once per date so the public image route never repeatedly rasterizes a cover. */
export function storeCrossPaperCover(db: DB, date: string): void {
  const id = `crosspaper-${date}`;
  if (db.prepare('SELECT 1 FROM library_covers WHERE id = ?').get(id)) return;
  const data = renderCover({ name: PAPER_NAME, date });
  db.prepare(`INSERT OR IGNORE INTO library_covers
    (id, source, digest, content_type, data, fetched_at) VALUES (?, ?, ?, 'image/jpeg', ?, ?)`)
    .run(id, `crosspaper:${date}`, createHash('sha256').update(data).digest('hex'), data, nowSeconds());
}

/**
 * Cover art and print page count from title/author. Covers use the same
 * sources as Mayberry's no-ISBN fallback: iTunes Search (entity=ebook, 600px
 * artwork) first, then Open Library. Page counts come from Open Library's
 * median across editions, then Google Books when GOOGLE_BOOKS_API_KEY is set
 * (keyless Google Books has no quota). A book-metadata API (METADATA_API_URL)
 * and Hardcover fill the rest through hardcoverBook.
 * Only URLs and numbers are stored. A miss is remembered for RETRY_AFTER so we
 * don't hammer any of them.
 */
const RETRY_AFTER = 7 * 86400;
/** A book the user's library didn't have is asked again after a day: it may have been added since. */
const LIBRARY_MISS_RETRY = 86400;
const THRESHOLD = 0.6;
// Open Library asks API clients to identify themselves.
const OL_HEADERS = { 'user-agent': 'crosspoint-sync (https://github.com/crosspoint-reader/crosspoint-sync)' };

type BookCandidate = Candidate & { url?: string; pages?: number };

export interface BookInfo {
  cover: string | null;
  pages: number | null;
}

function best(title: string, author: string, cands: BookCandidate[], has: (c: BookCandidate) => unknown) {
  let top: { c: BookCandidate; score: number } | null = null;
  for (const c of cands) {
    if (!has(c)) continue;
    const score = scoreCandidate(title, author, c);
    if (score >= THRESHOLD && (!top || score > top.score)) top = { c, score };
  }
  return top?.c ?? null;
}

async function safe(p: Promise<BookCandidate[]>): Promise<BookCandidate[]> {
  try {
    return await p;
  } catch {
    return []; // network errors count as a miss
  }
}

// Apple Books is per country: a Japanese book is only in the Japanese store.
function storeFor(text: string): string {
  if (/[\u3040-\u30ff]/.test(text)) return 'jp'; // kana
  if (/[\uac00-\ud7af]/.test(text)) return 'kr'; // hangul
  if (/[\u4e00-\u9fff]/.test(text)) return 'tw'; // han without kana: Chinese
  return 'us';
}

async function itunes(http: HttpTransport, title: string, author: string): Promise<BookCandidate[]> {
  const term = `${title} ${author}`.trim();
  const q = new URLSearchParams({ term, entity: 'ebook', limit: '10', country: storeFor(term) });
  const res = await http(`https://itunes.apple.com/search?${q}`, { method: 'GET', signal: AbortSignal.timeout(8000) });
  if (res.status !== 200) return [];
  const body = (await res.json()) as { results?: { trackName?: string; artistName?: string; artworkUrl100?: string }[] };
  return (body.results ?? [])
    .filter((r) => r.trackName)
    .map((r, i) => ({
      externalId: String(i),
      title: r.trackName!,
      author: r.artistName,
      url: r.artworkUrl100?.replace('100x100bb', '600x600bb'),
    }));
}

async function openLibrary(http: HttpTransport, title: string, author: string): Promise<BookCandidate[]> {
  const q = new URLSearchParams({ title, limit: '10', fields: 'title,author_name,cover_i,number_of_pages_median' });
  if (author) q.set('author', author);
  const res = await http(`https://openlibrary.org/search.json?${q}`, {
    method: 'GET',
    headers: OL_HEADERS,
    signal: AbortSignal.timeout(8000),
  });
  if (res.status !== 200) return [];
  const body = (await res.json()) as {
    docs?: { title?: string; author_name?: string[]; cover_i?: number; number_of_pages_median?: number }[];
  };
  return (body.docs ?? [])
    .filter((d) => d.title)
    .map((d, i) => ({
      externalId: String(i),
      title: d.title!,
      author: d.author_name?.[0],
      url: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg` : undefined,
      pages: d.number_of_pages_median,
    }));
}

async function googleBooks(http: HttpTransport, title: string, author: string, key: string): Promise<BookCandidate[]> {
  const q = new URLSearchParams({
    q: `intitle:${title}${author ? ` inauthor:${author}` : ''}`,
    maxResults: '10',
    fields: 'items(volumeInfo(title,authors,pageCount))',
    key,
  });
  const res = await http(`https://www.googleapis.com/books/v1/volumes?${q}`, {
    method: 'GET',
    signal: AbortSignal.timeout(8000),
  });
  if (res.status !== 200) return [];
  const body = (await res.json()) as { items?: { volumeInfo?: { title?: string; authors?: string[]; pageCount?: number } }[] };
  return (body.items ?? [])
    .filter((v) => v.volumeInfo?.title)
    .map((v, i) => ({
      externalId: String(i),
      title: v.volumeInfo!.title!,
      author: v.volumeInfo!.authors?.[0],
      pages: v.volumeInfo!.pageCount,
    }));
}

/** A title without bracketed edition notes or a trailing ": A Novel". */
export const editionless = (title: string) =>
  title.replace(/\s*[[(][^\])]*[\])]/g, '').replace(/:\s*a novel\s*$/i, '').trim() || title;

export async function findBookInfo(
  http: HttpTransport,
  title: string,
  author: string,
  env: NodeJS.ProcessEnv = process.env,
  known: { cover?: string | null; pages?: number | null } = {}
): Promise<BookInfo> {
  const [apple, ol] = await Promise.all([safe(itunes(http, title, author)), safe(openLibrary(http, title, author))]);
  // `known` (Hardcover's) fills in after the free sources, before the keyed ones.
  let cover = best(title, author, apple, (c) => c.url)?.url ?? best(title, author, ol, (c) => c.url)?.url ?? null;
  // Edition text ("Bel Canto [Movie Tie-In]: A Novel") hides a book from the searches.
  const plain = editionless(title);
  if (!cover && !known.cover && plain !== title) {
    const [apple2, ol2] = await Promise.all([safe(itunes(http, plain, author)), safe(openLibrary(http, plain, author))]);
    cover = best(plain, author, apple2, (c) => c.url)?.url ?? best(plain, author, ol2, (c) => c.url)?.url ?? null;
  }
  cover ??= known.cover ?? null;
  let pages = known.pages ?? best(title, author, ol, (c) => c.pages)?.pages ?? null;
  // A series prefix ("Game Changers 6: The Long Game") hides the book from Open Library.
  const short = title.split(': ').slice(1).join(': ');
  if (!pages && short) pages = best(short, author, await safe(openLibrary(http, short, author)), (c) => c.pages)?.pages ?? null;
  if (!pages && env.GOOGLE_BOOKS_API_KEY) {
    pages = best(title, author, await safe(googleBooks(http, title, author, env.GOOGLE_BOOKS_API_KEY)), (c) => c.pages)?.pages ?? null;
  }
  return { cover, pages };
}

export interface CoverCandidate {
  url: string;
  title: string;
  author: string | null;
  source: 'Apple Books' | 'Open Library';
  pages: number | null;
}

/** Every cover the sources offer for a title, best matches first: the app's cover picker. */
export async function coverCandidates(http: HttpTransport, title: string, author: string): Promise<CoverCandidate[]> {
  const [apple, ol] = await Promise.all([safe(itunes(http, title, author)), safe(openLibrary(http, title, author))]);
  const tagged = [
    ...apple.map((c) => ({ ...c, source: 'Apple Books' as const })),
    ...ol.map((c) => ({ ...c, source: 'Open Library' as const })),
  ].filter((c) => c.url);
  const seen = new Set<string>();
  return tagged
    .map((c) => ({ c, score: scoreCandidate(title, author, c) }))
    .sort((a, b) => b.score - a.score)
    .filter(({ c }) => !seen.has(c.url!) && seen.add(c.url!))
    .slice(0, 12)
    .map(({ c }) => ({ url: c.url!, title: c.title, author: c.author ?? null, source: c.source, pages: c.pages ?? null }));
}

/** findBookInfo from the free sources, cached across users by title/author. */
async function sharedBookInfo(
  db: DB,
  http: HttpTransport,
  title: string,
  author: string,
  env: NodeJS.ProcessEnv,
  known: { cover?: string | null; pages?: number | null }
): Promise<BookInfo> {
  const key = `info:${cacheKey(title, author)}`;
  const hit = db.prepare('SELECT data, checked_at FROM catalog_cache WHERE key = ?').get(key) as
    | { data: string; checked_at: number }
    | undefined;
  const cached = hit ? (JSON.parse(hit.data) as BookInfo) : null;
  if (hit && cached && (cached.pages || nowSeconds() - hit.checked_at < RETRY_AFTER)) {
    return { cover: cached.cover ?? known.cover ?? null, pages: cached.pages ?? known.pages ?? null };
  }
  const info = await findBookInfo(http, title, author, env, known);
  // Hardcover's cover and pages belong to one document's match, not to every book with this title.
  if (known.cover || known.pages) return info;
  db.prepare(
    `INSERT INTO catalog_cache (key, data, checked_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET data = excluded.data, checked_at = excluded.checked_at`
  ).run(key, JSON.stringify(info), nowSeconds());
  return info;
}

/**
 * The user's library (LIBRARY_OPDS_URL) is the truth for a book it holds: its details win. The other
 * sources' answer is kept only when it is the same book (their match is fuzzy and can be another book by
 * the same author), and then fills what the library lacks.
 */
export function withLibrary(
  lib: LibraryBook | null,
  other: HardcoverBook | null,
  reader?: { title: string; author: string }
): HardcoverBook | null {
  if (!lib) return other;
  // The library's rule for the same book: the same author, and the same title apart from a subtitle on one
  // side only (a fuzzy score would take "Saga: Book Two" for "Saga: Book One"). Checked against the reader's
  // own title and author too: the library may hold "Saga" for "Saga: Book One", or list a co-author.
  const agrees =
    other !== null &&
    sameAuthor(lib.author, other.author) &&
    sameTitle(lib.title, other.title) &&
    (!reader || (sameTitle(reader.title, other.title) && (!reader.author.trim() || sameAuthor(reader.author, other.author))));
  const base: HardcoverBook = agrees
    ? other
    : {
        id: '', slug: null, title: lib.title, author: lib.author, moods: [], genres: [], content_warnings: [], rating: null,
        series: null, series_id: null, series_position: null, release_year: null, pages: null, cover: null, description: null,
      };
  const genres = tidy(lib.genres, 6);
  return {
    ...base,
    description: lib.description ?? base.description,
    genres: genres.length ? genres : base.genres,
    series: lib.series ?? base.series,
    series_id: lib.series ? null : base.series_id,
    series_position: lib.series ? lib.series_position : base.series_position,
    release_year: lib.release_year ?? base.release_year,
  };
}

/** The details a library entry supplies, as stored in library_fields (",description,series,"), or null. */
function libraryFields(lib: LibraryBook | null): string | null {
  if (!lib) return null;
  const fields = [
    lib.description && 'description',
    lib.genres.length && 'genres',
    lib.series && 'series',
    lib.release_year && 'release_year',
  ].filter(Boolean);
  return fields.length ? `,${fields.join(',')},` : null;
}

/** Writes below apply only while the book is still the one a lookup started with (no title or author edit since). */
type Identity = { title: string | null; author: string | null };
const SAME = 'AND title IS ? AND author IS ?';
const same = (id: Identity) => [id.title, id.author] as const;

/**
 * The library's own details, stored while the other sources can't answer yet: hc_checked_at stays as it
 * is, so they are asked again. Only what the library has is written; details set by hand stay.
 */
function saveLibraryDetails(db: DB, userId: number, document: string, lib: LibraryBook, id: Identity): void {
  const genres = tidy(lib.genres, 6);
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  if (lib.description) sets.push(keepManual('description')), values.push(lib.description);
  if (genres.length) sets.push(keepManual('genres')), values.push(JSON.stringify(genres));
  // The library's series replaces another source's, and with it that source's series id.
  if (lib.series) {
    sets.push(keepManual('series'), keepManual('series_position'), keepManual('hc_series_id'));
    values.push(lib.series, lib.series_position, null);
  }
  if (lib.release_year) sets.push(keepManual('release_year')), values.push(lib.release_year);
  if (!sets.length) return;
  // Added to what came from the library before: fields not written here keep their earlier source.
  sets.push("library_fields = COALESCE(library_fields, '') || ?");
  values.push(libraryFields(lib));
  db.prepare(`UPDATE documents SET ${sets.join(', ')} WHERE user_id = ? AND document = ? ${SAME}`).run(...values, userId, document, ...same(id));
}

/** The Hardcover match a lookup started with. */
type HardcoverMatch = { hc_id: string | null; hc_manual: number };

/** Store Hardcover's details on a document (a miss just records the check). Details set by hand stay, and so
 *  does a Hardcover match set by hand. Nothing is written over a match set by hand while the lookup ran: that
 *  match is looked up on the next round. */
function saveHardcover(
  db: DB, userId: number, document: string, hc: HardcoverBook | null, id: Identity, match: HardcoverMatch, lib: LibraryBook | null = null
): boolean {
  const json = (v: string[] | undefined) => (v?.length ? JSON.stringify(v) : null);
  return db.prepare(
    `UPDATE documents SET ${keepManual('hc_id')}, ${keepManual('hc_slug')}, ${keepManual('moods')}, ${keepManual('genres')},
       ${keepManual('content_warnings')}, rating = ?, ${keepManual('series')}, ${keepManual('hc_series_id')},
       ${keepManual('series_position')}, ${keepManual('release_year')}, ${keepManual('description')}, hc_checked_at = ?,
       library_fields = ?
     WHERE user_id = ? AND document = ? ${SAME} AND hc_manual = ? AND (hc_manual = 0 OR hc_id IS ?)`
  ).run(
    hc?.id || null, hc?.slug ?? null, json(hc?.moods), json(hc?.genres), json(hc?.content_warnings), hc?.rating ?? null,
    hc?.series ?? null, hc?.series_id ?? null, hc?.series_position ?? null, hc?.release_year ?? null,
    hc?.description ?? null, nowSeconds(), libraryFields(lib), userId, document, ...same(id), match.hc_manual, match.hc_id
  ).changes > 0;
}

/** Cached cover URL + print page count for a document, resolving on first ask. The user's library
 *  (LIBRARY_OPDS_URL) is asked first. With it, METADATA_API_URL or HARDCOVER_API_KEY set, also fills the
 *  document's book details once. */
export async function documentInfo(
  db: DB,
  userId: number,
  document: string,
  http: HttpTransport = fetchTransport,
  env: NodeJS.ProcessEnv = process.env,
  // Hardcover lookups are throttled to ~1/s, so only the background enricher asks for them.
  { hardcover = false }: { hardcover?: boolean } = {}
): Promise<BookInfo> {
  const row = db
    .prepare(
      `SELECT title, author, cover_url, cover_manual, cover_library, page_count, cover_checked_at, hc_checked_at, hc_id, hc_manual, library_checked_at,
         library_match FROM documents WHERE user_id = ? AND document = ?`
    )
    .get(userId, document) as
    | {
        title: string | null;
        author: string | null;
        cover_url: string | null;
        cover_manual: number;
        cover_library: number;
        page_count: number | null;
        cover_checked_at: number | null;
        hc_checked_at: number | null;
        hc_id: string | null;
        hc_manual: number;
        library_checked_at: number | null;
        library_match: number;
      }
    | undefined;
  if (!row) return { cover: null, pages: null }; // no metadata, nothing to search on
  const paperCover = crossPaperCoverPath(row.title, row.author);
  if (paperCover && !row.cover_manual) {
    storeCrossPaperCover(db, paperCover.slice(-10));
    db.prepare(`UPDATE documents SET cover_url = ?, cover_checked_at = ?, cover_library = 0
      WHERE user_id = ? AND document = ? AND cover_manual = 0 AND title IS ? AND author IS ?
        AND (cover_url IS NOT ? OR cover_checked_at IS NULL)`)
      .run(paperCover, nowSeconds(), userId, document, row.title, row.author, paperCover);
    return { cover: paperCover, pages: row.page_count };
  }
  if (row.cover_library && !row.cover_manual && isLibraryCoverPath(row.cover_url) && !hasLibraryCover(db, row.cover_url)) {
    // A library cover this server doesn't hold (an account restored from another server): treat it as none.
    db.prepare('UPDATE documents SET cover_url = NULL, cover_library = 0, cover_checked_at = NULL WHERE user_id = ? AND document = ? AND cover_url = ?')
      .run(userId, document, row.cover_url);
    row.cover_url = null;
    row.cover_library = 0;
    row.cover_checked_at = null;
    row.library_checked_at = null;
  }
  const meta = documentMeta(db, userId, document);
  const id: Identity = { title: meta.title, author: meta.author };
  const want = extractTitleAuthor(meta);
  // With a Hardcover match set by hand, a book the title search finds is used only when it is that one:
  // anything else is another book's details.
  const own = (found: HardcoverBook | null) => (!row.hc_manual || found?.id === row.hc_id ? found : null);

  // The user's own library goes first. A book is due when the library never answered for it, didn't
  // have it a day ago, or had it a week ago (the library, or LIBRARY_OPDS_URL, may have changed since).
  // Normal reads ask only for books without a cover; the background enricher also brings books with
  // older covers and details in line.
  const now = nowSeconds();
  const libraryOn = !!want && libraryConfig(env) !== null;
  const due =
    libraryOn &&
    (hardcover || !row.cover_url) &&
    (row.library_checked_at == null ||
      now - row.library_checked_at >= (row.library_match ? LIBRARY_HIT_TTL : LIBRARY_MISS_RETRY));
  const asked = due || (libraryOn && row.library_match) ? await libraryBook(db, http, want!.title, want!.author, env) : null;
  const lib = asked === 'later' ? null : asked;
  if (due && asked !== 'later') {
    let coverFailed = false;
    if (lib?.cover && !row.cover_manual) {
      // The library's cover replaces an automatic one (found earlier, or while the library was down).
      // A due book fetches it again: it may have changed, or the last download failed.
      const path = await storeLibraryCover(db, http, lib.cover, env, { refresh: true });
      coverFailed = !path;
      if (path && path !== row.cover_url) {
        // Not over a cover the user picked, or a book the user renamed, while this was running. The page
        // count lookup below still runs: the library's cover doesn't make it fresh.
        const set = db
          .prepare(`UPDATE documents SET cover_url = ?, cover_library = 1 WHERE user_id = ? AND document = ? AND cover_manual = 0 ${SAME}`)
          .run(path, userId, document, ...same(id));
        if (set.changes) {
          row.cover_url = path;
          row.cover_library = 1;
        }
      }
    } else if (!lib?.cover && row.cover_library && !row.cover_manual) {
      // The library no longer has a cover (or the book) for it: drop its old one so the other sources fill in.
      const set = db
        .prepare(
          `UPDATE documents SET cover_url = NULL, cover_library = 0, cover_checked_at = NULL
           WHERE user_id = ? AND document = ? AND cover_manual = 0 AND cover_library = 1 ${SAME}`
        )
        .run(userId, document, ...same(id));
      if (set.changes) {
        row.cover_url = null;
        row.cover_library = 0;
        row.cover_checked_at = null;
      }
    }
    // Details stored before the library had the book: its own go over them now (those set by hand stay).
    if (lib && row.hc_checked_at != null) {
      const cached = row.hc_id ? own(cachedHardcoverBook(db, want!.title, want!.author)) : null;
      // A match set by hand can't be looked up by title, so asking again would find nothing new.
      if (row.hc_id && !cached && !row.hc_manual) {
        // The other source's answer isn't cached any more, so it can't be checked against the library: the
        // library's details go in now and that source is asked again below (or on the next round), instead
        // of wiping its details or keeping them unchecked.
        saveLibraryDetails(db, userId, document, lib, id);
        db.prepare(`UPDATE documents SET hc_checked_at = NULL WHERE user_id = ? AND document = ? ${SAME}`).run(userId, document, ...same(id));
        row.hc_checked_at = null;
      } else {
        saveHardcover(db, userId, document, withLibrary(lib, cached, want!), id, row, lib);
      }
    }
    // A cover that couldn't be fetched counts as a miss for now, so it is tried again after a day.
    db.prepare(`UPDATE documents SET library_checked_at = ?, library_match = ? WHERE user_id = ? AND document = ? ${SAME}`).run(
      now, lib && !coverFailed ? 1 : 0, userId, document, ...same(id)
    );
  }
  const external = metadataApiUrl(env) || env.HARDCOVER_API_KEY || env.ISBNDB_API_KEY;
  let hc: HardcoverBook | null = null;
  let stale = false;
  // A library that can't be asked right now leaves the book for the next round, so its details aren't missed.
  if (hardcover && want && (external || libraryConfig(env)) && row.hc_checked_at == null && asked !== 'later') {
    const found = external
      ? await hardcoverBook(db, http, want.title, want.author, env.HARDCOVER_API_KEY ?? '', metadataApiUrl(env), env.ISBNDB_API_KEY, env.METADATA_API_KEY)
      : null;
    if (found !== 'later') {
      hc = withLibrary(lib, own(found), want);
      // Not stored: the match (or the book) changed by hand while this ran, so its cover and pages don't apply either.
      if (!saveHardcover(db, userId, document, hc, id, row, lib)) [hc, stale] = [null, true];
    } else if (lib) {
      saveLibraryDetails(db, userId, document, lib, id);
    }
  }
  // A book matched earlier: its Hardcover details are in the cache, no lookup needed.
  if (!hc && !stale && want && row.hc_id) hc = withLibrary(lib, own(cachedHardcoverBook(db, want.title, want.author)), want);
  // Hardcover's print page count is the stats source of truth, and its cover fills
  // a gap the free sources left, even when the cover lookup below is still cached
  // (it often ran before the throttled Hardcover lookup did).
  if (!row.page_count && hc?.pages) {
    row.page_count = hc.pages;
    // Only into an empty page count: one set by hand while this ran stays.
    db.prepare(`UPDATE documents SET page_count = ? WHERE user_id = ? AND document = ? AND page_count IS NULL ${SAME}`).run(
      hc.pages, userId, document, ...same(id)
    );
  }
  if (!row.cover_url && hc?.cover) {
    row.cover_url = hc.cover;
    // Only into a still empty slot: another lookup for this book may have stored a cover meanwhile.
    db.prepare(`UPDATE documents SET cover_url = ?, cover_library = 0 WHERE user_id = ? AND document = ? AND cover_url IS NULL ${SAME}`).run(
      hc.cover, userId, document, ...same(id)
    );
  }
  let info: BookInfo = { cover: row.cover_url, pages: row.page_count };
  const fresh = (row.cover_url && row.page_count) || (row.cover_checked_at && nowSeconds() - row.cover_checked_at < RETRY_AFTER);
  if (!fresh) {
    const found = want
      ? await sharedBookInfo(db, http, want.title, want.author, env, { cover: hc?.cover, pages: hc?.pages })
      : { cover: null, pages: null };
    info = { cover: row.cover_url ?? found.cover, pages: row.page_count ?? found.pages };
    // A page count set by hand while this ran stays.
    db.prepare(`UPDATE documents SET page_count = COALESCE(page_count, ?), cover_checked_at = ? WHERE user_id = ? AND document = ? ${SAME}`).run(
      info.pages, nowSeconds(), userId, document, ...same(id)
    );
    // A cover found here only goes into a still empty slot: a cover the user picked, or one another lookup
    // for this book stored meanwhile (e.g. the library's), stays.
    if (!row.cover_url && found.cover) {
      db.prepare(`UPDATE documents SET cover_url = ?, cover_library = 0 WHERE user_id = ? AND document = ? AND cover_url IS NULL ${SAME}`).run(
        found.cover, userId, document, ...same(id)
      );
    }
  }
  // What is stored now: a cover the user picked, or a title edit, while this ran wins over what was found here.
  const stored = db.prepare('SELECT cover_url, page_count FROM documents WHERE user_id = ? AND document = ?').get(userId, document) as
    | { cover_url: string | null; page_count: number | null }
    | undefined;
  return stored ? { cover: stored.cover_url, pages: stored.page_count } : info;
}

// Books still waiting on Hardcover details, filled in the background a few at a
// time (lookups are throttled, so this never holds up a request).
const enriching = new Set<number>();
let lastPrune = 0;
export function enrichSoon(db: DB, userId: number, http: HttpTransport = fetchTransport, env: NodeJS.ProcessEnv = process.env, limit = 10): void {
  const library = libraryConfig(env) !== null;
  if (!(metadataApiUrl(env) || env.HARDCOVER_API_KEY || env.ISBNDB_API_KEY || library) || enriching.has(userId)) return;
  // Covers dropped by edits or a library that no longer has them are cleaned up here too, at most hourly.
  if (library && Date.now() - lastPrune > 3600_000) {
    lastPrune = Date.now();
    pruneLibraryCovers(db);
  }
  // With a library: also books it never answered for, its misses once a day old and its hits once a week old.
  const docs = db
    .prepare(
      `SELECT document FROM documents WHERE user_id = ?
         AND (hc_checked_at IS NULL
              OR (? AND (library_checked_at IS NULL
                         OR library_checked_at < CASE WHEN library_match = 1 THEN ? ELSE ? END)))
         AND (title IS NOT NULL OR filename IS NOT NULL)
         -- CrossPaper has its own cover; leave limited external lookups for ordinary books.
         AND NOT (title GLOB 'CrossPaper *' AND author = 'CrossPoint')
         ORDER BY updated_at DESC LIMIT ?`
    )
    .all(userId, library ? 1 : 0, nowSeconds() - LIBRARY_HIT_TTL, nowSeconds() - LIBRARY_MISS_RETRY, limit) as { document: string }[];
  if (!docs.length) return;
  enriching.add(userId);
  (async () => {
    for (const d of docs) await documentInfo(db, userId, d.document, http, env, { hardcover: true }).catch(() => null);
  })().finally(() => enriching.delete(userId));
}
