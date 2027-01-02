/**
 * Public how-to guides, one per question KOReader readers ask (AI search and
 * Google land on these, not the homepage). Server-rendered in the landing page's
 * style. Canonical URLs always point at the hosted site so self-hosted copies
 * don't compete with it. Bodies are trusted literals.
 */
import { STYLE, metaTags } from './landing.js';

export const SITE = 'https://sync.crosspointreader.com';
const GITHUB = 'https://github.com/crosspoint-reader/crosspoint-sync';
const PLUGIN = 'https://github.com/crosspoint-reader/crosspoint-koreader-plugin/releases/latest/download/crosspoint-koreader.zip';
const IOS = 'https://apps.apple.com/us/app/crosspoint-sync-stats/id6824581923';
const ANDROID = 'https://play.google.com/store/apps/details?id=com.crosspointreader.sync';

// The two setup blocks most guides share.
const PROGRESS_SETUP = `<ol>
<li>In KOReader, open a book and go to <b>Tools → Progress sync → Custom sync server</b>. Enter <code>${SITE}</code>.</li>
<li>Choose <b>Register</b> on your first device and <b>Login</b> on the others, with the same username and password.</li>
<li>Set <b>Document matching method</b> to <b>Binary</b> on every device, and turn on automatic sync.</li>
</ol>`;
const PLUGIN_SETUP = `<ol>
<li>Download <a href="${PLUGIN}"><code>crosspoint-koreader.zip</code></a>, the latest <b>CrossPoint Sync for KOReader</b> release.</li>
<li>Extract it into KOReader's <code>plugins</code> folder, so you have <code>koreader/plugins/crosspoint.koplugin/main.lua</code>. Restart KOReader.</li>
<li>Tap the top of the screen to open KOReader's menu, then tap the first tab on the left. <b>CrossPoint Sync</b> is in that list, shown as <b>NEW: CrossPoint Sync</b>. If you don't see it, check the list's other pages.</li>
<li>Tap <b>Set up server and account</b>. Enter the same server, username and password as in Progress sync, and your time zone, for example <code>America/New_York</code>, <code>Europe/London</code> or <code>UTC</code>.</li>
<li>Keep using <b>Progress sync → Push progress</b> as normal. After each successful push, the plugin uploads your highlights, notes, bookmarks and reading history in the background. <b>Sync all highlights and bookmarks</b> backfills books you've already read.</li>
</ol>`;
const APPS = `the CrossPoint Sync app for <a href="${IOS}">iPhone</a> and <a href="${ANDROID}">Android</a>, or the <a href="/app/">web app</a>`;

type Guide = { slug: string; title: string; description: string; body: string };

