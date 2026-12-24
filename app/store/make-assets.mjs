// Builds the Google Play and App Store images from the real app UI: seeds a throwaway sync
// server, serves the app with Vite, captures each screen in Chrome, then frames the
// captures with frame.html. Usage: node make-assets.mjs [out-dir]. With IPHONE_SHOTS
// it makes the App Store iPhone sets and the website's images from real iPhone screenshots instead. See README.md.
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP = path.join(HERE, '..')
const ROOT = path.join(APP, '..')
const OUT = path.resolve(process.argv[2] ?? path.join(HERE, 'out'))
const TMP = mkdtempSync(path.join(tmpdir(), 'cps-store-'))
const SYNC_PORT = 8799, READER_PORT = 8798, VITE_PORT = 1430
// The app talks to these; Chrome reroutes them to the local stand-ins.
const SERVER = 'https://sync.crosspointreader.com', READER = 'http://crosspoint.local'

const md5 = (s) => createHash('md5').update(s).digest('hex')
const USER = 'maya', KEY = md5('demo'), DEVICE = 'X3A1B2C3'
const now = Math.floor(Date.now() / 1000), DAY = 86400
const iso = (daysAgo) => new Date((now - daysAgo * DAY) * 1000).toISOString().slice(0, 10)

// Public-domain books, with Project Gutenberg ids for their scanned covers.
// [title, author, Gutenberg id, percent read, status, print pages, [started, finished] days ago]
const BOOKS = [
  ['Middlemarch', 'George Eliot', 145, 0.62, 'reading', 793, [9, 0]],
  ['The Count of Monte Cristo', 'Alexandre Dumas', 1184, 0.34, 'reading', 1276, [30, 1]],
  ['Frankenstein', 'Mary Shelley', 84, 0.88, 'reading', 280, [3, 0]],
  ['Pride and Prejudice', 'Jane Austen', 1342, 1, 'finished', 432, [52, 41]],
  ['Jane Eyre', 'Charlotte Brontë', 1260, 1, 'finished', 532, [39, 27]],
  ['The Picture of Dorian Gray', 'Oscar Wilde', 174, 1, 'finished', 254, [26, 22]],
  ['Moby-Dick', 'Herman Melville', 2701, 0.21, 'paused', 720, [60, 45]],
  ['Little Women', 'Louisa May Alcott', 514, 1, 'finished', 449, [80, 64]],
  ['Dracula', 'Bram Stoker', 345, 1, 'finished', 418, [20, 12]],
  ['Wuthering Heights', 'Emily Brontë', 768, 1, 'finished', 416, [11, 4]],
]
const CLIPPINGS = [
  ['Middlemarch', 'What do we live for, if it is not to make life less difficult to each other?', 'Chapter 72', 3 * DAY],
  ['Middlemarch', 'It is a narrow mind which cannot look at a subject from various points of view.', 'Chapter 7', 6 * DAY],
  ['Frankenstein', 'Beware; for I am fearless, and therefore powerful.', 'Chapter 20', 2 * 3600],
  ['Frankenstein', 'Nothing is so painful to the human mind as a great and sudden change.', 'Chapter 10', DAY],
  ['Jane Eyre', 'I am no bird; and no net ensnares me: I am a free human being with an independent will.', 'Chapter 23', 30 * DAY],
]

// Capture setups: tag: [viewport, device scale, mobile, safe-area insets [top, bottom] in CSS px].
const DEVICES = {
  phone: [{ width: 360, height: 800 }, 3, true],
  t7: [{ width: 600, height: 960 }, 2, false],
  t10: [{ width: 1280, height: 800 }, 2, false],
  iphone: [{ width: 440, height: 956 }, 3, true, [62, 34]], // only for the App Store header and search cards
  ipad: [{ width: 1032, height: 1376 }, 2, false, [24, 20]], // iPad 13"
}
const ROUTES = { library: '', book: `book/${md5('Middlemarch')}`, stats: 'stats', clippings: 'clippings', settings: 'settings/services', send: 'reader', days: 'stats' }

