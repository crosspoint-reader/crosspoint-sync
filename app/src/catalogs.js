import SparkMD5 from 'spark-md5'
import { Channel, invoke } from '@tauri-apps/api/core'
import { connect, joinPath, readBytes } from './device.js'
import { api, ipcBytes } from './api.js'
import { lostConnection } from './connection.js'
import { destinationKey, forgetImport, fulfillAcsm, previousJob, readerKey } from './protectedContent.js'
import { documentId } from './epub/documentId.js'
import { optimizeEpub } from './epub/optimize.js'
import { repairEpub } from './epub/repair.js'
import { bookSyncReaderId, forgetSentBookEverywhere, rememberSentBook } from './bookSync.js'

// OPDS catalogs the user added. Stored per device.
// ponytail: credentials sit in localStorage like the sync login; move both to the OS keychain together.
const KEY = 'crosspoint-catalogs'
const STARTERS = [
  { id: 'gutenberg', name: 'Project Gutenberg', url: 'https://m.gutenberg.org/ebooks.opds/', auth: { kind: 'none' } },
  // Public-domain books, comics and magazines with EPUBs sized for the X4/X3 screen.
  { id: 'fireside', name: 'Fireside Folio', url: 'https://firesidefolio.com/opds/catalog/xteink', auth: { kind: 'none' } },
]

export function loadCatalogs() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) ?? STARTERS
  } catch {
    return STARTERS
  }
}

// The list with the catalog `fromId` moved to where `toId` is.
export function moveCatalog(list, fromId, toId) {
  const next = [...list]
  const to = next.findIndex((c) => c.id === toId)
  next.splice(to, 0, ...next.splice(next.findIndex((c) => c.id === fromId), 1))
  return next
}

export function saveCatalogs(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list))
  } catch {
    // stays in memory for this session
  }
}

// With CrossPoint OPDS turned on (Settings), the list lives on the account, so every device
// (and the reader, at the server's /opds) has the same one; the copy above is what shows
// until it loads, and offline. Turned off, the copy above is all there is.
// ponytail: last save wins and a change made offline is replaced on the next load; merge per catalog if people edit on two devices at once.
const fromAccount = (s) => ({ id: String(s.id), name: s.name, url: s.url, auth: s.auth ?? { kind: 'none' } })
let saves = 0
let account = null // the session, while the account keeps the list; false when it is known not to
let pulling = null // the newest load of the account's list, and whose it is
let pulls = 0
let owner = null

// The account's list, or null when there is none to use (turned off, or out of reach): the
// device's own copy stays. An empty account takes this device's list; one that has catalogs
// gets this device's own added to it, the first time only.
export function pullCatalogs(session) {
  const name = session && `${session.username}@${session.server}`
  if (name !== owner) { // signed out, or someone else signed in
    account = null
    cache.clear()
  }
  owner = name
  pulls++
  return (pulling = session ? pull(session, name) : null)
}
async function pull(session, name) {
  const seen = `${KEY}-account ${name}`
  const started = saves, turn = pulls
  try {
    let { enabled, sources } = await api.opdsSources(session, true)
    if (turn !== pulls) return null // a newer load, or someone else's turn
    account = enabled && session
    if (!enabled) return null
    let first = false
    try { first = !localStorage.getItem(seen) } catch { /* treated as not first: nothing is added */ }
    // A new install only has the starter list, which is never added to a list that exists.
    const mine = !sources.length ? loadCatalogs()
      : first && localStorage.getItem(KEY) ? loadCatalogs().filter((c) => !sources.some((s) => s.url === c.url)) : []
    if (mine.length) ({ sources } = await api.saveOpdsSources(session, [...sources, ...mine]))
    if (first) localStorage.setItem(seen, '1')
    if (turn !== pulls || started !== saves) return null // the same, or saved meanwhile: that save's answer is the newer list
    const list = sources.map(fromAccount)
    saveCatalogs(list)
    return list
  } catch {
    return null
  }
}

// Saves the list to the account. Resolves to it with the account's ids, or null when a
// newer save is under way or the account couldn't take it (the device's copy still has it).
export async function pushCatalogs(session, list) {
  if (!account) return null
  const mine = ++saves
  try {
    const { sources } = await api.saveOpdsSources(session, list)
    if (mine !== saves) return null
    const saved = sources.map(fromAccount)
    saveCatalogs(saved)
    return saved
  } catch {
    return null
  }
}

