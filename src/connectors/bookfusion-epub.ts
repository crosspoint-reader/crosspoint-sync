import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { crc32, gunzipSync, gzipSync } from 'node:zlib';
import { DOMParser, onErrorStopParsing, XMLSerializer, type Element, type Node } from '@xmldom/xmldom';
import { fromBufferPromise } from 'yauzl';
import type { DB } from '../db/db.js';
import { ConnectorOperationError, type HttpTransport } from './types.js';

// Providers (BookFusion) ignore Range, so image-heavy books arrive whole. Only the
// download is this big, and only briefly: the cache keeps just the text entries.
const MAX_ARCHIVE = 200 * 1024 * 1024;
const MAX_XML = 1024 * 1024;
const MAX_CACHE = 32 * 1024 * 1024;
const CACHE_TTL = 15 * 60 * 1000;
// Everything a position lookup can read: container, package, and XHTML chapters.
const TEXT_ENTRY = /^META-INF\/|\.(?:x?html?|xml|opf|ncx)$/i;

/** An EPUB's text entries by path; null marks an entry too large to parse. */
export type TextEpub = Map<string, Buffer | null>;
export type Epub = Buffer | TextEpub;

const cache = new Map<string, { book: TextEpub; size: number; expires: number }>();

export function clearBookFusionEpubCache(): void { cache.clear(); }

function invalid(reason: string): never {
  throw new ConnectorOperationError(`EPUB position: ${reason}`, false);
}

function checkStatus(status: number, authenticated = true): void {
  if (status >= 200 && status < 300) return;
  throw new ConnectorOperationError(
    `BookFusion EPUB download failed (${status})`, status === 429 || status >= 500 || (!authenticated && status === 403),
    authenticated && (status === 401 || status === 403)
  );
}

/** Cache only archive text, bounded across all accounts. Tokens never appear in cache keys. */
export async function bookFusionEpub(
  token: string, bookId: string, headers: Record<string, string>, http: HttpTransport
): Promise<TextEpub> {
  return cachedEpub([token, bookId], async (signal) => {
    const link = await http(`https://www.bookfusion.com/api/user/books/${encodeURIComponent(bookId)}/download`, {
      method: 'POST', headers, body: '{}', signal,
    });
    checkStatus(link.status);
    const data = await link.json() as { url?: unknown };
    if (typeof data?.url !== 'string') invalid('download URL missing');
    const url = new URL(data.url);
    // Download URLs come from BookFusion; never forward its bearer token to storage.
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
        !['bookfusion.com', 'amazonaws.com', 'cloudfront.net'].some(
          host => url.hostname === host || url.hostname.endsWith(`.${host}`)
        )) invalid('unsupported EPUB download host');
    const res = await http(url.href, { method: 'GET', signal, redirect: 'error' });
    checkStatus(res.status, false);
    return res;
  });
}

/** Unzip just the text entries; images, fonts, and media are skipped without inflating. */
async function textEntries(bytes: Buffer, maxBytes = Infinity): Promise<TextEpub> {
  const zip = await fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true });
  const book: TextEpub = new Map();
  let total = 0;
  const seen = new Set<string>();
  try {
    for await (const entry of zip.eachEntry()) {
      if (seen.size >= 10_000) invalid('EPUB has too many entries');
      if (seen.has(entry.fileName)) invalid('duplicate EPUB entry');
      seen.add(entry.fileName);
      if (!TEXT_ENTRY.test(entry.fileName)) continue;
      if (entry.uncompressedSize > MAX_XML) { book.set(entry.fileName, null); continue; }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        size += chunk.length;
        total += chunk.length;
        if (total > maxBytes) invalid('EPUB text is too large');
        if (size > MAX_XML) invalid('EPUB XML exceeds 1 MiB');
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks, size);
      if (crc32(data) !== entry.crc32) invalid('EPUB entry checksum mismatch');
      book.set(entry.fileName, data);
    }
  } finally { zip.close(); }
  return book;
}

/**
 * Download an EPUB once per key (hashed, so tokens never sit in cache keys), capped
 * at 200 MiB, and cache only its text entries briefly across all accounts. `load`
 * returns the checked response whose body is the archive.
 */
