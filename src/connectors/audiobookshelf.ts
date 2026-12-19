import { ConnectorOperationError } from './types.js';
import {
  cachedEpub, epubPosition, epubSpineTexts, epubTextOffset, epubXPath, epubXPathAt, withEpubMap, type TextEpub,
} from './bookfusion-epub.js';
import { globalOffset, loadAlignment, msAtOffset, offsetAtMs, spineAt } from '../models/audio-alignment.js';
import { decideMatch, extractTitleAuthor, type Candidate } from './matching.js';
import { audioToText, textToAudio } from './spotify.js';
import { getMatchAnchor, getMatchSnapshot, latestProgress, setMatchSnapshot } from './store.js';
import type {
  Connector,
  ConnectorContext,
  Credential,
  DocumentMeta,
  ExternalBook,
  HttpTransport,
  InboundChange,
  Match,
  OutboundEvent,
  PushResult,
  ValidateResult,
} from './types.js';

/**
 * Audiobookshelf connector (Tier 1). Syncs reading position to a self-hosted
 * Audiobookshelf server so your book progress moves the matching audiobook, and
 * (later, via fan-in) vice versa. Self-hosted Whispersync.
 *
 * Position is percentage-based: ABS derives a book's `progress` from
 * `currentTime / duration`, so we map ebook% -> currentTime = pct * duration.
 * This is approximate (text position != audio time) but lands you at roughly
 * the right spot. Verified against api.audiobookshelf.org + the ABS source.
 *
 * When the ABS item also has an EPUB, the device's KOReader XPath is resolved
 * against that EPUB into an exact CFI and sent as `ebookLocation` (with
 * `ebookProgress`). ABS's built-in reader resumes from `ebookLocation` only,
 * so without it "Read" always opened at the start of the book.
 */

interface AbsCred extends Credential {
  server: string;
  token: string;
}

function parseCred(cred: Credential): AbsCred | null {
  const server = typeof cred.server === 'string' ? cred.server.trim() : '';
  const token = typeof cred.token === 'string' ? cred.token.trim() : '';
  if (!server || !token) return null;
  return { server, token };
}

/** Normalize a server URL: add scheme if missing, strip trailing slashes. */
export function baseUrl(server: string): string {
  let url = server.includes('://') ? server : `https://${server}`;
  while (url.endsWith('/')) url = url.slice(0, -1);
  return url;
}

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

async function absGet(http: HttpTransport, c: AbsCred, path: string) {
  const res = await http(`${baseUrl(c.server)}${path}`, { method: 'GET', headers: authHeaders(c.token) });
  let body: any = null;
  if (res.status >= 200 && res.status < 300) {
    try {
      body = await res.json();
    } catch {
      body = null;
    }
  }
  return { status: res.status, body };
}