// Feeds are cached for 10 minutes (like common-stacks) so returning to Browse is instant.
const TTL = 10 * 60 * 1000
const cache = new Map()
function memo(key, load) {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < TTL) return hit.value
  const value = load().catch((e) => {
    cache.delete(key)
    throw e
  })
  cache.set(key, { at: Date.now(), value })
  return value
}
// The account's catalog on the sync server, which reads it as it does for an e-reader. Every link in it leads back there.
const onServer = cat => account && new URL(`${account.server}/opds/${cat.id}`).href
const fromServer = (cat, url) => !!account && !!url && (url === onServer(cat) || url.startsWith(onServer(cat) + '?'))

// A feed can link to any website, so a catalog's login goes only to the catalog's own address.
const authFor = (cat, url) => {
  if (fromServer(cat, url)) return { kind: 'basic', username: account.username, password: account.key }
  try {
    if (new URL(url).origin === new URL(cat.url).origin) return cat.auth
  } catch { /* not an address */ }
  return { kind: 'none' }
}
const authKey = (cat, url) => JSON.stringify(authFor(cat, url) ?? null)

// Whether the phone gets no answer, or none within 3 seconds.
const stuck = direct => Promise.race([direct.then(() => false, () => true), new Promise(resolve => setTimeout(resolve, 3000, true))])

// A catalog can be out of the phone's reach but not the server's, such as one on the server's own network. When the phone
// gets no feed, or none within 3 seconds, the server is asked too and the first answer counts.
async function load(cat, url, ask) {
  const direct = ask(url)
  if (fromServer(cat, url)) return direct
  if (!await stuck(direct) || !cat.id) return direct
  const server = async () => {
    await pulling // the list may still be loading right after the app starts
    return account ? ask(fromServer(cat, url) ? url : `${onServer(cat)}?u=${encodeURIComponent(url)}`) : direct
  }
  return Promise.any([direct, server()]).catch(() => direct)
}
export const feed = (cat, url = cat.url) => memo(`f ${cat.id} ${authKey(cat, url)} ${url}`, () => load(cat, url, url => invoke('opds_feed', { url, auth: authFor(cat, url) })))
export const search = (cat, query) => memo(`s ${cat.id} ${authKey(cat, cat.url)} ${cat.url} ${query}`, () => load(cat, cat.url, async url => {
  // Where the catalog takes a search, so only the first one loads its start page.
  const key = `${KEY}-search ${url}`
  const found = await invoke('opds_search', { url, query, auth: authFor(cat, url), template: localStorage.getItem(key) })
  try {
    localStorage.setItem(key, found.search_template)
  } catch { /* looked up again next time */ }
  return found
}))

// Whether a new or changed catalog answers: its title, and its id when it had to be the server that asked, which adds it.
export async function checkCatalog(cat) {
  const asked = owner
  const direct = feed({ ...cat, id: undefined }).then(({ title }) => ({ title }))
  if (!await stuck(direct)) return direct
  await pulling
  if (!account || owner !== asked) return direct.catch((error) => {
    throw account === false && lostConnection(String(error)) ? new Error('Can’t connect. If only your sync server can reach this catalog, turn on CrossPoint OPDS at the bottom of this page.') : error
  })
  try {
    // The login is also sent the way servers before `auth` take it.
    const saved = await api.addOpdsSource(account, { url: cat.url, ...cat.auth, auth: cat.auth })
    return { title: saved.name, id: String(saved.id) }
  } catch (e) {
    return direct.catch((error) => { throw e.unreachable ? error : e }) // the phone may still get it
  }
}

// An <img> sends no credentials, so covers from a catalog behind a login are fetched
// by the app (with the catalog's auth) and handed back as data: URLs.
export const needsAuthedImage = (cat, url) => !!url && (fromServer(cat, url) || (cat.auth?.kind ?? 'none') !== 'none') && /^https?:/i.test(url)
export const image = (cat, url) => memo(`i ${authKey(cat, url)} ${url}`, () => invoke('opds_image', { url, auth: authFor(cat, url) }))

// Rows worth showing from a feed's navigation: drop page chrome (start, self, html
// alternates, and the first/last page links Calibre's content server adds) and Gutenberg's row for a search without matches.
export const navRows = (links) =>
  links.filter((l) => !['start', 'self', 'alternate', 'search', 'up', 'first', 'last'].includes(l.rel) && !/html/.test(l.mime ?? '') && l.title !== 'No records found.')

