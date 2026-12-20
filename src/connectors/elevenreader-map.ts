import type { Node, Element } from '@xmldom/xmldom';
import { parseHTML } from 'linkedom';
import { epubBodies, loadEpubMap } from './bookfusion-epub.js';
import type { ConnectorContext } from './types.js';

// Each row is an EPUB text node, then pairs of codepoint and ElevenReader
// character offsets. No words, HTML, paths on disk or book metadata are saved.
type Row = [string, number[]];
export type ReadingMap = { document: string; length: number; rows: Row[] };
const canon = (path: string) => path.replace(/\[1\]/g, '');
const letters = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const windowSize = 36;

// Compare the next 36 letters at a word boundary. Ignore whitespace, inline
// markup, punctuation and ambiguous phrases such as repeated chapter headers.
function indexWords(html: string, length: number) {
  const { document } = parseHTML('<html><body>' + html + '</body></html>');
  const words: [number, number][] = [];
  let stream = '', previous = -1;
  for (const span of document.querySelectorAll('span[c]')) {
    const raw = span.getAttribute('c')!;
    const c = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(c) || c <= previous || c >= length) {
      throw Error('Invalid ElevenReader word offsets.');
    }
    previous = c;
    const token = letters(span.textContent ?? '');
    if (!token) continue;
    words.push([stream.length, c]);
    stream += token;
  }
  const index = new Map<string, number>();
  for (const [at, c] of words) {
    const key = stream.slice(at, at + windowSize);
    if (key.length === windowSize) index.set(key, index.has(key) ? -1 : c);
  }
  return { index, count: words.length };
}

const basePath = (chapter: number) => canon('/body/DocFragment[' + (chapter + 1) + ']/body');

function opening(body: Element) {
  const ps = Array.from(body.childNodes).filter(p => p.nodeType === 1 && p.localName === 'p');
  if (!/^\d{1,4}\.?$/.test(ps[0]?.textContent?.trim() ?? '')) return;
  const i = ps.findIndex((p, i) => i > 0 && letters(p.textContent ?? '').length > 0);
  if (i < 1 || i >= 16) return;
  const key = letters(ps.slice(i, i + 4).map(p => p.textContent).join('')).slice(0, windowSize);
  if (key.length === windowSize) return { p: i + 1, key };
}

export async function buildReadingMap(epub: Buffer, html: string, length: number, document: string): Promise<ReadingMap> {
  const { index, count } = indexWords(html, length);
  const candidates = new Map<number, [string, number, string?] | null>();
  let total = 0;
  for await (const { body, index: chapter } of epubBodies(epub)) {
    const base = basePath(chapter);
    const starts: [string, number, number][] = [];
    let stream = '';
    function visit(parent: Node, path: string, depth: number) {
      if (depth > 64) throw Error('EPUB nesting too deep.');
      const siblings = new Map<string, number>();
      for (let node = parent.firstChild; node; node = node.nextSibling) {
        const name = node.nodeType === 1 ? node.localName : [3, 4].includes(node.nodeType) ? 'text()' : null;
        if (!name || name === 'script' || name === 'style') continue;
        const n = (siblings.get(name) ?? 0) + 1;
        siblings.set(name, n);
        const here = path + '/' + name + (n === 1 ? '' : '[' + n + ']');
        if (name !== 'text()') { visit(node, here, depth + 1); continue; }
        // Soft hyphens count toward the XPointer but do not split a spoken word.
        let offset = 0;
        for (const part of (node.nodeValue ?? '').matchAll(/[\p{L}\p{M}\p{N}\u00ad\u200b]+|[^\p{L}\p{M}\p{N}\u00ad\u200b]+/gu)) {
          const token = letters(part[0]);
          if (token) starts.push([here, offset, stream.length]);
          offset += Array.from(part[0]).length;
          stream += token;
        }
      }
    }
    visit(body, base, 0);
    // ElevenReader may omit the number and images that precede the prose.
    const start = opening(body);
    const first = start && index.get(start.key);
    const p = base + '/p';
    total += starts.length;
    for (const [path, offset, at] of starts) {
      const c = index.get(stream.slice(at, at + windowSize));
      if (c === undefined || c < 0) continue;
      const openingPath = start && path.startsWith(p + '[' + start.p + ']/') && c === first ? p : undefined;
      candidates.set(c, candidates.has(c) ? null : [path, offset, openingPath]);
    }
  }
  // An extract in the local front matter can repeat later prose, even if the
  // service omitted the extract. Discard both occurrences before ordering.
  const rows: Row[] = [];
  let last = -1, matched = 0;
  for (const [c, candidate] of candidates) {
    if (!candidate || c <= last) continue;
    const [path, offset, openingPath] = candidate;
    if (openingPath && !rows.at(-1)?.[0].startsWith(openingPath + '/')) {
      rows.push([openingPath, [0, c]]);
    }
    if (rows.at(-1)?.[0] !== path) rows.push([path, []]);
    rows.at(-1)![1].push(offset, c);
    matched++;
    last = c;
  }
  if (matched < 8 || matched < Math.max(count, total) * 0.6) {
    throw Error('Too little matching text. Check that the EPUB and ElevenReader upload are the same edition.');
  }
  return { document, length, rows };
}

export function readingMap(ctx: ConnectorContext | undefined, id: string, length: number) {
  if (!ctx?.document) return;
  const bytes = loadEpubMap(ctx, 'elevenreader', id)?.get('words-v1');
  if (!bytes) return;
  const map: ReadingMap = JSON.parse(bytes.toString());
  if (map.document === ctx.document && map.length === length) return map;
}

export function wordOffset(map: ReadingMap, progress: string | undefined) {
  if (!progress?.startsWith('/body')) return;
  const path = canon(progress);
  const point = /^(.*\/text\(\)(?:\[\d+\])?)\.(\d+)$/.exec(path);
  const at = point ? Number(point[2]) : 0;
  const row = map.rows.find(([p]) => point ? p === point[1] : p === path || p === path + '/text()');
  if (!row) return;
  const pairs = row[1];
  let i = 0;
  while (i + 2 < pairs.length && pairs[i + 2] <= at) i += 2;
  if (Math.abs(pairs[i] - at) <= (point ? 60 : 4)) return pairs[i + 1];
}

export function wordPath(map: ReadingMap, offset: number) {
  for (let r = map.rows.length - 1; r >= 0; r--) {
    const [path, pairs] = map.rows[r];
    if (pairs[1] > offset) continue;
    for (let i = pairs.length - 2; i >= 0; i -= 2) {
      if (pairs[i + 1] > offset) continue;
      // A sparse map may only name the opening paragraph. Never skip forward.
      if (offset - pairs[i + 1] > 60) return;
      return path.includes('/text()') ? path + '.' + pairs[i] : path;
    }
  }
}