// The cards that get enlarged: [screen, a text on it]. capture() finds the card around that text (or the first
// one under that heading) and notes its box in capture pixels; with `true` it takes the whole section instead.
const CARDS = {
  chart: ['stats', 'Pages Per Week'],
  quote: ['clippings', 'Clipping of the Day'],
  send: ['send', 'Send books and files'],
  conn: ['settings', 'Hardcover'],
  progress: ['book', '62%'],
  days: ['days', 'Reading Days'],
  book: ['library', 'Currently Reading', true],
}
const boxes = {}
// The Duo's shots come from its simulator, so its cards are measured by hand, in pixels of the framed images.
const DUO_CARDS = { progress: [142, 1226, 1005, 206], chart: [126, 1304, 1030, 647], send: [126, 545, 1030, 442], conn: [126, 653, 1030, 446] }
const card = (tag, name) => {
  const box = tag === 'duo' ? DUO_CARDS[name] : boxes[`${tag}-${name}`]
  if (!box) throw new Error(`no ${name} card found on ${tag}`)
  return box
}
const CAPTIONS = {
  library: ['Your reading, everywhere', 'Every book you’re reading, in one place'],
  book: ['Pick up where you left off', 'Progress synced from your CrossPoint reader'],
  stats: ['How you read', 'Streaks, pages, and finished books'],
  clippings: ['Passages worth keeping', 'Your highlights, ready to share'],
  send: ['Send to reader', 'Books to your CrossPoint over Wi‑Fi'],
  settings: ['Connected services', 'Sync to the services you already use'],
}
// iPhone Duo screenshots come from its simulator, folded, in a device frame trimmed to its edges (1531x2138,
// transparent around the frame). DUO_SHOTS=<dir> holds duo-<screen>.png for each screen in
// its set (settings scrolled to a service). Without it the set is skipped.
const DUO_SHOTS = process.env.DUO_SHOTS && path.resolve(process.env.DUO_SHOTS)
// The App Store iPhone sets and the website show the real app too. IPHONE_SHOTS=<dir> makes only those, from library.png,
// book.png, clippings.png, stats.png, send.png, settings.png (iPhone 18 Pro Max) and read.png (iPhone Duo, unfolded),
// each in its device frame and trimmed like the Duo's. The enlarged cards are measured by hand in those pixels.
const IPHONE_SHOTS = process.env.IPHONE_SHOTS && path.resolve(process.env.IPHONE_SHOTS)
const IPHONE_CARDS = { book: ['library', [60, 480, 1308, 1110]], quote: ['clippings', [103, 586, 1223, 752]], chart: ['stats', [103, 1465, 1223, 685]], synced: ['send', [103, 466, 1223, 216]], send: ['send', [103, 718, 1223, 480]], conn: ['settings', [103, 676, 1223, 1041]] }
const IPHONE_SIZES = { 'iphone-6.9in': [1320, 2868], 'iphone-6.3in': [1206, 2622] }
const IPHONE_FRAMES = [['library', 'top'], ['book', 'bottom'], ['stats', 'tiltcall', 'chart'], ['clippings', 'paper', 'quote'], ['send', 'split', 'send'], ['settings', 'paper', 'conn']]
// [output prefix, device, canvas size, frame device, [[screen, layout, crop]], scale]
// iOS canvases are drawn near the 1080-wide layouts and scaled up to Apple's exact pixel sizes.
const SETS = [
  ['phone', 'phone', [1080, 1920], 'phone', [
    ['library', 'top'], ['book', 'bottom'], ['stats', 'tiltcall', 'chart'],
    ['clippings', 'paper', 'quote'], ['send', 'split', 'send'], ['settings', 'paper', 'conn'],
  ]],
  ['tablet-7in', 't7', [1080, 1920], 'tablet', [
    ['library', 'p-top'], ['book', 'p-paper', 'progress'], ['stats', 'p-tiltcall', 'chart'],
    ['clippings', 'p-bottom'], ['send', 'p-split', 'send'],
  ]],
  ['tablet-10in', 't10', [2560, 1440], 'wide', [
    ['library', 'l-left'], ['book', 'l-right'], ['stats', 'l-top', 'chart'],
    ['clippings', 'l-paper', 'quote'], ['send', 'l-paper', 'send'],
  ]],
  ['ipad-13in', 'ipad', [1032, 1376], 'ipad', [
    ['library', 'p-top'], ['book', 'p-paper', 'progress'], ['stats', 'p-tiltcall', 'chart'],
    ['clippings', 'p-bottom'], ['send', 'p-split', 'send'], ['settings', 'p-paper', 'conn'],
  ], 2],
  // From DUO_SHOTS, not Chrome; resized to exactly 1398x2034 below.
  ['iphone-duo', 'duo', [1032, 1502], 'duo', [
    ['library', 'p-top'], ['book', 'p-paper', 'progress'], ['stats', 'p-tiltcall', 'chart'],
    ['clippings', 'p-bottom'], ['send', 'p-split', 'send'], ['settings', 'p-paper', 'conn'],
  ], 2],
].filter(([prefix]) => prefix !== 'iphone-duo' || DUO_SHOTS)