export async function cachedEpub(
  keyParts: unknown[], load: (signal: AbortSignal) => Promise<Awaited<ReturnType<HttpTransport>>>
): Promise<TextEpub> {
  const key = createHash('sha256').update(JSON.stringify(keyParts)).digest('hex');
  for (const [id, entry] of cache) if (entry.expires <= Date.now()) cache.delete(id);
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached.book;
  }
  const signal = AbortSignal.timeout(30_000);
  const res = await load(signal);
  if (!res.body) invalid('EPUB response has no body');
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_ARCHIVE) invalid('EPUB exceeds 200 MiB');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const book = await textEntries(Buffer.concat(chunks, size));
  const bookSize = [...book.values()].reduce((sum, data) => sum + (data?.length ?? 0), 0);
  let retained = [...cache.values()].reduce((sum, entry) => sum + entry.size, 0);
  for (const [id, entry] of cache) {
    if (retained + bookSize <= MAX_CACHE && cache.size < 32) break;
    retained -= entry.size;
    cache.delete(id);
  }
  cache.set(key, { book, size: bookSize, expires: Date.now() + CACHE_TTL });
  return book;
}

function children(node: Node): Node[] { return Array.from(node.childNodes ?? []); }
function elements(node: Node): Element[] {
  return children(node).filter((child): child is Element => child.nodeType === 1);
}
function text(node: Node): boolean { return node.nodeType === 3 || node.nodeType === 4; }
function child(node: Node, name: string): Element {
  const found = elements(node).find(element => element.localName === name);
  return found ?? invalid(`missing ${name} element`);
}