// Formats CrossPoint reads, best first.
const FORMATS = [
  ['application/epub+zip', 'EPUB'],
  ['text/markdown', 'Markdown'],
  ['text/plain', 'Text'],
  ['application/acsm', 'ACSM'],
  ['application/vnd.adobe.adept+xml', 'ACSM'],
]
export function readable(entry) {
  return entry.acquisitions
    .map((a) => {
      const mime = /\.acsm$/i.test(a.href?.split(/[?#]/, 1)[0]) ? 'application/acsm' : a.mime?.split(';', 1)[0].trim().toLowerCase()
      const rank = FORMATS.findIndex(([m]) => mime === m)
      return rank < 0 ? null : { ...a, rank, label: a.title || FORMATS[rank][1] }
    })
    .filter(Boolean)
    .sort((a, b) => a.rank - b.rank)
}

const onProgress = (cb) => {
  const ch = new Channel()
  ch.onmessage = cb
  return ch
}

// A data: URL of the image scaled down to `width` px, as JPEG.
function shrink(src, width) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = Math.min(width, img.naturalWidth)
      canvas.height = Math.round((img.naturalHeight * canvas.width) / img.naturalWidth)
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height)
      resolve(canvas.toDataURL('image/jpeg', 0.85))
    }
    img.onerror = reject
    img.src = src
  })
}

// The cover kept with a download. The downloads list has no catalog credentials, so a
// cover behind a login is stored as a small data: URL (the list shows it 40px wide).
export async function storedCover(cat, url) {
  if (!needsAuthedImage(cat, url)) return url ?? null
  try {
    return await shrink(await image(cat, url), 120)
  } catch {
    return null
  }
}

// Shelf filename → acquisition digest. Acquisition URLs may contain credentials.
const BROWSE_COPIES = 'crosspoint-browse-copies'
let browseCopies = new Map()
try {
  browseCopies = new Map(JSON.parse(localStorage.getItem(BROWSE_COPIES)))
} catch { /* storage unavailable */ }

export const browseRetryKey = (catalog, entry, href) => SparkMD5.hash(JSON.stringify([catalog, entry, href]))
export const pendingBrowseCopy = key => [...browseCopies].find(([, acquisition]) => acquisition === key)?.[0]

export function rememberBrowseCopy(name, key) {
  if (key) browseCopies.set(name, key)
  else if (!browseCopies.delete(name)) return
  try {
    localStorage.setItem(BROWSE_COPIES, JSON.stringify([...browseCopies]))
  } catch { /* keep retrying in this session */ }
}

// Catalogs often list authors as "Last, First".
export const person = (n) => (/^[^,]+, [^,]+$/.test(n) ? n.split(', ').reverse().join(' ') : n)
// The author a download is saved under, and looked up by again.
export const downloadAuthor = (entry) => (entry.authors[0] ? person(entry.authors[0]) : null)

export const download = async (cat, entry, acq, progress = () => {}) =>
  invoke('download_book', {
    url: acq.href,
    mime: acq.mime,
    auth: authFor(cat, acq.href),
    meta: {
      title: entry.title,
      author: downloadAuthor(entry),
      cover: await storedCover(cat, entry.cover ?? entry.thumbnail),
      source: cat.name,
    },
    onProgress: onProgress(progress),
  })

// Copies a book from the reader to this phone and returns the download. book: the library book it belongs to, if any.
export async function copyToPhone(base, path, book, progress) {
  const copy = await invoke('download_book', {
    url: `${base}/download?path=${encodeURIComponent(path)}`,
    name: path.split('/').pop(),
    meta: { title: book?.title ?? '', author: book?.author, document: book?.document }, // Without a title the one inside the EPUB shows.
    onProgress: onProgress(progress),
  })
  window.dispatchEvent(new Event('crosspoint-downloads-changed'))
  return copy
}

export const downloads = () => invoke('list_downloads')

const epubCovers = new Map()
// An image URL of the cover inside an EPUB on this phone, null when it has none.
export function epubCover({ id, name, size }) {
  const key = JSON.stringify([id, name, size])
  if (!epubCovers.has(key)) {
    epubCovers.set(key, invoke('epub_cover', { id, name }).then((data) => {
      const bytes = data instanceof ArrayBuffer ? data : new Uint8Array(data)
      return bytes.byteLength ? URL.createObjectURL(new Blob([bytes])) : null
    }).catch(() => { epubCovers.delete(key); return null })) // Looked for again next time.
  }
  return epubCovers.get(key)
}
// { title, author } inside an EPUB on this phone, null without a title.
export const epubDetails = ({ id, name }) => invoke('epub_details', { id, name })
  .then((found) => found && { title: found[0], author: found[1] }).catch(() => null)