const stops = []
try {
  mkdirSync(OUT, { recursive: true })
  if (IPHONE_SHOTS) await iphoneArt()
  else await storeArt()
} finally {
  for (const stop of stops.reverse()) await stop()
  // KEEP_RAW=1 keeps the raw captures.
  if (process.env.KEEP_RAW) console.log(`Raw captures in ${TMP}/raw`)
  else rmSync(TMP, { recursive: true, force: true })
}

// The App Store iPhone sets, then the website's images, written straight into assets: the link preview (og.jpg),
// and in assets/landing, as WebP, the feature tiles and a CrossPaper front page as the reader draws it.
async function iphoneArt() {
  const browser = await chromium.launch({ channel: 'chrome' })
  stops.push(() => browser.close())
  const shot = (name) => pathToFileURL(path.join(IPHONE_SHOTS, `${name}.png`)).href
  const cards = Object.fromEntries(Object.entries(IPHONE_CARDS).map(([k, [screen, box]]) => [k, [shot(screen), box]]))
  for (const [prefix, [w, h]] of Object.entries(IPHONE_SIZES)) {
    for (const [n, [screen, layout, crop]] of IPHONE_FRAMES.entries()) {
      const [kick, head] = CAPTIONS[screen]
      const name = `${prefix}-${n + 1}-${screen}.png`
      await frame(browser, 1100, Math.round(1100 * h / w), { layout, dev: 'framed', kick, head, shot: shot(screen), crop: crop && cards[crop][1] }, name, 2)
      exactSize(name, w, h)
    }
  }
  const LANDING = path.join(ROOT, 'assets/landing')
  const webp = (src, name, ...resize) => execFileSync('magick', [src, ...resize, '-quality', '82', path.join(LANDING, `${name}.webp`)])
  for (const [name, w, layout, screen] of [
    ['book', 1600, 'land-book', 'book'], ['clippings', 1000, 'land-quote', 'clippings'], ['stats', 1000, 'land-stats', 'stats'],
    ['read', 1000, 'land-read', 'read'], ['sync', 1000, 'land-sync', 'send'],
  ]) {
    await frame(browser, w, 800, { layout, dev: 'framed', shot: shot(screen), cards }, `landing-${name}.png`, 1.5)
    webp(path.join(OUT, `landing-${name}.png`), name)
  }
  await frame(browser, 1200, 630, { layout: 'og', dev: 'framed', shot: shot('library'), icon: pathToFileURL(path.join(ROOT, 'assets/logo.png')).href, kick: 'read on every device', head: 'Your reading, in sync everywhere', text: 'Your e-reader’s progress, highlights and stats on your phone, the web and the services you use.' }, 'og.jpg')
  copyFileSync(path.join(OUT, 'og.jpg'), path.join(ROOT, 'assets/og.jpg'))
  const paper = path.join(TMP, 'crosspaper.jpg')
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    "import { writeFileSync } from 'node:fs'; import { renderCover } from './src/render/crosspaper-cover.ts'; writeFileSync(process.argv[1], renderCover({ name: 'CrossPaper', date: process.argv[2] }))",
    paper, iso(0)], { cwd: ROOT })
  webp(paper, 'crosspaper', '-resize', '720x')
}