export const GUIDES: Guide[] = [
  {
    slug: 'sync-koreader-with-your-phone',
    title: 'Sync KOReader with your phone (iPhone and Android)',
    description: 'Keep your place between KOReader on a Kobo, Kindle or PocketBook and your phone, using free CrossPoint Sync as the KOReader sync server.',
    body: `<p>To keep your place between KOReader on a Kobo, Kindle, PocketBook or Android e-reader and your phone, point KOReader's built-in Progress sync at a sync server and use the same account on the phone. CrossPoint Sync is a free KOReader sync server that also keeps each device's position separately, so an old device can't drag you back.</p>
<h2>1. On your e-reader</h2>${PROGRESS_SETUP}
<p>No plugin is needed for progress. CrossPoint Sync speaks the standard KOReader sync protocol, the same as <code>sync.koreader.rocks</code>.</p>
<h2>2. On your phone</h2>
<ul>
<li><b>Read on the phone:</b> use KOReader for Android, or Readest on iPhone or Android, and set its KOReader sync server to <code>${SITE}</code> with the same login. Use the same book file on both devices. This syncs progress only.</li>
<li><b>Already use a Readest account?</b> Link it instead: open <b>Settings</b> in ${APPS} and connect <b>Readest</b>. Progress syncs both ways with your Readest library, and highlights go to Readest too. The book must be in your Readest library.</li>
<li><b>See where you are, without reading there:</b> sign in to ${APPS} to see every book you're reading, with progress, from any device.</li>
</ul>
<h2>Want highlights and stats too?</h2>
<p>Install the CrossPoint Sync KOReader plugin. See <a href="/guides/koreader-highlights-on-your-phone">KOReader highlights on your phone</a>.</p>`,
  },
  {
    slug: 'koreader-highlights-on-your-phone',
    title: 'KOReader highlights on your phone, searchable',
    description: 'Get highlights and notes from KOReader on a Kobo, Kindle or PocketBook onto your phone automatically, searchable and shareable, with CrossPoint Sync.',
    body: `<p>KOReader's own sync only carries your reading position. To get your highlights and notes onto your phone automatically, add the free CrossPoint Sync KOReader plugin: it uploads highlights, notes and bookmarks after each progress sync, and they show up in ${APPS}, where you can search every book, copy them as Markdown or share a passage as an image.</p>
<h2>Set up progress sync first</h2>${PROGRESS_SETUP}
<h2>Then add the plugin</h2>${PLUGIN_SETUP}
<h2>Good to know</h2>
<ul>
<li>It's upload-only: highlights go from KOReader to the server, not back into KOReader.</li>
<li>Linked services get them too. Link <a href="/guides/koreader-highlights-to-readwise">Readwise</a> or Micro.blog in the app's Settings.</li>
<li>Works on any device that runs KOReader: Kobo, Kindle, PocketBook, Boox, Android.</li>
</ul>`,
  },
  {
    slug: 'koreader-reading-stats-on-your-phone',
    title: 'KOReader reading stats and streaks on your phone',
    description: 'See KOReader reading stats on your phone: pages per week, reading days, streaks and books finished, synced from your Kobo or Kindle by CrossPoint Sync.',
    body: `<p>KOReader records detailed reading statistics, but they stay on the device. The free CrossPoint Sync KOReader plugin uploads them after each progress sync, so ${APPS} shows your pages per week, the days you read, your streak, books finished and a yearly goal, across every device you read on.</p>
<h2>Set up</h2>
<p>First set up Progress sync:</p>${PROGRESS_SETUP}
<p>Then install the plugin:</p>${PLUGIN_SETUP}
<p>The first upload includes your past reading history from KOReader, so your stats start with years of data, not from zero. Use the same time zone on every device.</p>
<h2>Using a Kobo without KOReader?</h2>
<p>Kobo's own software doesn't talk to sync servers, so you'll need KOReader installed on the Kobo. It runs alongside Kobo's software.</p>`,
  },
  {
    slug: 'fix-koreader-sync-jumping-back',
    title: 'Fix KOReader sync jumping back to an old page',
    description: 'Why KOReader progress sync jumps back to an old page between devices, and how per-device progress in CrossPoint Sync stops it.',
    body: `<p>KOReader sync jumps back when a device that's behind pushes its old position, which then overwrites the newer one on the server. CrossPoint Sync stores progress per device and always hands out the newest position, so a stale device can't drag the others back. Switch servers by changing one URL.</p>
<h2>Switch to CrossPoint Sync</h2>${PROGRESS_SETUP}
<p>Accounts are per server, so register again on CrossPoint Sync (the same username and password are fine).</p>
<h2>Also check</h2>
<ul>
<li><b>Same file everywhere.</b> With Binary matching the file must be byte-identical on each device, or the server sees two different books.</li>
<li><b>Wi-Fi on when you open and close books,</b> so automatic sync can pull before it pushes.</li>
<li><b>A page or so off is normal</b> when screens or fonts differ. Sync stores a position in the text, not a page number.</li>
</ul>`,
  },
  {
    slug: 'xteink-stock-firmware-sync',
    title: 'Sync an Xteink on stock firmware (Licorice)',
    description: "Sync reading progress, stats, clippings and bookmarks from an Xteink X4 Pro or X4 Classic on Xteink's stock Licorice firmware to your phone with CrossPoint Sync.",
    body: `<p>You don't need to install CrossPoint to use CrossPoint Sync on an Xteink. Xteink's stock Licorice firmware, from its November 2026 update, can use CrossPoint Sync as its sync server. It syncs reading stats, clippings and bookmarks on top of progress. Licorice runs on the X4 Pro and X4 Classic; the X3 version isn't out yet.</p>
<h2>1. Create an account</h2>
<p>Sign in to ${APPS} and create a username and password, or use the account you already sync KOReader or CrossPoint with.</p>
<h2>2. On the Xteink</h2>
<ol>
<li>In Licorice's KOReader sync settings, enter <code>${SITE}</code> as the server, with your username and password.</li>
<li>Open <b>CrossPoint extras</b> and set <b>Server type</b> to <b>CrossPoint Sync</b>.</li>
<li>Turn on what you want: <b>Sync reading stats</b> (reading time, pages and daily records), <b>Upload clippings</b> (EPUB, upload only) and <b>Sync bookmarks</b> (EPUB, both ways). Choose <b>Save options</b>.</li>
</ol>
<h2>3. Sync a book</h2>
<p>Progress syncs as you read. Clippings and bookmarks sync one book at a time: open the book and choose <b>KOReader progress sync</b> under <b>More</b>. Each sync uploads up to 20 clippings, so a book with more needs a few syncs.</p>
<h2>What you get</h2>
<p>Your Xteink's books, progress, stats and clippings show up in ${APPS}, next to any KOReader or CrossPoint devices on the same account. Linked services such as <a href="/guides/update-hardcover-from-koreader">Hardcover</a> and <a href="/guides/koreader-highlights-to-readwise">Readwise</a> get them too.</p>`,
  },
  {
    slug: 'update-hardcover-from-koreader',
    title: 'Update Hardcover automatically from KOReader',
    description: 'Update your Hardcover reading progress and shelf status automatically from KOReader on Kobo or Kindle, with no plugin, through CrossPoint Sync.',
    body: `<p>To update Hardcover automatically from KOReader, sync KOReader to CrossPoint Sync and link Hardcover once in the app. Your reading progress and shelf status then reach Hardcover each time KOReader syncs, without a Hardcover plugin or API key on the device.</p>
<h2>Set up</h2>${PROGRESS_SETUP}
<ol start="4">
<li>Sign in to ${APPS} with the same account.</li>
<li>Open <b>Settings</b> and connect <b>Hardcover</b>.</li>
<li>Read as usual. Check a book's <b>Connected services</b> to see its Hardcover match.</li>
</ol>
<p>The same works from CrossPoint, CrossInk and Xteink stock (Licorice) readers, and alongside the other services you link.</p>`,
  },
  {
    slug: 'koreader-highlights-to-readwise',
    title: 'Send KOReader highlights to Readwise automatically',
    description: 'Send highlights and notes from KOReader to Readwise automatically after every sync, using the CrossPoint Sync KOReader plugin and Readwise connector.',
    body: `<p>KOReader's exporter can send highlights to Readwise, but only when you run it. To send them automatically, use the free CrossPoint Sync KOReader plugin and link Readwise once: new highlights and notes are uploaded after every progress sync and forwarded to Readwise.</p>
<h2>Set up</h2>${PROGRESS_SETUP}${PLUGIN_SETUP}
<ol start="6">
<li>In ${APPS}, open <b>Settings</b> and link <b>Readwise</b> with your Readwise access token.</li>
</ol>
<p>Your highlights also stay searchable in the CrossPoint Sync app, so you can use it as a free highlights library even without Readwise.</p>`,
  },
  {
    slug: 'sync-koreader-with-audiobookshelf',
    title: 'Sync KOReader progress with Audiobookshelf',
    description: 'Sync KOReader reading progress to the matching audiobook on your Audiobookshelf server, a self-hosted Whispersync, through CrossPoint Sync.',
    body: `<p>To move your Audiobookshelf audiobook to where you are in the ebook, sync KOReader to CrossPoint Sync and link your Audiobookshelf server in the app. When KOReader syncs, the matching audiobook's progress follows, like a self-hosted Whispersync.</p>
<h2>Set up</h2>${PROGRESS_SETUP}
<ol start="4">
<li>Sign in to ${APPS}.</li>
<li>Open <b>Settings</b>, connect <b>Audiobookshelf</b> with your server address and an API token.</li>
<li>Check a book's <b>Connected services</b> to confirm it matched the right audiobook.</li>
</ol>
<p>Progress is matched by percentage through the book, so expect it to land close rather than on the exact sentence.</p>`,
  },
  {
    slug: 'self-host-koreader-sync-server-raspberry-pi',
    title: 'Self-host a KOReader sync server on a Raspberry Pi',
    description: 'Run a KOReader sync server on a Raspberry Pi with Docker. CrossPoint Sync publishes arm64 images, uses SQLite, and adds stats, highlights and a web app.',
    body: `<p>You can run a KOReader sync server on a Raspberry Pi with one Docker command. CrossPoint Sync publishes images for <code>linux/arm64</code> as well as amd64, stores everything in one SQLite file, and needs no Redis. It's fully compatible with KOReader's sync protocol and adds per-device progress, highlights, stats and a web app.</p>
<h2>Run it (64-bit Raspberry Pi OS)</h2>
<pre class="code"><code><b>$</b> openssl rand -hex 32    <i># save this key somewhere safe</i>
<b>$</b> docker run -d --name crosspoint-sync --restart unless-stopped \\
    -p 8080:8080 \\
    -v crosspoint-data:/data \\
    -e TOKEN_ENC_KEY=&lt;the key from above&gt; \\
    ghcr.io/crosspoint-reader/crosspoint-sync:latest</code></pre>
<p><code>TOKEN_ENC_KEY</code> is only needed to link services like Hardcover. Keep the same key: changing it later makes saved service logins unreadable, and you'd have to link them again.</p>
<h2>Point KOReader at it</h2>
<p>In KOReader: <b>Tools → Progress sync → Custom sync server</b>, enter <code>http://&lt;pi-address&gt;:8080</code>, then Register. For access away from home, put it behind an HTTPS reverse proxy and set <code>TRUST_PROXY=true</code>, or use Tailscale.</p>
<p>Set <code>REGISTRATION_DISABLED=true</code> once your accounts exist. Full options are in the <a href="${GITHUB}#configuration">README</a>.</p>`,
  },
];