function xml(bytes: Buffer, xhtml = false): Element {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be'
    : bytes.toString('ascii', 0, 160).match(/^<\?xml\s[^>]*encoding=["']([^"']+)/)?.[1] ?? 'utf-8';
  const source = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if ((source.match(/</g)?.length ?? 0) > 50_000) invalid('XML has too many nodes');
  const root = new DOMParser({ onError: onErrorStopParsing }).parseFromString(
    source, xhtml ? 'application/xhtml+xml' : 'application/xml'
  ).documentElement;
  return root ?? invalid('XML root missing');
}

const PACKAGE_ENTRY = /^META-INF\/|\.opf$/i;
const MAP_UNUSED_DAYS = 30;
const SIZES = 'sizes'; // the entry of a redacted map with the original bytes of each file

/**
 * The book's structure without its content: chapter text becomes same-length filler
 * (astral characters stay astral, so UTF-16 and codepoint counts both survive),
 * comments and PIs are emptied, and only id attributes remain. Every position
 * lookup here depends only on tags, ids, and text lengths, so it resolves the same.
 * Each chapter also keeps its number of words, which Readwise Reader counts by.
 */
export function redactEpub(book: TextEpub): TextEpub {
  const out: TextEpub = new Map();
  for (const [path, data] of book) {
    if (!data || PACKAGE_ENTRY.test(path)) { out.set(path, data); continue; }
    if (!/\.(?:x?html?|xml)$/i.test(path)) continue; // e.g. the NCX: never read
    let root: Element;
    try { root = xml(data, true); } catch { continue; }
    // Reader drops the line breaks between paragraphs, joining the words around them.
    const words = visibleText(root).filter(value => !/^\s*\n\s*$/.test(value)).join('').match(/\S+/g)?.length ?? 0;
    for (let node: Node | null = root; node;) {
      if (text(node)) {
        (node as Node & { data: string }).data = node.nodeValue =
          Array.from(node.nodeValue ?? '', ch => ch.length > 1 ? '\u{10000}' : 'x').join('');
      } else if (node.nodeType === 7 || node.nodeType === 8) {
        (node as Node & { data: string }).data = node.nodeValue = '';
      } else if (node.nodeType === 1) {
        const el = node as Element;
        for (const attr of Array.from(el.attributes)) {
          if (!['id', 'xml:id'].includes(attr.name) && !attr.name.startsWith('xmlns')) el.removeAttributeNode(attr);
        }
      }
      if (node.firstChild) { node = node.firstChild; continue; }
      while (node !== root && !node.nextSibling) node = node.parentNode!;
      node = node === root ? null : node.nextSibling;
    }
    root.setAttribute('words', String(words));
    out.set(path, Buffer.from(new XMLSerializer().serializeToString(root)));
  }
  return out;
}

export interface EpubMapContext { db: DB; userId: number; }

export function loadEpubMap(ctx: EpubMapContext, connectorId: string, externalId: string): TextEpub | null {
  const row = ctx.db.prepare(
    'SELECT map FROM epub_maps WHERE user_id = ? AND connector_id = ? AND external_id = ?'
  ).get(ctx.userId, connectorId, externalId) as { map: Uint8Array } | undefined;
  if (!row) return null;
  ctx.db.prepare('UPDATE epub_maps SET used_at = ? WHERE user_id = ? AND connector_id = ? AND external_id = ?')
    .run(Math.floor(Date.now() / 1000), ctx.userId, connectorId, externalId);
  const entries = JSON.parse(gunzipSync(row.map).toString()) as [string, string | null][];
  return new Map(entries.map(([path, data]) => [path, data === null ? null : Buffer.from(data, 'base64')]));
}

/** Store a redacted map, pruning maps whose book is no longer matched or long unused. */
export function saveEpubMap(ctx: EpubMapContext, connectorId: string, externalId: string, map: TextEpub): void {
  const now = Math.floor(Date.now() / 1000);
  // Locally imported ElevenReader maps cannot be downloaded again.
  ctx.db.prepare(`DELETE FROM epub_maps WHERE (used_at < ? AND connector_id <> 'elevenreader') OR NOT EXISTS (
    SELECT 1 FROM connector_matches m WHERE m.user_id = epub_maps.user_id
      AND m.connector_id = epub_maps.connector_id AND m.external_id = epub_maps.external_id)`)
    .run(now - MAP_UNUSED_DAYS * 86400);
  const json = JSON.stringify([...map].map(([path, data]) => [path, data?.toString('base64') ?? null]));
  ctx.db.prepare(`INSERT INTO epub_maps (user_id, connector_id, external_id, map, used_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (user_id, connector_id, external_id) DO UPDATE SET map = excluded.map, used_at = excluded.used_at`)
    .run(ctx.userId, connectorId, externalId, gzipSync(json), now);
}

/**
 * Run a position lookup against the book's stored redacted map, downloading the
 * EPUB only when there is none or the lookup fails (the book may have changed).
 * Redacted text is filler, so this suits positions only, never quote checks.
 */
export async function withEpubMap<T>(
  ctx: EpubMapContext | undefined, connectorId: string, externalId: string,
  download: () => Promise<TextEpub>, use: (epub: Epub) => Promise<T>
): Promise<T> {
  const stored = ctx && loadEpubMap(ctx, connectorId, externalId);
  const sized = connectorId === 'readwise-reader'; // only Reader needs percentages from the map
  if (stored && (!sized || stored.has(SIZES))) {
    try { return await use(stored); } catch { /* rebuild from a fresh download below */ }
  }
  const book = await download();
  const map = redactEpub(book);
  if (sized) map.set(SIZES, Buffer.from(JSON.stringify(Object.fromEntries([...book].map(([path, data]) => [path, data?.length ?? MAX_XML])))));
  if (ctx) saveEpubMap(ctx, connectorId, externalId, map);
  return use(map);
}

export interface BookFusionPosition {
  chapter_index: number;
  page_position_in_book: number;
  cfi: string;
}

interface Chapter {
  opf: Element;
  spine: Element;
  spineItems: Element[];
  index: number;
  html: Element;
  body: Element;
  /** Unpacked bytes of each spine item, which readers weigh chapters by. */
  sizes: number[];
}

function spineFiles(book: TextEpub) {
  const read = (path: string): Buffer => {
    const data = book.get(path);
    if (data === null) invalid('EPUB XML exceeds 1 MiB');
    return data ?? invalid('EPUB entry missing');
  };
  const container = xml(read('META-INF/container.xml'));
  const rootfiles = elements(child(container, 'rootfiles'));
  const rootfile = rootfiles.find(e => e.getAttribute('media-type') === 'application/oebps-package+xml')
    ?? rootfiles[0] ?? invalid('EPUB package missing');
  const opfPath = rootfile.getAttribute('full-path') ?? invalid('EPUB package path missing');
  const opf = xml(read(opfPath));
  const spine = child(opf, 'spine');
  const spineItems = elements(spine).filter(e => e.localName === 'itemref');
  const manifest = new Map(elements(child(opf, 'manifest')).filter(e => e.localName === 'item')
    .map(e => [e.getAttribute('id'), e.getAttribute('href')]));
  const paths = spineItems.map(e => {
    const href = manifest.get(e.getAttribute('idref'));
    try {
      return href && posix.join(posix.dirname(opfPath), decodeURIComponent(href.split('#')[0]));
    } catch { return null; } // a malformed path only matters for its own chapter
  });
  return { opf, spine, spineItems, paths, read };
}

/** Iterate the source XHTML once, keeping the original DocFragment numbers. */
export async function* epubBodies(bytes: Buffer) {
  const { paths, read } = spineFiles(await textEntries(bytes, MAX_CACHE));
  let remaining = MAX_CACHE;
  for (const [index, path] of paths.entries()) {
    if (!path || !/\.x?html?$/i.test(path)) continue;
    const data = read(path);
    remaining -= data.length;
    if (remaining < 0) invalid('EPUB spine too large');
    yield { index, body: child(xml(data, true), 'body') };
  }
}

async function withChapter<T>(
  epub: Epub,
  select: (opf: Element, spine: Element, items: Element[]) => number,
  resolve: (chapter: Chapter) => T
): Promise<T> {
  const book = epub instanceof Map ? epub : await textEntries(epub);
  const { opf, spine, spineItems, paths, read } = spineFiles(book);
  const index = select(opf, spine, spineItems);
  if (!Number.isSafeInteger(index) || index < 0 || index >= spineItems.length) invalid('chapter out of range');
  const html = xml(read(paths[index] || invalid('spine item missing from manifest')), true);
  const body = child(html, 'body');
  const original = JSON.parse(book.get(SIZES)?.toString() ?? '{}') as Record<string, number>;
  const sizes = paths.map(path => (path && book.has(path) ? original[path] ?? book.get(path)?.length ?? MAX_XML : 0));
  return resolve({ opf, spine, spineItems, index, html, body, sizes });
}

/** Resolve the device's XPath in the actual EPUB, including absolute sibling indices. */
export async function epubPosition(bytes: Epub, xpath: string): Promise<BookFusionPosition> {
  const { before: _before, percentage: _percentage, ...position } = await locateXPath(bytes, xpath);
  return position;
}

/** How far into the book an XPath is, with chapters weighed by size as CrossPoint readers do. */
export async function epubPercentage(bytes: Epub, xpath: string): Promise<number> {
  return (await locateXPath(bytes, xpath)).percentage;
}

/** A point given as an XPath or a CFI, in every form bookmarks need. `offset` counts visible codepoints. */
export async function epubPlace(
  bytes: Epub, point: string
): Promise<{ xpath: string; cfi: string; spine: number; offset: number }> {
  const xpath = point.startsWith('epubcfi(') ? await epubXPath(bytes, point) : point;
  const { cfi } = await locateXPath(bytes, xpath);
  const { spine, start } = await epubOffsets(bytes, `${cfi.slice(0, -1)},,)`); // a range of no length
  return { xpath, cfi, spine, offset: start };
}

/**
 * Where an XPath sits in its chapter: the spine index and the UTF-16 characters of
 * body text before it. Two positions in the same chapter compare by `offset`.
 */
export async function epubTextOffset(bytes: Epub, xpath: string): Promise<{ chapter: number; offset: number }> {
  const at = await locateXPath(bytes, xpath);
  return { chapter: at.chapter_index, offset: at.before };
}

async function locateXPath(
  bytes: Epub, xpath: string
): Promise<BookFusionPosition & { before: number; percentage: number }> {
  // Newer KOReader writes the first sibling as body[1], so accept both spellings.
  const match = /^\/body(?:\[1\])?\/DocFragment(?:\[(\d+)\])?\/body(?:\[1\])?(?:\/(.*))?$/.exec(xpath);
  if (!match || xpath.length > 4096) invalid('expected a KOReader XPath');
  return withChapter(bytes, () => Number(match[1] ?? 1) - 1, ({ opf, spine, spineItems, index, html, body, sizes }) => {
    const steps = [2 * (elements(html).indexOf(body) + 1)];
    let target: Node = body;
    let offset = 0;
    let cfiOffset = 0;
    let textStep: number | undefined;
    for (const [i, part] of (match[2] ? match[2].split('/') : []).entries()) {
      const textMatch = /^text\(\)(?:\[(\d+)\])?(?:\.(\d+))?$/.exec(part);
      if (textMatch) {
        if (i !== match[2]!.split('/').length - 1) invalid('text must end the XPath');
        const nodes = children(target);
        const selected = nodes.filter(text)[Number(textMatch[1] ?? 1) - 1] ?? invalid('text node missing');
        const codepoints = Number(textMatch[2] ?? 0);
        let count = 0;
        for (const character of selected.nodeValue ?? '') {
          if (count === codepoints) break;
          offset += character.length; // CFI uses UTF-16; CrossPoint XPath offsets count codepoints.
          count++;
        }
        if (!Number.isSafeInteger(codepoints) || count !== codepoints) invalid('text offset out of range');
        textStep = 1;
        // Comments/CDATA can split text nodes without creating a new CFI text slot.
        for (const node of nodes) {
          if (node === selected) break;
          if (node.nodeType === 1) { textStep += 2; cfiOffset = 0; }
          else if (text(node)) cfiOffset += node.nodeValue?.length ?? 0;
        }
        cfiOffset += offset;
        target = selected;
      } else {
        const element = /^([\w:.-]+)(?:\[(\d+)\])?$/.exec(part);
        if (!element) invalid('unsupported XPath step');
        const siblings = elements(target);
        const found = siblings.filter(e => e.localName === element[1].split(':').pop())[Number(element[2] ?? 1) - 1];
        if (!found) invalid('XPath element missing');
        steps.push(2 * (siblings.indexOf(found) + 1));
        target = found;
      }
    }
    let total = 0;
    let before = -1;
    // Iterative traversal avoids a call-stack limit on nested XHTML.
    for (let node: Node | null = body; node;) {
      if (node === target) before = total + offset;
      if (text(node)) total += node.nodeValue?.length ?? 0;
      if (node.firstChild) { node = node.firstChild; continue; }
      while (node !== body && !node.nextSibling) node = node.parentNode!;
      node = node === body ? null : node.nextSibling;
    }
    if (before < 0 || before > total) invalid('XPath text position out of range');
    const packageStep = 2 * (elements(opf).indexOf(spine) + 1);
    const itemStep = 2 * (elements(spine).indexOf(spineItems[index]) + 1);
    const suffix = textStep === undefined ? '' : `/${textStep}:${cfiOffset}`;
    const bytesIn = (items: number[]) => items.reduce((sum, size) => sum + size, 0);
    return {
      percentage: (bytesIn(sizes.slice(0, index)) + (total ? before / total : 0) * sizes[index]) / bytesIn(sizes),
      chapter_index: index,
      page_position_in_book: (index + (total ? before / total : 0)) / spineItems.length,
      cfi: `epubcfi(/${packageStep}/${itemStep}!/${steps.join('/')}${suffix})`,
      before,
    };
  });
}

interface CfiStep { number: number; id?: string; offset?: number; }

function cfiPaths(cfi: string): CfiStep[][] {
  if (cfi.length > 4096 || !cfi.startsWith('epubcfi(') || !cfi.endsWith(')')) invalid('expected an EPUB CFI');
  const inner = cfi.slice(8, -1);
  const token = /\/([1-9]\d*)(?:\[((?:\^[\s\S]|[^\]\^])*)\])?(?::(\d+)(?:\[((?:\^[\s\S]|[^\]\^])*)\])?)?/y;
  const paths: CfiStep[][] = [[]];
  // A range CFI is parent,start,end; a reading position is the range start.
  const range: CfiStep[][] = [];
  for (let at = 0; at < inner.length;) {
    if (inner[at] === '!' && paths.length === 1 && paths[0].length && !range.length) {
      paths.push([]); at++; continue;
    }
    if (inner[at] === ',' && paths.length === 2 && range.length < 2) {
      range.push([]); at++; continue;
    }
    token.lastIndex = at;
    const step = token.exec(inner);
    if (!step) invalid('unsupported CFI step');
    const number = Number(step[1]), offset = step[3] === undefined ? undefined : Number(step[3]);
    if (!Number.isSafeInteger(number) || (offset !== undefined && !Number.isSafeInteger(offset))) invalid('CFI step out of range');
    // Parameters such as side bias do not identify an element. Unescape ID assertions.
    const id = step[2]?.match(/^(?:\^[\s\S]|[^;])*/)?.[0].replace(/\^([\s\S])/g, '$1');
    (range.length ? range[range.length - 1] : paths[paths.length - 1]).push({ number, id: id || undefined, offset });
    at = token.lastIndex;
  }
  if (range.length) {
    if (range.length !== 2 || !range[0].length || !range[1].length) invalid('expected a complete CFI range');
    paths[1].push(...range[0]);
  }
  if (paths.length !== 2 || paths[0].length !== 2 || !paths[1].length) invalid('expected a chapter CFI');
  return paths;
}