async function validate(cred: Credential, http: HttpTransport): Promise<ValidateResult> {
  const c = parseCred(cred);
  if (!c) return { ok: false, error: 'server URL and API key are required' };
  try {
    const r = await absGet(http, c, '/api/me');
    if (r.status === 401 || r.status === 403) return { ok: false, error: 'invalid API key' };
    if (r.status >= 200 && r.status < 300) {
      return { ok: true, accountLabel: r.body?.username ? `${r.body.username} @ ${c.server}` : c.server };
    }
    return { ok: false, error: `unexpected status ${r.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Pull book (mediaType === 'book') library ids. */
async function bookLibraryIds(http: HttpTransport, c: AbsCred): Promise<string[]> {
  const r = await absGet(http, c, '/api/libraries');
  const libs = Array.isArray(r.body?.libraries) ? r.body.libraries : [];
  return libs.filter((l: any) => l?.mediaType === 'book' && l?.id).map((l: any) => String(l.id));
}

/** GET a library item, adapting to the { id, media: { metadata, duration } } shape. */
export function itemToCandidate(item: any): (Candidate & { duration?: number }) | null {
  const li = item?.libraryItem ?? item;
  const id = li?.id;
  const meta = li?.media?.metadata;
  const title = meta?.title;
  if (id == null || typeof title !== 'string') return null;
  const duration = typeof li?.media?.duration === 'number' ? li.media.duration : undefined;
  return { externalId: String(id), title, author: meta?.authorName ?? undefined, duration };
}

async function match(cred: Credential, doc: DocumentMeta, http: HttpTransport): Promise<Match | null> {
  const c = parseCred(cred);
  if (!c) return null;
  const ta = extractTitleAuthor(doc);
  if (!ta) return null;
  // ABS search matches best on the title alone; author is only used to score
  // and disambiguate the results (searching "title author" returns little).
  const q = ta.title.trim();

  const libIds = await bookLibraryIds(http, c);
  const candidates: (Candidate & { duration?: number })[] = [];
  for (const libId of libIds.length ? libIds : ['']) {
    const path = libId
      ? `/api/libraries/${encodeURIComponent(libId)}/search?q=${encodeURIComponent(q)}`
      : '';
    if (!path) continue;
    const r = await absGet(http, c, path);
    const books = Array.isArray(r.body?.book) ? r.body.book : Array.isArray(r.body?.results) ? r.body.results : [];
    for (const b of books) {
      const cand = itemToCandidate(b);
      if (cand) candidates.push(cand);
    }
  }
  if (candidates.length === 0) return null;
  const decision = decideMatch(ta.title, ta.author, candidates);
  if (!decision.accepted || !decision.best) return null;
  const chosen = candidates.find((x) => x.externalId === decision.best!.externalId);
  return {
    externalId: decision.best.externalId,
    // Cache the duration so push doesn't need an extra fetch.
    externalEdition: chosen?.duration != null ? String(chosen.duration) : null,
    confidence: decision.best.score,
    queryUsed: q,
    title: chosen?.title ?? null,
    author: chosen?.author ?? null,
  };
}

/** Books the user has in progress (a small, high-signal candidate pool). */
async function listCurrentlyReading(cred: Credential, http: HttpTransport): Promise<ExternalBook[]> {
  const c = parseCred(cred);
  if (!c) return [];
  const r = await absGet(http, c, '/api/me/items-in-progress');
  const items = Array.isArray(r.body?.libraryItems) ? r.body.libraryItems : [];
  const out: ExternalBook[] = [];
  for (const it of items) {
    const cand = itemToCandidate(it);
    if (cand) out.push({ externalId: cand.externalId, title: cand.title, author: cand.author ?? null, edition: cand.duration != null ? String(cand.duration) : null });
  }
  return out;
}

/** Search the user's book libraries (for the manual-match picker). */
async function search(cred: Credential, query: string, http: HttpTransport): Promise<ExternalBook[]> {
  const c = parseCred(cred);
  if (!c) return [];
  const libIds = await bookLibraryIds(http, c);
  const out: ExternalBook[] = [];
  for (const libId of libIds) {
    const r = await absGet(http, c, `/api/libraries/${encodeURIComponent(libId)}/search?q=${encodeURIComponent(query)}`);
    const books = Array.isArray(r.body?.book) ? r.body.book : Array.isArray(r.body?.results) ? r.body.results : [];
    for (const b of books) {
      const cand = itemToCandidate(b);
      if (cand) out.push({ externalId: cand.externalId, title: cand.title, author: cand.author ?? null, edition: cand.duration != null ? String(cand.duration) : null });
    }
  }
  return out;
}

/** Fetch an item's audiobook duration in seconds (null if unknown). */
async function fetchDuration(http: HttpTransport, c: AbsCred, externalId: string): Promise<number | null> {
  const r = await absGet(http, c, `/api/items/${encodeURIComponent(externalId)}?expanded=1`);
  return fetchDurationFrom(r.body?.media);
}

/** An item's duration from its media: media.duration, else the audio files summed. */
function fetchDurationFrom(media: any): number | null {
  const d = media?.duration;
  if (typeof d === 'number' && d > 0) return d;
  // Fall back to summing the audio files (older ABS items omit media.duration).
  const files = Array.isArray(media?.audioFiles) ? media.audioFiles : [];
  const sum = files.reduce((acc: number, f: any) => acc + (typeof f?.duration === 'number' ? f.duration : 0), 0);
  return sum > 0 ? sum : null;
}

/**
 * The item's chapters with where each starts (ms), for the calibration picker,
 * plus the listening position. A chapterless item is one "track" spanning the book.
 */
export async function absTracks(cred: Credential, externalId: string, http: HttpTransport) {
  const c = parseCred(cred);
  if (!c) throw new ConnectorOperationError('bad credential', false, true);
  const [item, prog] = await Promise.all([
    absGet(http, c, `/api/items/${encodeURIComponent(externalId)}?expanded=1`),
    absGet(http, c, `/api/me/progress/${encodeURIComponent(externalId)}`),
  ]);
  if (item.status === 401 || item.status === 403) throw new ConnectorOperationError('unauthorized', false, true);
  if (item.status < 200 || item.status >= 300) throw new ConnectorOperationError(`Audiobookshelf item request failed (${item.status})`, item.status >= 500);
  const total_ms = Math.round((fetchDurationFrom(item.body?.media) ?? 0) * 1000);
  const chapters = Array.isArray(item.body?.media?.chapters) ? item.body.media.chapters : [];
  const tracks = chapters.length
    ? chapters.map((ch: any, index: number) => ({
        index, name: String(ch?.title ?? `Chapter ${index + 1}`),
        start_ms: Math.round((Number(ch?.start) || 0) * 1000),
        duration_ms: Math.max(0, Math.round(((Number(ch?.end) || 0) - (Number(ch?.start) || 0)) * 1000)),
      }))
    : [{ index: 0, name: 'Whole book', start_ms: 0, duration_ms: total_ms }];
  const p = prog.body;
  const position_ms = typeof p?.currentTime === 'number' ? Math.round(p.currentTime * 1000) : null;
  return { tracks, total_ms, position_ms, finished: !!p?.isFinished, listened_pct: total_ms && position_ms != null ? position_ms / total_ms : null };
}

/** Resolve the audiobook duration (seconds): cached on the match, else fetch. */
async function resolveDuration(http: HttpTransport, c: AbsCred, m: Match): Promise<number | null> {
  const cached = m.externalEdition ? Number(m.externalEdition) : NaN;
  if (Number.isFinite(cached) && cached > 0) return cached;
  return fetchDuration(http, c, m.externalId);
}

/** Resolve+cache the duration for a chosen item (called when a match is saved). */
async function resolveEdition(cred: Credential, externalId: string, http: HttpTransport): Promise<string | null> {
  const c = parseCred(cred);
  if (!c) return null;
  const d = await fetchDuration(http, c, externalId);
  return d != null ? String(d) : null;
}

/** Items recently found to have no downloadable EPUB (audio-only), so pushes skip the lookup. */
const noEpub = new Map<string, number>();
const NO_EPUB_TTL = 60 * 60 * 1000;

function noEpubKey(c: AbsCred, externalId: string): string {
  return `${baseUrl(c.server)}\n${externalId}`;
}

/**
 * The item's EPUB, briefly cached (text entries only). Prefers the primary ebook,
 * but falls back to the ebook file ABS lists as supplementary - libraries with
 * "Audiobooks only" set never promote the EPUB to `media.ebookFile`, so the
 * primary endpoint answers 404 even though the file is right there.
 */
function absEpub(http: HttpTransport, c: AbsCred, externalId: string): Promise<TextEpub> {
  const headers = { authorization: `Bearer ${c.token}` };
  const itemUrl = `${baseUrl(c.server)}/api/items/${encodeURIComponent(externalId)}`;
  return cachedEpub(['audiobookshelf', baseUrl(c.server), c.token, externalId], async () => {
    const res = await http(`${itemUrl}/ebook`, { method: 'GET', headers });
    if (res.status >= 200 && res.status < 300) return res;
    const item = await http(`${itemUrl}?expanded=1`, { method: 'GET', headers });
    if (item.status < 200 || item.status >= 300) {
      throw new ConnectorOperationError(
        `ABS ebook download failed (${res.status})`, item.status >= 500 || item.status === 429
      );
    }
    const expanded: any = await item.json();
    const files: any[] = Array.isArray(expanded?.libraryFiles) ? expanded.libraryFiles : [];
    const ebook = files.find((file: any) =>
      file?.fileType === 'ebook' && typeof file?.metadata?.filename === 'string' &&
      /\.epub$/i.test(file.metadata.filename));
    if (ebook) {
      return http(`${itemUrl}/file/${encodeURIComponent(String(ebook.ino))}`, { method: 'GET', headers });
    }
    if (res.status === 404 || res.status === 400) noEpub.set(noEpubKey(c, externalId), Date.now() + NO_EPUB_TTL);
    // A missing EPUB is permanent for this item; rate limits and outages are not.
    throw new ConnectorOperationError(`ABS ebook download failed (${res.status})`, res.status >= 500 || res.status === 429);
  });
}

function knownNoEpub(c: AbsCred, externalId: string): boolean {
  const key = noEpubKey(c, externalId);
  const until = noEpub.get(key);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  noEpub.delete(key);
  return false;
}

/** Test hook: forget which items were found to have no EPUB. */
export function clearAbsNoEpubCache(): void {
  noEpub.clear();
}

export interface AlignmentSource {
  /** Visible text of each EPUB spine item, in reading order. */
  spines: string[];
  /** Audio files in playback order, each fetchable by the transcriber. */
  files: { url: string; headers: Record<string, string>; durationMs: number }[];
  durationMs: number;
}

/**
 * Everything word-level alignment needs for one item: the EPUB's text and the
 * ordered audio files (with the auth header, so transcoders can pull them).
 * Throws a non-retryable error for audio-only or EPUB-less items.
 */
export async function absAlignmentSource(
  cred: Credential, externalId: string, http: HttpTransport
): Promise<AlignmentSource> {
  const c = parseCred(cred);
  if (!c) throw new ConnectorOperationError('bad credential', false, true);
  const item = await absGet(http, c, `/api/items/${encodeURIComponent(externalId)}?expanded=1`);
  if (item.status === 401 || item.status === 403) throw new ConnectorOperationError('unauthorized', false, true);
  if (item.status < 200 || item.status >= 300) {
    throw new ConnectorOperationError(`Audiobookshelf item request failed (${item.status})`, item.status === 429 || item.status >= 500);
  }
  const audioFiles: any[] = (Array.isArray(item.body?.media?.audioFiles) ? item.body.media.audioFiles : [])
    .filter((f: any) => f && !f.exclude && (typeof f.ino === 'string' || typeof f.ino === 'number'));
  if (!audioFiles.length) throw new ConnectorOperationError('item has no audio files', false);
  const epub = await absEpub(http, c, externalId);
  const spines = await epubSpineTexts(epub);
  if (!spines.some(text => text.trim())) {
    throw new ConnectorOperationError('EPUB has no extractable text', false);
  }
  const headers = { authorization: `Bearer ${c.token}` };
  const files = audioFiles.map((file: any) => ({
    url: `${baseUrl(c.server)}/api/items/${encodeURIComponent(externalId)}/file/${encodeURIComponent(String(file.ino))}`,
    headers,
    durationMs: Math.round((Number(file.duration) || 0) * 1000),
  }));
  const durationMs = Math.round((fetchDurationFrom(item.body?.media) ?? files.reduce((sum, f) => sum + f.durationMs / 1000, 0)) * 1000);
  return { spines, files, durationMs };
}

/**
 * Resolve a KOReader XPath to an EPUB CFI in the ABS item's own EPUB. Null when
 * the item has no EPUB or the position can't be placed - the push still lands
 * the percentage, it just can't give ABS's reader an exact resume point.
 */
async function resolveCfi(
  http: HttpTransport, c: AbsCred, m: Match, xpath: string, ctx?: ConnectorContext
): Promise<string | null> {
  if (knownNoEpub(c, m.externalId)) return null;
  try {
    const at = await withEpubMap(ctx, 'audiobookshelf', m.externalId, () => absEpub(http, c, m.externalId), (b) => epubPosition(b, xpath));
    return at.cfi;
  } catch (err) {
    // ABS's reader then keeps its older ebookLocation, so this is worth seeing.
    if (!knownNoEpub(c, m.externalId)) {
      console.error(JSON.stringify({ msg: 'audiobookshelf ebook position not placed', connector: 'audiobookshelf',
        user_id: ctx?.userId, external_id: m.externalId, error: err instanceof Error ? err.message : 'unknown' }));
    }
    return null;
  }
}

/**
 * ABS's reader shows a bigger page than CrossPoint and saves the START of the page
 * it shows, so opening it at our spot saves a spot up to a page behind ours. Anything
 * within this many characters behind ours in the same chapter is that same page.
 */
const ABS_PAGE_CHARS = 4000;

/** A position from ABS's reader, and whether it is the page already holding ours. */
async function absReadingSpot(
  http: HttpTransport, c: AbsCred, m: Match, cfi: string, ctx: ConnectorContext | undefined,
  ours: { progress: string } | null
): Promise<{ xpath: string; samePage: boolean | null } | null> {
  if (knownNoEpub(c, m.externalId)) return null;
  try {
    return await withEpubMap(ctx, 'audiobookshelf', m.externalId, () => absEpub(http, c, m.externalId), async (b) => {
      const xpath = await epubXPath(b, cfi);
      // Our own spot may not resolve in ABS's EPUB; ABS's spot still counts without it.
      const mine = ours?.progress?.startsWith('/body') ? await epubTextOffset(b, ours.progress).catch(() => null) : null;
      if (!mine) return { xpath, samePage: null };
      const theirs = await epubTextOffset(b, xpath);
      const behind = mine.offset - theirs.offset;
      return { xpath, samePage: theirs.spine === mine.spine && behind >= 0 && behind <= ABS_PAGE_CHARS };
    });
  } catch {
    return null;
  }
}

/**
 * Pull this book's ABS position when a device asks for progress (and match it on
 * demand), so opening a book you've been listening to jumps to the audiobook's
 * spot before the device's older position is pushed over it.
 *
 * One ABS progress record holds both sides: the listening time (`currentTime`,
 * `progress`) and the reader's spot (`ebookLocation`, a CFI, with `ebookProgress`).
 * Whichever side moved since our last position is the one that counts.
 */
async function pullProgress(
  cred: Credential, m: Match, http: HttpTransport, sinceMs: number, ctx?: ConnectorContext
): Promise<InboundChange | null> {
  const c = parseCred(cred);
  if (!c) return null;
  const { status, body: p } = await absGet(http, c, `/api/me/progress/${encodeURIComponent(m.externalId)}`);
  if (status === 404) return null; // No reading position yet.
  if (status < 200 || status >= 300 || !p) {
    throw new ConnectorOperationError(`Audiobookshelf progress request failed (${status})`, status === 429 || status >= 500, status === 401 || status === 403);
  }
  const lu = typeof p?.lastUpdate === 'number' ? p.lastUpdate : 0;
  if (!p || lu <= sinceMs) return null;
  const hasAudio = typeof p.duration === 'number' && p.duration > 0;
  const finished = !!p.isFinished;
  const change = (percentage: number, extra: Partial<InboundChange> = {}): InboundChange => ({
    externalId: m.externalId, percentage: Math.max(0, Math.min(1, percentage)), finished, ...extra, updatedAtMs: lu,
  });

  // The reader's spot. Ebook-only items are read in ABS's own reader, which records
  // its position as ebookProgress + an ebookLocation CFI rather than `progress`.
  const cfi = typeof p.ebookLocation === 'string' && p.ebookLocation.startsWith('epubcfi(') ? p.ebookLocation : null;
  const ebookPct = typeof p.ebookProgress === 'number' ? p.ebookProgress : null;

  const ours = ctx?.document ? latestProgress(ctx.db, ctx.userId, ctx.document) : null;
  // ABS's reader saves ebookProgress with every ebookLocation, so the value we pushed
  // means its spot hasn't moved since (and may be one our push couldn't place).
  const readerUnmoved = ebookPct === null || (ours !== null && Math.abs(ebookPct - ours.percentage) < 0.000001);

  if (!hasAudio) {
    if (ebookPct === null) return change(typeof p.progress === 'number' ? p.progress : 0);
    if (readerUnmoved && !finished) return null;
    const spot = cfi ? await absReadingSpot(http, c, m, cfi, ctx, ours) : null;
    // Opening ABS's reader at our spot saves the start of its page: not a move.
    if (spot?.samePage && !finished) return null;
    return change(ebookPct, spot ? { progress: spot.xpath } : {});
  }
  // The listening side, exact to the second. currentTime is what players save;
  // `progress` is derived from it and can lag behind.
  const listened = typeof p.currentTime === 'number' && p.currentTime > 0
    ? p.currentTime / p.duration
    : typeof p.progress === 'number' ? p.progress : 0;
  if (!ctx) return change(listened, { precise: true });
  const anchor = ctx.document ? getMatchAnchor(ctx.db, ctx.userId, 'audiobookshelf', ctx.document) : null;
  // Word-level alignment: the listening time maps to an exact ebook position, so
  // the device resumes on the sentence being narrated, not on a percentage. An
  // explicit calibration outranks a generated alignment.
  const alignment = !anchor && !finished ? loadAlignment(ctx.db, ctx.userId, 'audiobookshelf', m.externalId) : null;
  const aligned = alignment && typeof p.currentTime === 'number' ? offsetAtMs(alignment, p.currentTime * 1000) : null;
  let alignedPct: number | null = null;
  let alignedProgress: string | undefined;
  if (alignment && aligned !== null) {
    const at = spineAt(alignment, aligned);
    const total = alignment.spineLengths.reduce((sum, n) => sum + n, 0) || 1;
    alignedPct = Math.max(0, Math.min(1, globalOffset(alignment, at.spine, at.offset) / total));
    alignedProgress = await withEpubMap(ctx, 'audiobookshelf', m.externalId, () => absEpub(http, c, m.externalId), b => epubXPathAt(b, at.spine, at.offset)).catch(() => undefined);
  }
  // "Not the right spot?" calibration: listening % -> reading %.
  const listenPct = alignedPct ?? audioToText(Math.max(0, Math.min(1, listened)), anchor);
  const sides: AbsSides = { listen: listened, ebook: ebookPct };
  const remember = (ch: InboundChange) => { observed.set(ch, sides); return ch; };
  const listening = remember(change(listenPct, { precise: true, ...(alignedProgress ? { progress: alignedProgress } : {}) }));
  if (finished || !ours) return listening;

  // An item with both: each side moved if it changed since we last saw or set it,
  // since the side that didn't move keeps an older spot (we don't push back to ABS
  // what ABS sent us). Before we have seen both, compare against our position.
  const seen = getMatchSnapshot<AbsSides>(ctx.db, ctx.userId, 'audiobookshelf', m.externalId);
  const listenMove = seen ? Math.abs(listened - seen.listen) : Math.abs(listenPct - ours.percentage);
  const readMove = !cfi || ebookPct === null ? 0
    : seen?.ebook != null ? Math.abs(ebookPct - seen.ebook)
    : readerUnmoved ? 0 : Math.abs(ebookPct - ours.percentage);
  const readMoved = readMove > 0.000001;
  if (!readMoved || (listenMove > PRECISE_MOVE && listenMove >= readMove)) {
    // Nothing moved: ABS only touched the record, and its older listening time isn't news.
    return seen && listenMove <= PRECISE_MOVE ? null : listening;
  }
  const spot = await absReadingSpot(http, c, m, cfi!, ctx, ours);
  const listenMoved = listenMove > PRECISE_MOVE;
  // Opening ABS's reader at our spot saves the start of its page: not a reading move.
  if (spot?.samePage) return listenMoved ? listening : null;
  // Without a record of both sides, a spot we can't compare with ours may just be old.
  if (!seen && spot?.samePage !== false) return listening;
  return remember(change(ebookPct!, spot ? { progress: spot.xpath } : {}));
}

/** A listening move under this is our own push coming back (see fan-in's precise echo window). */
const PRECISE_MOVE = 0.0001;

/** Both sides of an ABS progress record: listening fraction and reader ebookProgress. */
interface AbsSides { listen: number; ebook: number | null }

/** The sides each pulled change was read from, saved once fan-in stores the change. */
const observed = new WeakMap<InboundChange, AbsSides>();

function progressStored(m: Match, ch: InboundChange, ctx: ConnectorContext): void {
  const sides = observed.get(ch);
  if (sides) setMatchSnapshot(ctx.db, ctx.userId, 'audiobookshelf', m.externalId, sides);
}

async function push(
  cred: Credential,
  m: Match,
  ev: OutboundEvent,
  http: HttpTransport,
  ctx?: ConnectorContext
): Promise<PushResult> {
  const c = parseCred(cred);
  if (!c) return { ok: false, retryable: false, needsReauth: true, error: 'bad credential' };
  const pct = Math.max(0, Math.min(1, ev.percentage ?? 0));
  const finished = ev.kind === 'finished' || pct >= 0.999;

  // ABS accepts a `progress` fraction directly, so we can always update the
  // reading position even when we can't resolve the audiobook duration. When we
  // DO know the duration we also send currentTime/duration so the app seeks to
  // the right spot in the audio.
  //
  // IMPORTANT: ABS ignores the `progress` field when the payload also carries
  // `isFinished: false` (verified against a live server) - it only updates the
  // displayed progress if isFinished is absent or true. So we send isFinished
  // ONLY when finishing; otherwise we omit it and let progress/currentTime land.
  const duration = await resolveDuration(http, c, m);
  const anchor = ctx?.document ? getMatchAnchor(ctx.db, ctx.userId, 'audiobookshelf', ctx.document) : null;
  // A user's "not the right spot?" correction outranks a generated alignment.
  const alignment = ctx && !anchor ? loadAlignment(ctx.db, ctx.userId, 'audiobookshelf', m.externalId) : null;
  // Word-level alignment: the reader's exact position becomes an exact audio
  // time, so the audiobook resumes on the word just read instead of on a
  // percentage of the book.
  let currentMs: number | null = null;
  if (alignment && !finished && ev.progress?.startsWith('/body') && !knownNoEpub(c, m.externalId)) {
    const at = await withEpubMap(ctx!, 'audiobookshelf', m.externalId, () => absEpub(http, c, m.externalId), b => epubTextOffset(b, ev.progress!)).catch(() => null);
    if (at) currentMs = msAtOffset(alignment, globalOffset(alignment, at.spine, at.offset));
  }
  // The listening side goes through the calibration; ebookProgress below stays the reading %.
  const total = duration ?? (alignment ? alignment.durationMs / 1000 : 0);
  const audio = currentMs !== null && total > 0
    ? Math.max(0, Math.min(1, currentMs / 1000 / total))
    : ctx ? textToAudio(pct, anchor) : pct;
  const payload: Record<string, unknown> = { progress: finished ? 1 : audio };
  if (finished) payload.isFinished = true;
  if (duration || currentMs !== null) {
    payload.duration = duration ?? total;
    payload.currentTime = currentMs !== null ? currentMs / 1000 : Math.max(0, Math.min(total, audio * total));
  }

  // The ebook side of the same progress record. ABS's reader shows ebookProgress
  // and resumes from ebookLocation (a CFI); `progress` alone opens at page one.
  payload.ebookProgress = finished ? 1 : pct;
  if (!finished && ev.progress?.startsWith('/body')) {
    const cfi = await resolveCfi(http, c, m, ev.progress, ctx);
    if (cfi) payload.ebookLocation = cfi;
  }

  const res = await http(`${baseUrl(c.server)}/api/me/progress/${encodeURIComponent(m.externalId)}`, {
    method: 'PATCH',
    headers: authHeaders(c.token),
    body: JSON.stringify(payload),
  });
  if (res.status === 401 || res.status === 403) {
    return { ok: false, retryable: false, needsReauth: true, error: 'unauthorized' };
  }
  if (res.status === 429) return { ok: false, retryable: true, error: 'rate limited' };
  if (res.status >= 500) return { ok: false, retryable: true, error: `server ${res.status}` };
  if (res.status >= 200 && res.status < 300) {
    // Both sides now hold our position, so a later pull can tell which one moves.
    if (ctx) setMatchSnapshot(ctx.db, ctx.userId, 'audiobookshelf', m.externalId, { listen: finished ? 1 : audio, ebook: finished ? 1 : pct } satisfies AbsSides);
    return { ok: true };
  }
  return { ok: false, retryable: false, error: `unexpected status ${res.status}` };
}

export const audiobookshelfConnector: Connector = {
  id: 'audiobookshelf',
  displayName: 'Audiobookshelf',
  tier: 1,
  capabilities: { read: true, write: true },
  carries: ['progress', 'finished'],
  credentialKind: 'abs',
  beta: false,
  validate,
  match,
  push,
  listCurrentlyReading,
  search,
  resolveEdition,
  pullProgress,
  progressStored,
};