// book: { title, author, document } of the library book the file belongs to, saved so it is found again.
// Pages that list the EPUBs on this phone look again on 'crosspoint-downloads-changed'.
export async function keepBook(file, book = {}) {
  const kept = await invoke('keep_book', await ipcBytes(file), { headers: {
    'x-name': encodeURIComponent(file.name), 'x-title': encodeURIComponent(book.title ?? ''), 'x-author': encodeURIComponent(book.author ?? ''),
    'x-document': encodeURIComponent(book.document ?? ''),
  } })
  window.dispatchEvent(new Event('crosspoint-downloads-changed'))
  return kept
}
const downloadOwner = name => `download:${name}`
const downloadGeneration = new Map()
export const getDownloadGeneration = name => downloadGeneration.get(name) ?? 0
export async function removeDownload(name) {
  let failed = false, failure
  try { await invoke('delete_download', { name }) } catch (error) { failed = true; failure = error }
  // The native command removes the file before writing its metadata index.
  // On an error, clear sync aliases only if the file really is gone.
  const removed = !failed || await downloads().then(list => !list.some(book => book.name === name)).catch(() => false)
  if (removed) {
    downloadGeneration.set(name, (downloadGeneration.get(name) ?? 0) + 1)
    forgetSentBookEverywhere(name)
    forgetImport(downloadOwner(name))
    rememberBrowseCopy(name, null)
  }
  if (failed) throw failure
}

// Reader connection, cached briefly so a burst of sends doesn't re-resolve crosspoint.local each time.
let cached = null
export function rememberReaderConnection(prefs, { base, status }) {
  cached = { host: prefs.host, base, status, at: Date.now() }
}
export async function readerConnection(prefs) {
  if (cached && cached.host === prefs.host && Date.now() - cached.at < 60_000) return cached
  let base, status
  try { ({ base, status } = await connect(prefs.host)) } catch (error) {
    throw new Error(`Couldn't reach your reader: ${error.message ?? error}`, { cause: error })
  }
  cached = { host: prefs.host, base, status, at: Date.now() }
  return cached
}

export async function reader(prefs) {
  return (await readerConnection(prefs)).base
}

const shouldOptimize = (name, prefs) => prefs.optimize && /\.epub$/i.test(name)

export async function plannedDownloadName(name, prefs) {
  // Repair can change title/author, so the original EPUB cannot predict its upload name.
  if (shouldOptimize(name, prefs) && prefs.fixMetadata) return null
  if (!/\.epub$/i.test(name) || !prefs.renameFromMetadata) return name.normalize('NFC')
  return invoke('planned_download_name', { name, rename: true })
}

const sendingDownloads = new Map()
export async function sendDownload(name, prefs, progress = () => {}, recordHistory = true, connection = null) {
  const generation = getDownloadGeneration(name)
  const currentDownload = () => getDownloadGeneration(name) === generation
  connection ??= await readerConnection(prefs)
  const key = JSON.stringify([connection.base, bookSyncReaderId(prefs, connection.status), prefs.folder, name, generation, prefs.optimize, prefs.quality, prefs.fixMetadata, prefs.renameFromMetadata])
  const active = sendingDownloads.get(key)
  if (active) {
    active.listeners.add(progress)
    active.recordHistory ||= recordHistory
    return active.promise
  }
  const listeners = new Set([progress])
  const report = event => { for (const listener of listeners) listener(event) }
  const entry = { listeners, recordHistory, promise: null }
  const promise = (async () => {
    try {
      if (shouldOptimize(name, prefs)) {
        const bytes = await invoke('read_download', { name })
        const file = new File([new Uint8Array(bytes)], name, { type: 'application/epub+zip' })
        const sent = await sendConnectedFile(file, prefs, connection, report)
        if (entry.recordHistory && currentDownload()) rememberSentBook({ ...prefs, deviceId: bookSyncReaderId(prefs, connection.status) }, name, sent)
        return sent
      }
      const sent = await invoke('send_download', { name, base: connection.base, folder: prefs.folder, rename: prefs.renameFromMetadata, onProgress: onProgress(report) })
      if (entry.recordHistory && currentDownload()) rememberSentBook({ ...prefs, deviceId: bookSyncReaderId(prefs, connection.status) }, name, sent)
      return sent
    } finally {
      if (sendingDownloads.get(key) === entry) sendingDownloads.delete(key)
    }
  })()
  entry.promise = promise
  sendingDownloads.set(key, entry)
  return promise
}