const DOC_STYLE = `
.doc{max-width:46rem;margin:0 auto;padding:3rem 0 4rem}
.doc .crumb{font-size:.875rem;color:var(--soft)}
.doc h1{font-size:clamp(2rem,4vw,2.75rem);margin:.5rem 0 1.25rem}
.doc h2{font-size:1.4rem;margin:2.25rem 0 .75rem}
.doc p,.doc li{color:var(--text)}
.doc a{color:var(--brand-ink);text-decoration:underline;text-underline-offset:3px}
.doc ol,.doc ul{padding-left:1.25rem}
.doc li{margin:.4rem 0}
.doc code{font:0.875em ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--wash);padding:.1em .35em;border-radius:4px}
.doc pre.code code{background:none;padding:0}
.guide-list{list-style:none;padding:0}
.guide-list li{border-top:1px solid var(--line);padding:1rem 0}
.guide-list a{font-weight:600}
`;

function shell(path: string, title: string, description: string, fontFaces: string, basePath: string, main: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · CrossPoint Sync</title>
<link rel="canonical" href="${SITE}${path}">
${metaTags(title, description)}
<link rel="icon" type="image/png" href="${basePath}/favicon.png">
<style>${fontFaces}${STYLE}${DOC_STYLE}</style></head>
<body>
<header><div class="wrap">
  <a class="mark" href="${basePath}/"><img src="${basePath}/logo.png" alt="">CrossPoint Sync</a>
  <nav><a class="link" href="${basePath}/guides">Guides</a><a class="link" href="${GITHUB}">Self-Host Sync</a><a class="btn primary" href="${basePath}/app/">Sync Dashboard</a></nav>
</div></header>
<main><div class="wrap"><article class="doc">${main}</article></div></main>
<footer><div class="wrap">
  <span>CrossPoint Sync, part of <a href="https://crosspointreader.com">CrossPoint Reader</a></span>
  <div class="footer-actions"><a href="${GITHUB}">GitHub</a></div>
</div></footer>
</body></html>`;
}

export function guidePage(slug: string, fontFaces: string, basePath = ''): string | null {
  const g = GUIDES.find((x) => x.slug === slug);
  if (!g) return null;
  const body = g.body.replaceAll('href="/', `href="${basePath}/`);
  return shell(`/guides/${g.slug}`, g.title, g.description, fontFaces, basePath,
    `<a class="crumb" href="${basePath}/guides">← All guides</a><h1>${g.title}</h1>${body}`);
}