async function storeArt() {
  mkdirSync(path.join(TMP, 'raw'))
  await startSyncServer()
  startReader(await fetchCovers())
  await seed()
  await startVite()

  const browser = await chromium.launch({ channel: 'chrome' })
  stops.push(() => browser.close())
  for (const [tag, [viewport, scale, mobile, insets]] of Object.entries(DEVICES)) {
    // Settings only where a store set uses it; the reading-days grid only for the App Store search card.
    const screens = Object.keys(ROUTES).filter((s) => (s !== 'settings' || ['phone', 'iphone', 'ipad'].includes(tag)) && (s !== 'days' || tag === 'iphone'))
    await capture(browser, tag, viewport, scale, mobile, screens, insets)
  }
  if (DUO_SHOTS) for (const f of readdirSync(DUO_SHOTS).filter((f) => /^duo-\w+\.png$/.test(f))) copyFileSync(path.join(DUO_SHOTS, f), path.join(TMP, 'raw', f))
  for (const [prefix, tag, [w, h], dev, frames, scale] of SETS) {
    for (const [n, [screen, layout, crop]] of frames.entries()) {
      const [kick, head] = CAPTIONS[screen]
      const name = `${prefix}-${n + 1}-${screen}.png`
      await frame(browser, w, h, { layout, dev, kick, head, shot: raw(`${tag}-${screen}`), crop: crop && card(tag, crop) }, name, scale)
      if (tag === 'duo') exactSize(name, 1398, 2034)
    }
  }
  const icon = `data:image/svg+xml;base64,${readFileSync(path.join(APP, 'src-tauri/icons/icon-ios.svg')).toString('base64')}`
  await frame(browser, 1024, 500, { layout: 'feature', dev: 'phone', kick: 'Your reading, everywhere', head: 'CrossPoint Sync', shot: raw('phone-library'), icon }, 'feature-graphic.jpg')
  // App Store Creative Assets (iOS 27+): product page header and search result card, PNG without alpha.
  const cards = Object.fromEntries(['book', 'quote', 'chart', 'days', 'conn'].map((k) => [k, [raw(`iphone-${CARDS[k][0]}`), card('iphone', k)]]))
  await frame(browser, 1920, 823, { layout: 'header', kick: 'one place for your reading', head: 'Sync your CrossPoint Reader with all your favorite services', cards }, 'appstore-header.png', 2)
  await frame(browser, 1920, 1280, { layout: 'search', kick: 'for your CrossPoint Reader', head: 'Your reading, synced', cards }, 'appstore-search.png', 2)
  // Second option: the services it syncs to (Spotify is beta and Kindle hidden, so both stay out).
  const logos = [['hardcover', 'Hardcover'], ['readwise', 'Readwise'], ['bookfusion', 'BookFusion'], ['kosync', 'KOReader'],
    ['microblog', 'Micro.blog'], ['audiobookshelf', 'Audiobookshelf'], ['jellyfin', 'Jellyfin'], ['bookorbit', 'BookOrbit'], ['seekquel', 'Seekquel']]
    .map(([id, name]) => ({ name, src: pathToFileURL(path.join(APP, '..', 'assets/icons', `${id}.png`)).href }))
  await frame(browser, 1920, 823, { layout: 'header-logos', kick: 'one place for your reading', head: 'Sync your CrossPoint Reader with all your favorite services', logos }, 'appstore-header-logos.png', 2)
  await frame(browser, 1920, 1280, { layout: 'search-logos', kick: 'one place for your reading', head: 'Sync your CrossPoint Reader with all your favorite services', logos }, 'appstore-search-logos.png', 2)
  for (const name of ['appstore-header.png', 'appstore-search.png', 'appstore-header-logos.png', 'appstore-search-logos.png']) {
    execFileSync('magick', [path.join(OUT, name), '-alpha', 'off', `PNG24:${path.join(OUT, name)}`])
  }
  await renderIcon(browser, icon)
  console.log(`Store assets written to ${OUT}`)
}

// A fractional scale can land a pixel off Apple's size; no alpha either.
function exactSize(name, w, h) {
  execFileSync('magick', [path.join(OUT, name), '-resize', `${w}x${h}!`, '-alpha', 'off', `PNG24:${path.join(OUT, name)}`])
}

function raw(name) {
  return pathToFileURL(path.join(TMP, 'raw', `${name}.png`)).href
}

async function startSyncServer() {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: ROOT,
    stdio: 'ignore',
    env: { ...process.env, PORT: String(SYNC_PORT), DATABASE_PATH: path.join(TMP, 'sync.sqlite'), TOKEN_ENC_KEY: randomBytes(32).toString('hex'), AUTH_RATE_LIMIT_PER_MINUTE: '0' },
  })
  stops.push(() => child.kill())
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://localhost:${SYNC_PORT}/healthz`).then((r) => r.ok, () => false)) return
    await sleep(200)
  }
  throw new Error('sync server did not start')
}

