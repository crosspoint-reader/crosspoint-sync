import { Readability } from '@mozilla/readability';
import { DOMParser } from '@xmldom/xmldom';
import { parseHTML } from 'linkedom';
import type { DB } from '../db/db.js';
import type { HttpTransport } from '../connectors/types.js';
import { escapeXml } from '../connectors/kindle-fiona.js';
import { buildZip } from '../kindle-zip.js';
import { renderCover } from '../render/crosspaper-cover.js';

/**
 * Personal newspaper: pages the user saved plus new items from their RSS
 * feeds, bundled into one EPUB per day. Only sanitized article text is kept
 * (no images, no files), and it is dropped once an issue ages out.
 */

export const MAX_FEEDS = 30;
const ISSUE_MAX = 40; // articles per paper; the rest wait for tomorrow
const FIRST_ITEMS = 5; // taken from a feed when it is first added
const NEW_ITEMS = 10; // taken per feed per refresh
const STALE_SECONDS = 30 * 60;
const KEEP_DAYS = 14;
const MIN_TEXT = 200; // shorter than this is not an article
const FULL_TEXT = 1200; // a feed item this long is used as is, without fetching the page

export class NewspaperError extends Error {}

const now = () => Math.floor(Date.now() / 1000);
const textLength = (xhtml: string) => xhtml.replace(/<[^>]+>/g, '').trim().length;