function cfiElement(parent: Node, step: CfiStep): Element {
  if (step.number % 2 || step.offset !== undefined) invalid('expected a CFI element');
  const element = elements(parent)[step.number / 2 - 1] ?? invalid('CFI element missing');
  // BookFusion uses the manifest idref as the assertion on spine itemrefs.
  const idref = element.localName === 'itemref' ? element.getAttribute('idref') : null;
  if (step.id && element.getAttribute('id') !== step.id && element.getAttribute('xml:id') !== step.id && idref !== step.id) {
    invalid('CFI ID assertion mismatch');
  }
  return element;
}

/** Resolve a point CFI to the same codepoint-based XPath understood by CrossPoint. */
export async function epubXPath(bytes: Epub, cfi: string): Promise<string> {
  const [packagePath, contentPath] = cfiPaths(cfi);
  return withChapter(bytes, (opf, spine, items) => {
    if (cfiElement(opf, packagePath[0]) !== spine) invalid('CFI does not reference the spine');
    return items.indexOf(cfiElement(spine, packagePath[1]));
  }, ({ index, html, body }) => {
    if (cfiElement(html, contentPath[0]) !== body) invalid('CFI does not reference the body');
    const path = [`/body/DocFragment[${index + 1}]/body`];
    let target: Node = body;
    for (const [i, step] of contentPath.slice(1).entries()) {
      if (step.number % 2 === 0) {
        const element = cfiElement(target, step);
        const siblings = elements(target).filter(e => e.localName === element.localName);
        path.push(`${element.localName}[${siblings.indexOf(element) + 1}]`);
        target = element;
      } else {
        if (i !== contentPath.length - 2 || step.id) invalid('text must end the CFI');
        let slot = 1, textIndex = 0, remaining = step.offset ?? 0;
        let found = false;
        for (const node of children(target)) {
          if (node.nodeType === 1) { slot += 2; continue; }
          if (!text(node)) continue;
          textIndex++;
          if (slot !== step.number) continue;
          const value = node.nodeValue ?? '';
          if (remaining > value.length) { remaining -= value.length; continue; }
          if (remaining > 0 && /[\uD800-\uDBFF]/.test(value[remaining - 1]) &&
              /[\uDC00-\uDFFF]/.test(value[remaining] ?? '')) invalid('CFI splits a surrogate pair');
          path.push(`text()[${textIndex}].${Array.from(value.slice(0, remaining)).length}`);
          found = true;
          break;
        }
        // An empty slot (e.g. /1 before a leading child element) is still a valid point:
        // it sits just before the next element, or at the parent if it's the last slot.
        if (!found && !step.offset) {
          const kids = elements(target);
          if (step.number > 2 * kids.length + 1) invalid('CFI text offset out of range');
          const next = kids[(step.number - 1) / 2];
          if (next) path.push(`${next.localName}[${kids.filter(e => e.localName === next.localName).indexOf(next) + 1}]`);
          found = true;
        }
        if (!found) invalid('CFI text offset out of range');
      }
    }
    return path.join('/');
  });
}