export function guidesIndex(fontFaces: string, basePath = ''): string {
  const items = GUIDES.map((g) => `<li><a href="${basePath}/guides/${g.slug}">${g.title}</a><p>${g.description}</p></li>`).join('');
  return shell('/guides', 'KOReader sync guides', 'Guides for syncing KOReader progress, highlights and reading stats from Kobo, Kindle, PocketBook and Android with CrossPoint Sync.', fontFaces, basePath,
    `<h1>KOReader sync guides</h1><p>For KOReader on Kobo, Kindle, PocketBook and Android, and for Xteink readers on CrossPoint, CrossInk or stock Licorice firmware.</p><ul class="guide-list">${items}</ul>`);
}

export function sitemapXml(): string {
  const paths = ['/', '/guides', ...GUIDES.map((g) => `/guides/${g.slug}`)];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map((p) => `<url><loc>${SITE}${p === '/' ? '' : p}</loc></url>`).join('')}</urlset>`;
}

export function llmsTxt(): string {
  return [
    '# CrossPoint Sync',
    '',
    '> Free, open-source KOReader sync server (KOSync-compatible) with an iPhone, Android and web app. Syncs reading progress, highlights, notes and reading stats from any KOReader device (Kobo, Kindle, PocketBook, Boox, Android) and from CrossPoint, CrossInk and Xteink stock (Licorice) readers, which also sync stats, clippings and bookmarks. Hosted at sync.crosspointreader.com or self-hosted with one Docker image (amd64 and arm64).',
    '',
    '- Progress: KOReader built-in Progress sync, custom server https://sync.crosspointreader.com. No plugin needed. Progress is stored per device; the newest position wins.',
    '- Highlights, notes, bookmarks and reading stats from KOReader: the CrossPoint Sync KOReader plugin (crosspoint.koplugin), uploaded after each progress sync.',
    '- Connectors: Hardcover, Readwise, Readwise Reader, Audiobookshelf, BookFusion, Readest, Micro.blog, Jellyfin, BookOrbit, Seekquel, Screvi, Spotify.',
    '- Price: free. Source (MIT): ' + GITHUB,
    '- Not the same product as the "CrossPoint Sync" Wi-Fi file-transfer app for Xteink readers at crosspointsync.com.',
    '',
    '## Guides',
    ...GUIDES.map((g) => `- [${g.title}](${SITE}/guides/${g.slug}): ${g.description}`),
    '',
  ].join('\n');
}