function httpUrl(href: string | null | undefined, base?: string): string | null {
  try {
    const url = new URL(String(href ?? '').trim(), base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}

// ---- HTML to EPUB-safe XHTML -------------------------------------------------
// The reader gets the article and nothing else. Two passes strip the page
// around it (tidy, on the document), then a whitelist serializer writes what
// is left as well-formed reading markup, with no links: a reader cannot follow
// them, and most of a page's links are not the article.

const KEEP = new Set(['p', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'em', 'strong', 'i', 'b', 'br', 'hr', 'sup', 'sub']);
const WRAPPER = new Set(['div', 'section', 'article', 'main', 'aside', 'table', 'tbody', 'tr', 'figcaption', 'dl', 'dt', 'dd']);
const DROP = new Set(['script', 'style', 'noscript', 'iframe', 'svg', 'form', 'button', 'nav', 'footer', 'template', 'head', 'img', 'picture', 'video', 'audio', 'figure', 'object', 'embed', 'select', 'input', 'textarea']);
const HAS_BLOCK = /<(p|h[2-6]|blockquote|ul|ol|pre|hr)[\s>/]/;

interface HtmlNode {
  nodeType: number; localName?: string; textContent: string | null;
  childNodes: Iterable<HtmlNode>; parentNode?: HtmlNode | null; nextSibling?: HtmlNode | null;
  getAttribute?(name: string): string | null; remove?(): void;
  querySelectorAll?(selector: string): Iterable<HtmlNode>;
}

function serialize(node: HtmlNode): string {
  if (node.nodeType === 3) return escapeXml(node.textContent ?? '');
  if (node.nodeType !== 1) return '';
  const tag = (node.localName ?? '').toLowerCase();
  if (DROP.has(tag)) return '';
  const inner = [...node.childNodes].map(serialize).join('');
  const name = tag === 'h1' ? 'h2' : tag;
  if (name === 'br' || name === 'hr') return `<${name}/>`;
  // A wrapper around blocks disappears; one holding bare text becomes a paragraph. No nesting survives.
  if (WRAPPER.has(name)) return !inner.trim() ? '' : HAS_BLOCK.test(inner) ? inner : `<p>${inner.trim()}</p>`;
  if (KEEP.has(name)) return inner.trim() || name === 'li' ? `<${name}>${inner}</${name}>` : '';
  return tag === 'td' || tag === 'th' ? `${inner} ` : inner;
}

const text = (node: HtmlNode) => (node.textContent ?? '').replace(/\s+/g, ' ').trim();
const each = (root: HtmlNode, selector: string) => [...(root.querySelectorAll?.(selector) ?? [])];
/** How much of a block's text sits inside links: near 1 means it is navigation, not prose. */
const linkShare = (node: HtmlNode) => {
  const all = text(node).length;
  return all ? each(node, 'a').reduce((n, a) => n + text(a).length, 0) / all : 0;
};

// Page furniture that reads like a sentence, so no selector catches it.
const FURNITURE = /^(follow (us|me)\b|subscribe\b|sign up\b|sign in\b|log in\b|share (this|on)\b|read more\b|read the (essay|story|article|full)\b|continue reading\b|related\b|advertisement\b|sponsored\b|more on this\b|you may also\b|recommended\b|top stories\b|most read\b|listen to\b|watch:|image (source|caption|credit)\b|photo(graph)?( credit)?:|getty images\b|©|copyright\b|all rights reserved\b|updated\b|published\b|last (updated|modified)\b|\d+ min(ute)?s? read\b|this article (was|is|originally)\b|a version of this\b|get (our|the) (newsletter|app)\b|thanks for reading\b|comments?\b)|\|\s*[\d,]+ words$/i;
const BYLINE = /^[Bb]y\s?[A-Z]/;
// A heading that starts everything after the article.
const TAIL = /^(related( (articles|stories|reading|topics|content|links))?|more on this( story| topic)?|read more|recommended|you (may|might) also like|more from\b.*|most read|top stories|further reading|see also|references|external links|notes|footnotes|citations|bibliography|sources|comments|about the author|topics|tags|more (recent |great |top )?(picks|stories|reads|articles|coverage|news|from|on this|like this)\b.*)$/i;

/** Remove the first "Related" or "References" heading under `root` and everything after it. */
function cutTail(root: HtmlNode): void {
  const end = each(root, 'h1, h2, h3, h4, h5, h6').find((h) => TAIL.test(text(h)));
  for (let node: HtmlNode | null | undefined = end; node && node !== root; node = node.parentNode) {
    while (node.nextSibling) node.nextSibling.remove?.();
  }
  end?.remove?.();
}

// Letters and digits only, so curly quotes, entities and spacing never stop two copies of a sentence matching.
const letters = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Many publishers put the article's full text in the page's metadata, free of
 * anything else on the page. It has no paragraphs or emphasis, so it is used as
 * the judge, not the text: a block stays only if the publisher's copy contains
 * it. Skipped when that copy covers little of what was extracted (a teaser
 * shown before a paywall, or a different article).
 */
function keepPublished(root: HtmlNode, published: string): void {
  const copy = letters(published);
  const blocks = each(root, 'p, li, pre, blockquote, h2, h3, h4, h5, h6, div, figcaption')
    .filter((block) => !each(block, 'p, li, div, ul, ol, blockquote, pre').length && text(block));
  const prose = blocks.filter((block) => !/^h\d$/.test(block.localName ?? ''));
  const inCopy = (block: HtmlNode) => { const own = letters(text(block)); return own.length >= 12 && copy.includes(own.slice(0, 80)); };
  const size = (list: HtmlNode[]) => list.reduce((n, block) => n + text(block).length, 0);
  const kept = prose.filter(inCopy);
  if (size(kept) < size(prose) * 0.6) return;
  for (const block of prose) if (!kept.includes(block)) block.remove?.();
  // A subheading stays only while prose follows it.
  const order = blocks.filter((block) => kept.includes(block) || /^h\d$/.test(block.localName ?? ''));
  order.forEach((block, i) => { if (/^h\d$/.test(block.localName ?? '') && !order.slice(i + 1).some((later) => kept.includes(later))) block.remove?.(); });
}

/**
 * Strip what surrounds the article, in place. `authors` are the byline's names; `lead` is how many
 * opening blocks may be a byline. Returns the byline it removed from the text, if the page had one there.
 */
function tidy(root: HtmlNode, authors: string[] = [], lead = 6, published?: string): string | undefined {
  cutTail(root);
  if (published) keepPublished(root, published);
  // Citation lists: "Retrieved 11 January 2022", "Archived from the original".
  for (const list of each(root, 'ul, ol')) {
    const items = each(list, 'li').filter((li) => text(li));
    if (items.length >= 3 && items.filter((li) => /\bRetrieved \d|Archived from the original|^[↑^]/.test(text(li))).length / items.length >= 0.5) list.remove?.();
  }
  // Footnote markers and edit links: [1], [edit].
  for (const sup of each(root, 'sup, span')) if (/^\[?(\d{1,3}|edit|citation needed|note \d+)\]?$/i.test(text(sup)) && /\[|\]/.test(text(sup))) sup.remove?.();
  // Lists that are menus: most items are a bare link.
  for (const list of each(root, 'ul, ol')) {
    const items = each(list, 'li').filter((li) => text(li));
    if (items.length && items.filter((li) => linkShare(li) > 0.7 && text(li).length < 160).length / items.length >= 0.7) list.remove?.();
  }
  // Single lines that are a link, a byline, a timestamp or a call to action.
  let seen = 0, byline: string | undefined;
  for (const block of each(root, 'p, li, h2, h3, h4, h5, h6, div, section, figcaption')) {
    if (each(block, 'p, li, div, section, ul, ol, blockquote, pre').length) continue; // a container, not a line
    const line = text(block);
    if (!line) continue;
    const opening = seen++ < lead;
    const signed = opening && line.length < 120 && BYLINE.test(line);
    if (signed) byline ??= line.replace(/^by\s?/i, '').trim();
    if (signed || (line.length < 200 && linkShare(block) > 0.6) || (line.length < 140 && FURNITURE.test(line))) block.remove?.();
  }
  if (byline) authors = [...authors, ...names(byline)];
  // The author's biography, tacked on after the last paragraph: "Jane Doe is a reporter covering…".
  const last = each(root, 'p').filter((p) => text(p)).pop();
  if (last && authors.some((name) => name.length > 4 && new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} (is|was|covers|writes|reports|has)\\b`).test(text(last)))) last.remove?.();
  return byline;
}

/** The people in a byline: "Ann Lee, Bo Diaz and Cy Ng" is three names. */
const names = (byline: string) => byline.replace(/^by\s+/i, '').split(/,|&|\band\b/).map((name) => name.trim()).filter(Boolean);

function clean(html: string, authors: string[] = [], published?: string): { content: string; byline?: string } {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  const body = document.body as unknown as HtmlNode;
  const byline = tidy(body, authors, 6, published);
  return { content: serialize(body).replace(/(<br\/>\s*){3,}/g, '<br/><br/>'), byline };
}

export const toXhtml = (html: string): string => clean(html).content;

// ---- Pages -------------------------------------------------------------------

export interface Extracted { title: string; byline: string; content: string }

// Blocks that are never the article, by what the page itself calls them.
const CHROME = 'nav, aside, footer, form, [role="navigation"], [role="complementary"], [role="contentinfo"], [aria-label*="share" i], ' +
  ['share', 'social', 'newsletter', 'subscribe', 'related', 'recirc', 'promo', 'advert', 'sponsor', 'comment', 'breadcrumb', 'paywall', 'cookie', 'outbrain', 'taboola', 'read-more', 'most-read', 'trending',
    'author-bio', 'about-author', 'reflist', 'references', 'navbox', 'infobox', 'hatnote', 'mw-editsection', 'catlinks']
    .flatMap((word) => [`[class*="${word}" i]`, `[id*="${word}" i]`]).join(', ');

/** The article as the publisher describes it in the page's schema.org metadata (JSON-LD), when it does. */
function publishedArticle(document: { querySelectorAll(selector: string): Iterable<{ textContent: string | null }> }): { body?: string; author?: string } {
  const found: { body?: string; author?: string } = {};
  const visit = (node: unknown, depth = 0): void => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    if (Array.isArray(node)) { for (const item of node) visit(item, depth + 1); return; }
    const item = node as Record<string, unknown>;
    if (/Article|BlogPosting|Report/.test([item['@type']].flat().join(' ')) && typeof item.articleBody === 'string' && item.articleBody.length > (found.body?.length ?? 0)) {
      found.body = item.articleBody;
      const people = [item.author].flat().map((a) => (typeof a === 'string' ? a : (a as { name?: unknown } | null)?.name)).filter((name): name is string => typeof name === 'string');
      if (people.length) found.author = people.join(', ');
    }
    for (const key of ['@graph', 'mainEntity', 'mainEntityOfPage', 'hasPart']) visit(item[key], depth + 1);
  };
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try { visit(JSON.parse(script.textContent ?? '')); } catch { /* malformed metadata is common; the page still reads */ }
  }
  // Some publishers put markup or entities in it; only its words matter here.
  if (found.body) found.body = found.body.replace(/<[^>]+>/g, ' ');
  return found;
}

/** The readable article in a web page, or null when there isn't one. */
export function extractArticle(html: string, url: string): Extracted | null {
  const { document } = parseHTML(html);
  const published = publishedArticle(document);
  // Drop the page's own furniture first, so the extractor is choosing among less.
  // A match holding much of the page's text is a layout wrapper named "social-layout" or the like: leave it.
  const whole = (document.body?.textContent ?? '').length;
  for (const el of [...document.querySelectorAll(CHROME)]) {
    if (!['body', 'main', 'article'].includes(el.localName) && (el.textContent ?? '').length < whole * 0.5) el.remove();
  }
  // "See also", "References" and the like end the article where the page marks its main content.
  for (const main of [...document.querySelectorAll('article, main, [role="main"], .mw-parser-output')]) cutTail(main as unknown as HtmlNode);
  let article;
  const title = document.title?.trim();
  try { article = new Readability(document as unknown as Document).parse(); } catch { article = null; }
  const site = article?.siteName?.trim() || new URL(url).hostname.replace(/^www\./, '');
  // Nothing readable in the page itself (it is drawn by scripts, say): the publisher's copy is the article.
  if (!article?.content || textLength(article.content) < MIN_TEXT) {
    const paragraphs = (published.body ?? '').split(/\n+/).map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const content = paragraphs.map((line) => `<p>${escapeXml(line)}</p>`).join('');
    if (textLength(content) < MIN_TEXT) return null;
    return { title: article?.title?.trim() || title || site, byline: [published.author, site].filter(Boolean).join(', '), content };
  }
  const stated = article.byline?.trim().replace(/^by\s+/i, '');
  const { content, byline: inText } = clean(article.content, names(stated || published.author || ''), published.body);
  if (textLength(content) < MIN_TEXT) return null;
  return {
    title: article.title?.trim() || site,
    byline: [stated || published.author || inText, site].filter(Boolean).join(', '),
    content,
  };
}

async function fetchText(http: HttpTransport, url: string): Promise<string> {
  const res = await http(url, { method: 'GET' });
  if (res.status < 200 || res.status >= 300) throw new NewspaperError(`The site answered ${res.status}.`);
  return res.text();
}

// ---- Feeds -------------------------------------------------------------------

export interface FeedItem { url: string; title: string; byline: string; html: string }
export interface Feed { title: string; items: FeedItem[] }

interface XmlNode { nodeType: number; nodeName: string; textContent: string | null; childNodes: ArrayLike<XmlNode>; getAttribute?(name: string): string | null }

const children = (el: XmlNode, name: string) => Array.from(el.childNodes).filter((n) => n.nodeType === 1 && n.nodeName === name);
const childText = (el: XmlNode, ...names: string[]) => {
  for (const name of names) {
    const text = children(el, name)[0]?.textContent?.trim();
    if (text) return text;
  }
  return '';
};

/** RSS 2.0, RSS 1.0 (RDF) or Atom. Null when the document is not a feed. */
export function parseFeed(xml: string, base: string): Feed | null {
  let root: XmlNode | null;
  try { root = new DOMParser({ onError: () => {} }).parseFromString(xml, 'text/xml').documentElement as unknown as XmlNode | null; }
  catch { return null; }
  if (!root) return null;
  if (root.nodeName === 'feed') {
    return {
      title: childText(root, 'title'),
      items: children(root, 'entry').flatMap((entry) => {
        const links = children(entry, 'link');
        const link = links.find((l) => (l.getAttribute?.('rel') ?? 'alternate') === 'alternate') ?? links[0];
        const url = httpUrl(link?.getAttribute?.('href'), base);
        const author = children(entry, 'author')[0];
        return url ? [{ url, title: childText(entry, 'title'), byline: author ? childText(author, 'name') : '', html: childText(entry, 'content', 'summary') }] : [];
      }),
    };
  }
  if (root.nodeName !== 'rss' && root.nodeName !== 'rdf:RDF') return null;
  const channel = children(root, 'channel')[0];
  if (!channel) return null;
  // RSS 1.0 lists items beside the channel, RSS 2.0 inside it.
  return {
    title: childText(channel, 'title'),
    items: [...children(channel, 'item'), ...children(root, 'item')].flatMap((item) => {
      const url = httpUrl(childText(item, 'link') || childText(item, 'guid'), base);
      return url ? [{ url, title: childText(item, 'title'), byline: childText(item, 'dc:creator', 'author'), html: childText(item, 'content:encoded', 'description') }] : [];
    }),
  };
}

/** Load a feed; a site's home page works too when it advertises one. */
async function loadFeed(http: HttpTransport, url: string): Promise<{ url: string; feed: Feed }> {
  const body = await fetchText(http, url);
  const feed = parseFeed(body, url);
  if (feed) return { url, feed };
  const { document } = parseHTML(body);
  const advertised = httpUrl(document.querySelector('link[rel="alternate"][type*="rss"], link[rel="alternate"][type*="atom"]')?.getAttribute('href'), url);
  const found = advertised && advertised !== url ? parseFeed(await fetchText(http, advertised), advertised) : null;
  if (!advertised || !found) throw new NewspaperError("Couldn't find an RSS feed at that address.");
  return { url: advertised, feed: found };
}

// ---- Storage -----------------------------------------------------------------

const insertArticle = (db: DB, userId: number, feedId: number | null, section: string, url: string, a: Extracted) =>
  db.prepare(
    `INSERT INTO news_articles (user_id, feed_id, url, title, byline, section, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, url) DO UPDATE SET feed_id = excluded.feed_id, title = excluded.title, byline = excluded.byline,
       section = excluded.section, content = excluded.content, issue = NULL, created_at = excluded.created_at`
  ).run(userId, feedId, url, a.title.slice(0, 300), a.byline.slice(0, 300), section, a.content, now());

/** Save one web page for the next paper. */
export async function saveArticle(db: DB, userId: number, input: string, http: HttpTransport): Promise<{ title: string }> {
  const url = httpUrl(input);
  if (!url) throw new NewspaperError('Enter a web address starting with http:// or https://.');
  const article = extractArticle(await fetchText(http, url), url);
  if (!article) throw new NewspaperError("Couldn't find an article on that page.");
  insertArticle(db, userId, null, 'Saved', url, article);
  return { title: article.title };
}

/** A feed item's article: its own full text, else the linked page, else its summary. */
async function itemArticle(item: FeedItem, http: HttpTransport): Promise<Extracted | null> {
  const own = toXhtml(item.html);
  const fromFeed = { title: item.title || item.url, byline: item.byline, content: own };
  if (textLength(own) >= FULL_TEXT) return fromFeed;
  try {
    const page = extractArticle(await fetchText(http, item.url), item.url);
    if (page) return { ...page, title: item.title || page.title };
  } catch { /* fall back to the summary */ }
  return textLength(own) >= MIN_TEXT ? fromFeed : null;
}

async function pullFeed(db: DB, userId: number, feed: { id: number; title: string }, items: FeedItem[], take: number, http: HttpTransport): Promise<void> {
  const seen = db.prepare('SELECT 1 FROM news_articles WHERE user_id = ? AND url = ?');
  const fresh = items.filter((item, i) => items.findIndex((o) => o.url === item.url) === i && !seen.get(userId, item.url)).slice(0, take);
  const articles = await Promise.all(fresh.map((item) => itemArticle(item, http)));
  fresh.forEach((item, i) => {
    // An item with nothing readable is still recorded (empty), so it is not fetched again.
    insertArticle(db, userId, feed.id, feed.title, item.url, articles[i] ?? { title: item.title || item.url, byline: '', content: '' });
  });
}

export async function addFeed(db: DB, userId: number, input: string, http: HttpTransport): Promise<{ id: number; url: string; title: string }> {
  const typed = httpUrl(input);
  if (!typed) throw new NewspaperError('Enter a web address starting with http:// or https://.');
  const count = db.prepare('SELECT COUNT(*) AS n FROM news_feeds WHERE user_id = ?').get(userId) as { n: number };
  if (count.n >= MAX_FEEDS) throw new NewspaperError(`You can follow up to ${MAX_FEEDS} feeds.`);
  const { url, feed } = await loadFeed(http, typed);
  const title = (feed.title || new URL(url).hostname).slice(0, 200);
  const existing = db.prepare('SELECT id FROM news_feeds WHERE user_id = ? AND url = ?').get(userId, url) as { id: number } | undefined;
  if (existing) return { id: existing.id, url, title };
  const id = Number(db.prepare('INSERT INTO news_feeds (user_id, url, title, fetched_at) VALUES (?, ?, ?, ?)').run(userId, url, title, now()).lastInsertRowid);
  await pullFeed(db, userId, { id, title }, feed.items, FIRST_ITEMS, http);
  return { id, url, title };
}

const refreshing = new Map<number, Promise<void>>();

/** Pull new items from feeds not checked in the last half hour. Concurrent calls share one run. */
// ponytail: feeds are fetched when the user opens the page or builds a paper; move to a background poller if builds get slow.
export function refreshFeeds(db: DB, userId: number, http: HttpTransport): Promise<void> {
  let run = refreshing.get(userId);
  if (!run) {
    run = (async () => {
      const cutoff = new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
      db.prepare("UPDATE news_articles SET content = '' WHERE user_id = ? AND issue < ? AND content != ''").run(userId, cutoff);
      const feeds = db.prepare('SELECT id, url, title FROM news_feeds WHERE user_id = ? AND fetched_at < ?')
        .all(userId, now() - STALE_SECONDS) as unknown as { id: number; url: string; title: string }[];
      await Promise.all(feeds.map(async (feed) => {
        db.prepare('UPDATE news_feeds SET fetched_at = ? WHERE id = ?').run(now(), feed.id);
        try {
          const parsed = parseFeed(await fetchText(http, feed.url), feed.url);
          if (parsed) await pullFeed(db, userId, feed, parsed.items, NEW_ITEMS, http);
        } catch { /* one broken feed must not hold up the paper */ }
      }));
    })().finally(() => refreshing.delete(userId));
    refreshing.set(userId, run);
  }
  return run;
}

// ---- The paper ---------------------------------------------------------------

export interface IssueArticle { title: string; byline: string; section: string; url: string; content: string; category?: string; provider?: string; language?: string }
export interface AttributedIssueArticle extends IssueArticle { sourceKey: string; sourceKind: 'article' | 'kagi'; feed: string }

/**
 * Close out past days: anything still waiting that was added before today joins
 * the edition of the day it was added. Runs whenever the paper is read, so no
 * scheduler is needed and a day nobody fetched still gets its edition.
 * `offset` is the reader's minutes behind UTC.
 */
export function rollUp(db: DB, userId: number, today: string, offset: number): void {
  db.prepare(
    `UPDATE news_articles SET issue = date(created_at - ? * 60, 'unixepoch')
     WHERE user_id = ? AND issue IS NULL AND content != '' AND date(created_at - ? * 60, 'unixepoch') < ?`
  ).run(offset, userId, offset, today);
}

/** Articles in an issue. For today's date, waiting articles join it first (saved pages before feed items). */
export function issueArticles(db: DB, userId: number, date: string, claim: boolean): AttributedIssueArticle[] {
  if (claim) {
    const have = db.prepare("SELECT COUNT(*) AS n FROM news_articles WHERE user_id = ? AND issue = ? AND content != ''").get(userId, date) as { n: number };
    db.prepare(
      `UPDATE news_articles SET issue = ? WHERE id IN (
         SELECT id FROM news_articles WHERE user_id = ? AND issue IS NULL AND content != ''
         ORDER BY feed_id IS NOT NULL, created_at, id LIMIT ?)`
    ).run(date, userId, Math.max(0, ISSUE_MAX - have.n));
  }
  const rows = db.prepare(
    `SELECT id, title, byline, section, url, content FROM news_articles
     WHERE user_id = ? AND issue = ? AND content != '' ORDER BY feed_id IS NOT NULL, section, created_at, id`
  ).all(userId, date) as unknown as (IssueArticle & { id: number })[];
  return rows.map(({ id, ...article }) => ({ ...article, sourceKey: `article:${id}`, sourceKind: 'article', feed: article.section }));
}

/** "6 min read", at an unhurried 230 words a minute. */
const readingTime = (xhtml: string) => `${Math.max(1, Math.round(xhtml.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length / 230))} min read`;

const page = (title: string, body: string, language = 'en') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(language)}" lang="${escapeXml(language)}"><head><meta charset="UTF-8"/><title>${escapeXml(title)}</title></head><body>${body}</body></html>`;

/** The paper's name, everywhere it is shown. */
export const PAPER_NAME = 'CrossPaper';
/** An edition's title and file name: "CrossPaper Nov 16 2026". */
export const issueTitle = (date: string) =>
  `${PAPER_NAME} ${new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).replace(',', '')}`;

// CrossPoint Reader uses the navigation label in its status bar alongside progress.
const navigationLabelLimit = 32;
const headlineSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function navigationLabel(title: string): string {
  const graphemes = [...headlineSegmenter.segment(title)];
  if (graphemes.length <= navigationLabelLimit) return title;
  const prefix = title.slice(0, graphemes[navigationLabelLimit - 1].index);
  const wordEnd = prefix.search(/\s+\S*$/u);
  return (wordEnd > prefix.length / 2 ? prefix.slice(0, wordEnd) : prefix.trimEnd()) + '…';
}

/** One EPUB (3, with an NCX for older readers): a cover, a contents page, then a chapter per article. */
export function buildEpub(date: string, articles: IssueArticle[]): Buffer {
  const title = issueTitle(date);
  const labels = articles.map(({ title }) => escapeXml(navigationLabel(title)));
  const sectionGroups = new Map<string, { label: string; links: string[]; categories: Map<string, string[]> }>();
  const file = (i: number) => `a${i + 1}.xhtml`;
  articles.forEach((article, i) => {
    const key = article.provider === 'kagi' ? 'provider:kagi' : 'feed:' + article.section;
    const group = sectionGroups.get(key) ?? { label: article.section, links: [], categories: new Map<string, string[]>() };
    sectionGroups.set(key, group);
    const link = `<li><a href="${file(i)}">${labels[i]}</a></li>`;
    if (!article.category) { group.links.push(link); return; }
    const links = group.categories.get(article.category) ?? [];
    links.push(link);
    group.categories.set(article.category, links);
  });
  const contents = [...sectionGroups.values()].map(({ label, links, categories }) =>
    `<li><span>${escapeXml(label)}</span><ol>${links.join('')}${
      [...categories].map(([category, stories]) =>
        `<li><span>${escapeXml(category)}</span><ol>${stories.join('')}</ol></li>`).join('')
    }</ol></li>`
  ).join('');
  const nav = page(title, `<h1>${escapeXml(title)}</h1><nav epub:type="toc"><ol>${contents}</ol></nav>`);
  const ncx = `<?xml version="1.0" encoding="UTF-8"?>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="crosspoint-newspaper-${date}"/></head><docTitle><text>${escapeXml(title)}</text></docTitle><navMap>${
    labels.map((label, i) => `<navPoint id="n${i + 1}" playOrder="${i + 1}"><navLabel><text>${label}</text></navLabel><content src="${file(i)}"/></navPoint>`).join('')
  }</navMap></ncx>`;
  const opf = `<?xml version="1.0" encoding="UTF-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">crosspoint-newspaper-${date}</dc:identifier><dc:title>${escapeXml(title)}</dc:title><dc:creator>CrossPoint</dc:creator><dc:language>en</dc:language><dc:date>${date}</dc:date><meta property="dcterms:modified">${date}T00:00:00Z</meta><meta name="cover" content="cover"/></metadata><manifest><item id="cover" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>${
    articles.map((_, i) => `<item id="a${i + 1}" href="${file(i)}" media-type="application/xhtml+xml"/>`).join('')
  }</manifest><spine toc="ncx"><itemref idref="nav"/>${articles.map((_, i) => `<itemref idref="a${i + 1}"/>`).join('')}</spine></package>`;
  const entry = (name: string, text: string) => ({ name, data: Buffer.from(text, 'utf8') });
  return buildZip([
    entry('mimetype', 'application/epub+zip'), // must be first and uncompressed; buildZip stores everything
    entry('META-INF/container.xml', '<?xml version="1.0"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    entry('OEBPS/content.opf', opf),
    { name: 'OEBPS/cover.jpg', data: renderCover({ name: PAPER_NAME, date }) },
    entry('OEBPS/nav.xhtml', nav),
    entry('OEBPS/toc.ncx', ncx),
    ...articles.map((a, i) => entry(`OEBPS/${file(i)}`, page(a.title,
      `<h1>${escapeXml(a.title)}</h1><p><em>${escapeXml([a.byline, readingTime(a.content)].filter(Boolean).join(' · '))}</em></p><hr/>${a.content}`, a.language))),
  ]);
}