// Text the firmware never counts: CrossPoint's VisibleTextUtils::isNonVisibleElement.
const NON_VISIBLE = new Set(['head', 'style', 'script', 'title', 'rp']);

/** The text nodes a reader shows, in order. */
function visibleText(node: Node): string[] {
  if (text(node)) return [node.nodeValue ?? ''];
  if (NON_VISIBLE.has(((node as Element).localName ?? '').toLowerCase())) return [];
  return children(node).flatMap(visibleText);
}

/** The words before each chapter, then in the whole book. Needs a redacted map, which holds the counts. */
async function wordStarts(map: Epub): Promise<number[]> {
  const starts = [0];
  for (let index = 0, chapters = 1; index < chapters; index++) {
    starts.push(starts[index] + await withChapter(map, (_opf, _spine, items) => {
      chapters = items.length;
      return index;
    }, ({ html }) => Number(html.getAttribute('words'))));
  }
  return starts;
}

/** The visible codepoints in a chapter, which offsets from epubPlace count. */
const visibleLength = (map: Epub, index: number) =>
  withChapter(map, () => index, ({ body }) => Array.from(visibleText(body).join('')).length);

/** How far into the book an XPath is for Readwise Reader, where chapters count by their number of words. */
export async function epubWordPercentage(map: Epub, xpath: string): Promise<number> {
  const { spine: index, offset } = await epubPlace(map, xpath);
  const starts = await wordStarts(map);
  const inChapter = offset / (await visibleLength(map, index) || 1);
  const percentage = (starts[index] + inChapter * (starts[index + 1] - starts[index])) / starts.at(-1)!;
  return Number.isFinite(percentage) ? percentage : invalid('EPUB has no text');
}