// Both send paths optimize in the WebView, then pass bytes to Rust for renaming/upload.
async function sendConnectedFile(file, prefs, { base, status }, progress) {
  let repaired = false
  if (shouldOptimize(file.name, prefs)) {
    // Hash the book as it arrives: the repair changes it, and the user's library holds this one.
    const originalId = await documentId(file)
    // Repair first, so the optimizer fits the new cover to the reader's screen.
    const fixed = prefs.fixMetadata && (await repairEpub(file, progress))
    if (fixed) {
      file = fixed
      repaired = true
    }
    file = await optimizeEpub(file, { device: status.device, quality: prefs.quality, onProgress: progress, originalId })
  }
  const headers = { 'x-name': encodeURIComponent(file.name), 'x-base': encodeURIComponent(base), 'x-folder': encodeURIComponent(prefs.folder) }
  // A repaired book has a trustworthy title and author, so it is named after them.
  if (prefs.renameFromMetadata || repaired) headers['x-rename'] = '1'
  progress({ stage: 'uploading' })
  const sent = await invoke('send_bytes', await ipcBytes(file), { headers })
  return sent
}

export async function sendFile(file, prefs, progress = () => {}, connection = null) {
  return sendConnectedFile(file, prefs, connection ?? await readerConnection(prefs), progress)
}

async function uploadAcsm(file, prefs, connection, progress, previous) {
  if (previous?.final?.state === 'done') return previous.path
  let path = previous?.path
  let resident
  if (previous) {
    try {
      resident = await readBytes(connection.base, path)
    } catch (e) {
      if (e.status !== 404) throw e
      // Fulfillment can consume the file before we receive the result.
      if (!previous.final || previous.lostSubmit) return path
      forgetImport(previous.owner)
    }
  }
  if (!resident) {
    try {
      return joinPath(prefs.folder, await sendConnectedFile(file, prefs, connection, progress))
    } catch (e) {
      if (!/already on your reader/i.test(String(e))) throw e
      path = joinPath(prefs.folder, file.name.normalize('NFC'))
      resident = await readBytes(connection.base, path)
    }
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (resident.length !== bytes.length || !bytes.every((byte, i) => byte === resident[i])) {
    throw new Error(`A different ${file.name} is already on your reader. Rename or delete it there, then send again.`)
  }
  return path
}

const sendingAcsm = new Map()
export async function sendBook(source, prefs, progress = () => {}, importId, recordHistory = true, connection = null) {
  const shelf = typeof source === 'string'
  const name = shelf ? source : source.name
  if (!/\.acsm$/i.test(name)) {
    const sent = shelf ? await sendDownload(name, prefs, progress, recordHistory, connection) : await sendFile(source, prefs, progress, connection)
    if (shelf) rememberBrowseCopy(name, null)
    return { name: sent }
  }

  connection ??= await readerConnection(prefs)
  const reader = readerKey(connection.host ?? prefs.host)
  const owner = shelf ? downloadOwner(name) : importId
  const bytes = shelf ? new Uint8Array(await invoke('read_download', { name })) : null
  const fingerprint = shelf ? SparkMD5.ArrayBuffer.hash(bytes.buffer) : undefined
  const saved = previousJob(owner)
  // Desktop shelf files can be replaced outside the app. Older records lack a fingerprint.
  const previous = saved?.fingerprint === fingerprint ? saved : null
  const sameReader = previous?.reader === reader
  if (previous && !sameReader && previous.final?.state !== 'error') {
    throw new Error(`The reader at ${previous.reader} may still be fetching this book. Connect to that reader and send again.`)
  }
  const target = destinationKey(reader, joinPath(prefs.folder, name))
  const prior = sameReader ? destinationKey(reader, previous.path) : target
  if (sendingAcsm.has(owner) || [...sendingAcsm.values()].some(paths => paths.includes(target) || paths.includes(prior))) {
    throw new Error('This ACSM file is already being sent.')
  }
  sendingAcsm.set(owner, [target, prior])
  try {
    if (saved && !sameReader) forgetImport(owner)
    const file = shelf ? new File([bytes], name) : source
    const uploaded = await uploadAcsm(file, prefs, connection, progress, sameReader ? previous : null)
    const since = Date.now()
    const log = (message, tag = 'ACSM') => progress({ log: { elapsed: (Date.now() - since) / 1000, tag, message } })
    const outcome = await fulfillAcsm({
      base: connection.base, reader, path: uploaded, owner, fingerprint, version: connection.status?.version, onLog: log,
      onPhase: phase => progress({ stage: 'fulfilling', phase, since }),
    }).catch(e => {
      log(e.message, 'ERROR')
      throw new Error(`Sent the .acsm, but the reader couldn't fetch the book: ${e.message}`)
    })
    if (shelf) {
      forgetImport(owner)
      rememberBrowseCopy(name, null)
    }
    const used = uploaded.split('/').pop()
    if (outcome.skipped) {
      log(outcome.skipped)
      return { name: used, skipped: outcome.skipped }
    }
    return { name: used, fetched: outcome.title ?? used }
  } finally {
    sendingAcsm.delete(owner)
  }
}