// Gutenberg's scanned covers are 200px wide; upscale them so they stay sharp at 3x.
async function fetchCovers() {
  mkdirSync(path.join(TMP, 'covers'))
  const covers = {}
  for (const [, , id] of BOOKS) {
    const res = await fetch(`https://gutenberg.pglaf.org/cache/epub/${id}/pg${id}.cover.medium.jpg`)
    if (!res.ok) throw new Error(`cover ${id}: HTTP ${res.status}`)
    const src = path.join(TMP, 'covers', `${id}-src.jpg`), dst = path.join(TMP, 'covers', `${id}.jpg`)
    writeFileSync(src, Buffer.from(await res.arrayBuffer()))
    execFileSync('magick', [src, '-filter', 'Lanczos', '-resize', '600x', dst])
    covers[id] = readFileSync(dst)
  }
  return covers
}

// Stands in for a CrossPoint X3's File Transfer server (and hosts the covers).
function startReader(covers) {
  const files = {
    '/': [['Books', true], ['Classics', true], ['Middlemarch - George Eliot.epub', false, 1843200], ['Frankenstein - Mary Shelley.epub', false, 512000], ['The Count of Monte Cristo - Alexandre Dumas.epub', false, 2621440]],
    '/Books': [['Jane Eyre - Charlotte Bronte.epub', false, 1048576]],
    '/Classics': [['Dracula - Bram Stoker.epub', false, 870400]],
  }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    res.setHeader('access-control-allow-origin', '*')
    const cover = url.pathname.match(/^\/covers\/(\d+)\.jpg$/)
    if (cover) return res.setHeader('content-type', 'image/jpeg'), res.end(covers[cover[1]])
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/api/status') return res.end(JSON.stringify({ device: 'X3', version: '1.6.5', ip: '192.168.1.42', mode: 'STA', rssi: -52 }))
    if (url.pathname === '/api/files') {
      const list = files[url.searchParams.get('path')] ?? []
      return res.end(JSON.stringify(list.map(([name, isDirectory, size = 0]) => ({ name, isDirectory, size, isEpub: name.endsWith('.epub') }))))
    }
    res.end('{}')
  }).listen(READER_PORT)
  stops.push(() => server.close())
}