/** The XPath at a Readwise Reader percentage: the inverse of epubWordPercentage. */
export async function epubXPathAtWords(map: Epub, percentage: number): Promise<string> {
  const starts = await wordStarts(map);
  const at = percentage * starts.at(-1)!;
  // The margin keeps a rounded chapter start out of the chapter before it.
  const index = starts.slice(0, -1).filter(start => start <= at + 0.01).length - 1;
  const start = Math.floor(Math.max(0, at - starts[index]) / (starts[index + 1] - starts[index]) * await visibleLength(map, index));
  return epubXPath(map, (await epubRangeCfi(map, index, start, start + 1)).cfi);
}

/** CFI steps from the chapter's <html> down to a text node, plus the UTF-16 offset within its CFI text slot. */
function textPoint(html: Element, node: Node, offset: number): string {
  const parent = node.parentNode!;
  let slot = 1, slotOffset = offset;
  // Adjacent text nodes (split by comments/CDATA) share one CFI slot.
  for (const sibling of children(parent)) {
    if (sibling === node) break;
    if (sibling.nodeType === 1) { slot += 2; slotOffset = offset; }
    else if (text(sibling)) slotOffset += sibling.nodeValue?.length ?? 0;
  }
  const steps: number[] = [];
  for (let el: Node = parent; el !== html; el = el.parentNode!) steps.unshift(2 * (elements(el.parentNode!).indexOf(el as Element) + 1));
  return `/${steps.join('/')}/${slot}:${slotOffset}`;
}

/**
 * Range CFI for a CrossPoint clipping: `start`/`end` are the firmware's chapter
 * codepoint offsets (every decoded text codepoint inside <body>, skipping
 * NON_VISIBLE elements). Returns the CFI and the text it covers so callers can
 * check it against the clipping before trusting it.
 */
export async function epubRangeCfi(
  bytes: Epub, spineIndex: number, start: number, end: number
): Promise<{ cfi: string; text: string }> {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) invalid('bad clipping offsets');
  return withChapter(bytes, () => spineIndex, ({ opf, spine, spineItems, index, html, body }) => {
    let count = 0;
    let from: [Node, number] | undefined, to: [Node, number] | undefined;
    let covered = '';
    const visit = (node: Node) => {
      for (const c of children(node)) {
        if (to) return;
        if (c.nodeType === 1) {
          if (!NON_VISIBLE.has(((c as Element).localName ?? '').toLowerCase())) visit(c);
        } else if (text(c)) {
          let utf16 = 0;
          for (const ch of c.nodeValue ?? '') {
            if (count === start) from = [c, utf16];
            if (count === end) { to = [c, utf16]; return; }
            if (from) covered += ch;
            count++;
            utf16 += ch.length;
          }
          if (count === end && from) { to = [c, utf16]; return; }
        }
      }
    };
    visit(body);
    if (!from || !to) invalid('clipping offsets out of range');
    const a = textPoint(html, from[0], from[1]).split('/');
    const b = textPoint(html, to[0], to[1]).split('/');
    // Shared parent path, then the two diverging tails (parent,start,end).
    let shared = 0;
    while (shared < Math.min(a.length, b.length) - 1 && a[shared] === b[shared] && !a[shared].includes(':')) shared++;
    const packageStep = 2 * (elements(opf).indexOf(spine) + 1);
    const itemStep = 2 * (elements(spine).indexOf(spineItems[index]) + 1);
    return {
      cfi: `epubcfi(/${packageStep}/${itemStep}!${a.slice(0, shared).join('/')},/${a.slice(shared).join('/')},/${b.slice(shared).join('/')})`,
      text: covered,
    };
  });
}

/** Formatting differences between a reader's saved quote and the publisher's text. */
export function normalizeEpubQuote(value: string): string {
  return value.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\s\u00ad]+/g, '');
}

/** Locate an older clipping without offsets only when its full quote is unique in the EPUB. */
export async function epubQuoteRangeCfi(bytes: Epub, quote: string): Promise<{ cfi: string; text: string }> {
  const book = bytes instanceof Map ? bytes : await textEntries(bytes);
  let found = await findQuoteRange(book, quote, normalizeEpubQuote);
  // Older editions can differ in quotation style, capitalization and punctuation
  // (e.g. can't / ca'n't). A long, complete quote is still a useful anchor, but
  // never apply this looser comparison to a short selection or an ambiguous quote.
  const typography = (value: string) => Array.from(value, ch => /[\s\u00ad\p{P}]/u.test(ch) ? '' : ch.toLowerCase()).join('');
  if (!found && Array.from(typography(quote)).length >= 40) found = await findQuoteRange(book, quote, typography);
  if (!found) invalid('clipping text not found in the linked copy of the book');
  return epubRangeCfi(book, found.spine, found.start, found.end);
}

/**
 * Range CFI for a CrossPoint clipping in a service's copy of the book: its offsets
 * when they land on its text, else its unique quote. A manually matched book is
 * often another edition, where the device's offsets miss or run off the chapter.
 */
export async function epubClippingCfi(
  bytes: Epub, h: { text: string; spine?: number | null; startOffset?: number | null; endOffset?: number | null }
): Promise<{ cfi: string; text: string }> {
  if (h.spine != null && h.startOffset != null && h.endOffset != null) {
    const at = await epubRangeCfi(bytes, h.spine, h.startOffset, h.endOffset).catch(() => null);
    if (at && normalizeEpubQuote(at.text).startsWith(normalizeEpubQuote(h.text).slice(0, 40))) return at;
  }
  return epubQuoteRangeCfi(bytes, h.text);
}