async function seed() {
  const headers = { 'content-type': 'application/json', 'x-auth-user': USER, 'x-auth-key': KEY }
  const api = async (method, route, body, h = headers) => {
    const res = await fetch(`http://localhost:${SYNC_PORT}${route}`, { method, headers: h, body: JSON.stringify(body) })
    if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${await res.text()}`)
  }
  await api('POST', '/users/create', { username: USER, password: KEY }, { 'content-type': 'application/json' })
  for (const [title, authors, id, percentage, status, pages, [start, finish]] of BOOKS) {
    const document = md5(title)
    await api('PUT', '/syncs/progress', { document, progress: '/body/DocFragment[8]/body/p[4]/text()[1].9', percentage, device: 'CrossPoint X3', device_id: DEVICE, metadata: { title, authors, filename: `${title} - ${authors}.epub` } })
    if (status !== 'reading') await api('PUT', `/api/v1/documents/${document}/status`, { status })
    await api('PUT', `/api/v1/documents/${document}/dates`, status === 'finished' ? { start_date: iso(start), finished_date: iso(finish) } : { start_date: iso(start) })
    await api('PUT', `/api/v1/documents/${document}/info`, { cover_url: `http://localhost:${READER_PORT}/covers/${id}.jpg`, page_count: pages })
  }
  for (const [title, text, chapter, ago] of CLIPPINGS) {
    await api('PUT', `/api/v1/clippings/${md5(title)}`, { items: [{ id: md5(ago + text).slice(0, 16), spine: 3, start_page: 4, end_page: 4, pages: 30, start_word: 1, end_word: 20, words: 20, chapter, text, created_at: now - ago }] })
  }
  // Device stats snapshot: a 730-day reading-history bitmap, read most days lately.
  const bits = Buffer.alloc(92)
  for (let n = 0; n < 200; n++) if (n < 23 || Math.sin(n * 1.7) > -0.4) bits[n >> 3] |= 1 << (n & 7)
  await api('PUT', '/api/v1/stats/global', {
    device_id: DEVICE, device: 'CrossPoint X3', v: 5, sessions: 214, seconds: 361800, pages: 11840, completed: 6,
    tod: [36000, 52000, 168000, 105800], dow: [42000, 38000, 51000, 47000, 44000, 71000, 68800],
    anchor_day: Math.floor((now - Date.UTC(2000, 0, 1) / 1000) / DAY), history_b64: bits.toString('base64'), streak: 23,
  })

  // Linked services and a reading history can't come from the API (linking checks the
  // real service, and the log records server time), so write them directly.
  const db = new DatabaseSync(path.join(TMP, 'sync.sqlite'))
  db.exec('PRAGMA busy_timeout = 5000')
  const insertLink = db.prepare('INSERT INTO connector_accounts (user_id, connector_id, cred_enc, account_label, status, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)')
  insertLink.run('hardcover', 'x', 'maya', 'ok', now, now)
  insertLink.run('readwise-reader', 'x', 'maya@example.com', 'ok', now, now)
  const insertMatch = db.prepare("INSERT INTO connector_matches (user_id, connector_id, document, external_id, confidence, source, query_used, updated_at) VALUES (1, ?, ?, ?, 0.97, 'auto', ?, ?)")
  for (const title of ['Middlemarch', 'Frankenstein', 'The Count of Monte Cristo', 'Pride and Prejudice']) insertMatch.run('hardcover', md5(title), md5(title).slice(0, 6), title, now)
  insertMatch.run('readwise-reader', md5('Middlemarch'), 'rw1', 'Middlemarch', now)
  // Daily progress from each book's start to finish, skipping about one day in five.
  let r = 7
  const random = () => (r = (r * 16807) % 2147483647) / 2147483647
  const insertLog = db.prepare('INSERT INTO progress_log (user_id, document, device_id, percentage, at) VALUES (1, ?, ?, ?, ?)')
  db.exec('DELETE FROM progress_log')
  for (const [title, , , percentage, , , [start, finish]] of BOOKS) {
    const days = start - finish + 1
    for (let i = 0; i < days; i++) {
      if (i > 0 && i < days - 1 && random() < 0.2) continue
      const at = Math.min(now - (start - i) * DAY + Math.round((random() - 0.5) * 6 * 3600), now - 60)
      insertLog.run(md5(title), DEVICE, Number((percentage * (i + 1) / days).toFixed(4)), at)
    }
  }
  // Minutes read on each day of the history bitmap, so the Reading days grid shades them
  // against the median day: mostly typical days, some short, some long, longer at weekends.
  // (The upload takes 20 days at a time, so these go in directly too.)
  const insertDay = db.prepare('INSERT INTO stats_device_day (user_id, device_id, date, seconds, updated_at) VALUES (1, ?, ?, ?, ?)')
  for (let n = 0; n < 200; n++) {
    if (!(bits[n >> 3] & (1 << (n & 7)))) continue
    const x = random()
    const minutes = x < 0.2 ? 6 + x * 40 : x < 0.55 ? 20 + (x - 0.2) * 43 : x < 0.85 ? 40 + (x - 0.55) * 100 : 80 + (x - 0.85) * 466
    const weekend = [0, 6].includes(new Date((now - n * DAY) * 1000).getUTCDay())
    insertDay.run(DEVICE, iso(n), Math.round(minutes * 60 * (weekend ? 1.4 : 1)), now)
  }
  db.close()
}

async function startVite() {
  const { createServer } = await import(pathToFileURL(path.join(APP, 'node_modules/vite/dist/node/index.js')).href)
  const vite = await createServer({
    configFile: path.join(APP, 'vite.config.js'),
    root: APP,
    cacheDir: path.join(HERE, 'node_modules/.vite'),
    logLevel: 'warn',
    server: { port: VITE_PORT, strictPort: true },
    resolve: { alias: { '@tauri-apps/plugin-http': path.join(HERE, 'http-shim.js') } },
  })
  await vite.listen()
  stops.push(() => vite.close())
}