async function findQuoteRange(
  book: TextEpub, quote: string, normalize: (value: string) => string
): Promise<{ spine: number; start: number; end: number } | undefined> {
  const needle = normalize(quote);
  if (!needle) invalid('clipping text is empty');
  let chapterCount = 1;
  let found: { spine: number; start: number; end: number } | undefined;
  for (let index = 0; index < chapterCount; index++) {
    const chapter = await withChapter(book, (_opf, _spine, items) => {
      chapterCount = items.length;
      return index;
    }, ({ body }) => {
      let offset = 0;
      const characters: string[] = [];
      // JS string indexes are UTF-16; saved clipping offsets count Unicode codepoints.
      const offsets: number[] = [];
      const visit = (node: Node) => {
        for (const c of children(node)) {
          if (c.nodeType === 1) {
            if (!NON_VISIBLE.has(((c as Element).localName ?? '').toLowerCase())) visit(c);
          } else if (text(c)) {
            for (const ch of c.nodeValue ?? '') {
              const normalized = normalize(ch);
              if (normalized) {
                characters.push(normalized);
                for (let unit = 0; unit < normalized.length; unit++) offsets.push(offset);
              }
              offset++;
            }
          }
        }
      };
      visit(body);
      return { normalized: characters.join(''), offsets };
    });
    const at = chapter.normalized.indexOf(needle);
    if (at < 0) continue;
    if (found || chapter.normalized.indexOf(needle, at + 1) >= 0) {
      invalid('clipping text appears more than once in the linked copy of the book');
    }
    found = { spine: index, start: chapter.offsets[at], end: chapter.offsets[at + needle.length - 1] + 1 };
  }
  return found;
}

/**
 * Chapter codepoint offsets for a range CFI: the inverse of epubRangeCfi, so a
 * provider's highlight becomes a CrossPoint clipping. Returns the canonical CFI
 * and covered text too, so callers can check it against the provider's quote.
 */
export async function epubRangeOffsets(
  bytes: Epub, cfi: string
): Promise<{ spine: number; start: number; end: number; cfi: string; text: string }> {
  const found = await epubOffsets(bytes, cfi);
  return { ...found, ...await epubRangeCfi(bytes, found.spine, found.start, found.end) };
}

/** Where a CFI starts and ends in its chapter, in visible codepoints. */
async function epubOffsets(bytes: Epub, cfi: string): Promise<{ spine: number; start: number; end: number }> {
  if (cfi.length > 4096 || !cfi.startsWith('epubcfi(') || !cfi.endsWith(')')) invalid('expected an EPUB CFI');
  // Commas inside [assertions] are not range separators.
  const parts = cfi.slice(8, -1).split(/,(?![^[]*\])/);
  if (parts.length !== 3) invalid('expected a range CFI');
  const [startPaths, endPaths] = [parts[1], parts[2]].map(tail => cfiPaths(`epubcfi(${parts[0]}${tail})`));
  return withChapter(bytes, (opf, spine, items) => {
    if (cfiElement(opf, startPaths[0][0]) !== spine) invalid('CFI does not reference the spine');
    return items.indexOf(cfiElement(spine, startPaths[0][1]));
  }, ({ index, html, body }) => {
    const offset = (steps: CfiStep[]): number => {
      if (cfiElement(html, steps[0]) !== body) invalid('CFI does not reference the body');
      let node: Node = body, utf16 = 0;
      for (const [i, step] of steps.slice(1).entries()) {
        if (step.number % 2 === 0) { node = cfiElement(node, step); continue; }
        if (i !== steps.length - 2) invalid('text must end the CFI');
        let slot = 1, remaining = step.offset ?? 0, hit: Node | undefined;
        for (const c of children(node)) {
          if (c.nodeType === 1) { slot += 2; continue; }
          if (!text(c) || slot !== step.number) continue;
          const length = c.nodeValue?.length ?? 0;
          if (remaining <= length) { hit = c; break; }
          remaining -= length;
        }
        if (!hit) invalid('CFI text offset out of range');
        node = hit; utf16 = remaining;
      }
      // Count visible codepoints before the point, as the firmware does.
      let count = 0, result = node === body ? 0 : -1;
      const visit = (parent: Node): boolean => {
        for (const c of children(parent)) {
          if (c === node && c.nodeType === 1) { result = count; return true; }
          if (c.nodeType === 1) {
            if (!NON_VISIBLE.has(((c as Element).localName ?? '').toLowerCase()) && visit(c)) return true;
          } else if (text(c)) {
            const value = c.nodeValue ?? '';
            if (c === node) { result = count + Array.from(value.slice(0, utf16)).length; return true; }
            count += Array.from(value).length;
          }
        }
        return false;
      };
      if (result < 0) visit(body);
      if (result < 0) invalid('CFI is not in visible text');
      return result;
    };
    return { spine: index, start: offset(startPaths[1]), end: offset(endPaths[1]) };
  });
}