async function capture(browser, tag, viewport, scale, mobile, screens, [top, bottom] = [0, 0]) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: scale, isMobile: mobile, hasTouch: true, colorScheme: 'light' })
  await ctx.addInitScript(({ session, device, top, bottom }) => {
    // The app pads for env(safe-area-inset-*), which a desktop browser reports as 0.
    if (top || bottom) document.addEventListener('DOMContentLoaded', () => document.head.insertAdjacentHTML('beforeend',
      `<style>:root{--native-inset-top:${top}px}body{padding-top:${top}px!important;padding-bottom:${bottom}px!important}nav.fixed.bottom-0{padding-bottom:${bottom}px!important}</style>`))
    localStorage.setItem('crosspoint-sync-session', JSON.stringify(session))
    localStorage.setItem('crosspoint-device', JSON.stringify(device))
    // Pretend to be the native app (shows Browse and Send). Native commands answer empty.
    let n = 0
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
      transformCallback: () => ++n,
      convertFileSrc: (p) => p,
      invoke: async (cmd) => (cmd.startsWith('list_') ? [] : null),
    }
  }, { session: { server: SERVER, username: USER, key: KEY }, device: { host: 'crosspoint.local', folder: '/', optimize: true, quality: 70, renameFromMetadata: true }, top, bottom })
  const proxy = (from, to) => async (route) => {
    const req = route.request()
    const res = await ctx.request.fetch(req.url().replace(from, to), { method: req.method(), headers: req.headers(), data: req.postDataBuffer() ?? undefined })
    let body = await res.body()
    // Spotify is in beta and kept out of store materials.
    if (req.url().endsWith('/api/v1/connectors')) {
      const json = JSON.parse(body)
      json.connectors = json.connectors.filter((c) => c.id !== 'spotify')
      body = JSON.stringify(json)
    }
    await route.fulfill({ response: res, body, headers: { ...res.headers(), 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } })
  }
  await ctx.route(`${SERVER}/**`, proxy(SERVER, `http://localhost:${SYNC_PORT}`))
  await ctx.route(`${READER}/**`, proxy(READER, `http://localhost:${READER_PORT}`))
  const page = await ctx.newPage()
  for (const screen of screens) {
    await page.goto(`http://localhost:${VITE_PORT}/#/${ROUTES[screen]}`)
    await page.waitForTimeout(3500) // covers and charts settle
    // days is Stats scrolled down to its grid.
    if (screen === 'days') {
      await page.getByText('Reading Days', { exact: true }).evaluate((e, top) => window.scrollBy(0, e.getBoundingClientRect().top - 24 - top), top)
      await page.waitForTimeout(500)
    }
    for (const [name, [on, text, section]] of Object.entries(CARDS)) {
      const at = page.getByText(text, { exact: true }).first()
      if (on !== screen || !await at.count()) continue
      const box = await at.evaluate((e, section) => {
        const card = section ? e.closest('section') : e.closest('.bg-surface') ?? e.closest('section').querySelector('.bg-surface')
        const { x, y, width, height } = card.getBoundingClientRect(), pad = section ? 14 : 0
        return [x - pad, y - pad / 2, width + pad * 2, height + pad]
      }, section)
      boxes[`${tag}-${name}`] = box.map((n) => Math.round(n * scale))
      if (box[1] < 0 || box[1] + box[3] > viewport.height) throw new Error(`${name} card runs off the ${tag} ${on} capture`)
    }
    await page.screenshot({ path: path.join(TMP, 'raw', `${tag}-${screen}.png`) })
  }
  await ctx.close()
}

async function frame(browser, width, height, spec, name, scale = 1) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale })
  await page.goto(`${pathToFileURL(path.join(HERE, 'frame.html')).href}?spec=${encodeURIComponent(JSON.stringify(spec))}`)
  await page.waitForSelector('body[data-ready]', { state: 'attached' })
  await page.screenshot({ path: path.join(OUT, name), ...(name.endsWith('.jpg') && { type: 'jpeg', quality: 92 }) })
  await page.close()
}

// Play wants a 512x512 32-bit PNG.
async function renderIcon(browser, icon) {
  const page = await browser.newPage({ viewport: { width: 512, height: 512 } })
  await page.setContent(`<body style="margin:0"><img src="${icon}" width="512" height="512" style="display:block">`)
  await page.screenshot({ path: path.join(TMP, 'icon.png') })
  await page.close()
  execFileSync('magick', [path.join(TMP, 'icon.png'), `PNG32:${path.join(OUT, 'icon-512.png')}`])
}
