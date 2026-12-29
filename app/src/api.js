import SparkMD5 from 'spark-md5'
import { publishShortcuts, supportsShortcuts } from './shortcutsCache.js'
import { fetch as tauriFetch } from '@tauri-apps/plugin-http'
import { plainError } from './connection.js'

// In the app, requests go through Rust (plain-http LAN servers, any CORS_ORIGINS);
// in a plain browser, the webview fetch.
export const isApp = '__TAURI_INTERNALS__' in window
// Served by a sync server at /app/: that server is the only one to sign in to.
export function hostedServerUrl(url) {
  const match = url.pathname.match(/^(.*)\/app\/(?:index\.html)?$/)
  return /^https?:$/.test(url.protocol) && match ? url.origin + match[1] : null
}
export const hostedServer = !isApp ? hostedServerUrl(location) : null

// WebKit cannot read more than 100 MB at once from a file made in memory, as a shared or downloaded book is.
// Android has no such limit, and cannot start in the middle of a file that another app streams.
const PART = 64 * 1024 * 1024
export async function fileBytes(file) {
  if (file.size <= PART || /Android/i.test(navigator.userAgent)) return new Uint8Array(await file.arrayBuffer())
  const bytes = new Uint8Array(file.size)
  for (let at = 0; at < file.size; at += PART) bytes.set(new Uint8Array(await file.slice(at, at + PART).arrayBuffer()), at)
  return bytes
}

// File bytes for raw-body commands (send_bytes, save_file). Android's WebView can't
// pass request bodies to Tauri's IPC protocol, so there the message is JSON-encoded
// and a Uint8Array would become a huge number array; send base64 text instead.
export async function ipcBytes(blob) {
  if (!/Android/i.test(navigator.userAgent)) return fileBytes(blob)
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
  return url.slice(url.indexOf(',') + 1)
}
export const http = isApp ? tauriFetch : fetch

// kosync auth: x-auth-user + MD5(password), same credential the reader uses.
// ponytail: stored in localStorage; move to the OS keychain (tauri-plugin-stronghold) if that matters.
const KEY = 'crosspoint-sync-session'
const LAST_SERVER = 'crosspoint-sync-last-server'
export const DEFAULT_SERVER = 'https://sync.crosspointreader.com'

function read(key) {
  try {
    return JSON.parse(localStorage.getItem(key))
  } catch {
    return null
  }
}

export const loadSession = () => read(KEY)
export const lastServer = () => read(LAST_SERVER) ?? DEFAULT_SERVER

// After a password change: the same session with the new key.
export function saveSession(session) {
  localStorage.setItem(KEY, JSON.stringify(session))
}

export function logout() {
  if (logoutPending) return logoutPending
  sessionVersion++
  clearOffline()
  logoutPending = Promise.resolve(publishShortcuts(null)).then(() => {
    // Discard reads started while native removal was waiting in the write queue.
    sessionVersion++
    clearOffline()
    localStorage.removeItem(KEY)
  }).finally(() => { logoutPending = null })
  return logoutPending
}

// Offline: every successful GET is kept on the device; when the network is down
// the last copy is served and an event lets the UI say so.
// ponytail: localStorage (~5 MB); move to IndexedDB if libraries outgrow it.
const OFFLINE_PREFIX = 'crosspoint-offline:'
// Older copies may have been filled by the dashboard cookie's account.
const OFFLINE = `${OFFLINE_PREFIX}v2:`
export const offline = new EventTarget()
let sessionVersion = 0
let readingVersion = 0
let goalsVersion = 0
let goalReadSequence = 0
const latestGoalReads = new Map()
let logoutPending = null
let libraryReadSequence = 0
let latestLibraryRead = 0
let clippingReadSequence = 0
let latestClippingRead = 0
let latestHubRead = 0
const latestBookReads = new Map()

function finishClippingRead(version, sequence, document, fresh) {
  if (version !== sessionVersion) return
  const latest = document === undefined ? latestClippingRead : Math.max(latestHubRead, latestBookReads.get(document) ?? 0)
  if (sequence < latest) throw Object.assign(new Error('Reading data changed while loading'), { stale: true })
  // Cached fallbacks do not supersede a still-pending online refresh.
  if (!fresh) return
  latestClippingRead = Math.max(latestClippingRead, sequence)
  if (document === undefined) latestHubRead = sequence
  else latestBookReads.set(document, sequence)
}

function assertReadingVersion(session, reading) {
  if (session === sessionVersion && reading !== readingVersion) {
    throw Object.assign(new Error('Reading data changed while loading'), { stale: true })
  }
}
const offlineCopies = new WeakSet()

function clearOffline(session, removeReader = false) {
  latestGoalReads.clear()
  latestLibraryRead = 0
  latestClippingRead = latestHubRead = 0
  latestBookReads.clear()
  const prefix = session ? `${OFFLINE}${session.username}@${session.server}/` : OFFLINE_PREFIX
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(prefix) && (removeReader || !/\/reader\/[^/]*$/.test(key))) localStorage.removeItem(key)
  }
}

// Covers from the server's own library (LIBRARY_OPDS_URL) come as a path on the server
// ("/api/v1/library/covers/..."): made absolute here so every <img>, share card and widget can load them.
const LIBRARY_COVERS = '/api/v1/library/covers/'
export function withServerCovers(session, data) {
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if ((k === 'cover_url' || k === 'url') && typeof x === 'string' && x.startsWith(LIBRARY_COVERS)) v[k] = session.server + x
        else if (x && typeof x === 'object') walk(x)
      }
    }
  }
  walk(data)
  return data
}

// store: false keeps the offline fallback but leaves saving to the caller.
async function call(session, path, init = {}, keepOffline = true, { offlineFallback = true, timestampSaved = false, store = true, cachePath = path } = {}) {
  const version = sessionVersion
  const reading = readingVersion
  // The reader's own reads (keepOffline false) are not library reads a saved position can outdate.
  const readingGet = keepOffline && (!init.method || init.method === 'GET') && (/^\/api\/v1\/(clippings|progress)([/?]|$)/.test(path) || /^\/api\/v1\/documents\/[^/]+\/cover$/.test(path))
  const key = `${OFFLINE}${session.username}@${session.server}${cachePath}`
  const isGet = keepOffline && (!init.method || init.method === 'GET')
  let res
  try {
    res = await http(session.server + path, {
      ...init,
      credentials: 'omit',
      cache: 'no-store',
      headers: {
        ...(init.body instanceof FormData ? {} : { 'content-type': 'application/json' }),
        'x-auth-user': session.username,
        'x-auth-key': session.key,
      },
    })
  } catch (e) {
    if (readingGet) assertReadingVersion(version, reading)
    const saved = isGet && version === sessionVersion && localStorage.getItem(key)
    if (isGet && version === sessionVersion) offline.dispatchEvent(new Event('offline'))
    // The app's native fetch can reject with a plain string. Pages show the message as it is.
    if (!saved || !offlineFallback) throw Object.assign(new Error(plainError(String(e?.message ?? e)), { cause: e }), { unreachable: true })
    const data = JSON.parse(saved)
    offlineCopies.add(data)
    return data
  }
  if (res.status === 401) throw Object.assign(new Error('Signed out'), { status: 401 })
  if (!res.ok) {
    // Keep the server's reason (e.g. "Hardcover key is missing the read:me permission").
    const body = await res.json().catch(() => null)
    throw Object.assign(new Error(body?.message || `Server error ${res.status}`), { status: res.status })
  }
  const data = withServerCovers(session, await res.json())
  if (readingGet) assertReadingVersion(version, reading)
  if (isGet && version === sessionVersion) {
    offline.dispatchEvent(new Event('online'))
    if (store) keep(key, data, timestampSaved)
  }
  return data
}

async function editBook(session, document, field, patch) {
  const version = sessionVersion
  const result = await call(session, `/api/v1/documents/${document}/${field}`, { method: 'PUT', body: JSON.stringify(patch) })
  // A later library refresh must not be overwritten by a pre-edit response.
  if (version === sessionVersion) {
    readingVersion++
    patchCachedBook(session, result.document ?? document, field, result)
    await syncShortcutsCache(session)?.catch(() => {})
  }
  return result
}

function keep(key, data, timestampSaved = false) {
  try {
    localStorage.setItem(key, JSON.stringify(data))
    if (timestampSaved) localStorage.setItem(`${key}:saved-at`, JSON.stringify(Date.now()))
    return true
  } catch {
    // storage full: offline copy just stays older
    return false
  }
}

// Remove a successful deletion from every saved representation of that book.
// An omitted id removes all of the book's clippings.
function removeCachedClipping(session, document, id) {
  const hubKey = `${OFFLINE}${session.username}@${session.server}/api/v1/clippings`
  const bookKey = `${hubKey}/${document}`
  for (const key of Object.keys(localStorage)) {
    const hub = key === hubKey
    if (!hub && key !== bookKey && !key.startsWith(`${bookKey}?`)) continue
    const data = read(key)
    if (!Array.isArray(data?.items)) continue
    const items = data.items.filter((c) => (id !== undefined && c.id !== id) || (hub && c.document !== document))
    if (items.length === data.items.length) continue
    // Removing one item doesn't make a capped response a complete collection.
    const truncated = hub && data.items.length >= 5000 ? { truncated: true } : {}
    keep(key, { ...data, ...truncated, items })
  }
}

function patchCachedClippingNote(session, document, id, result) {
  const hubKey = `${OFFLINE}${session.username}@${session.server}/api/v1/clippings`
  const bookKey = `${hubKey}/${document}`
  for (const key of Object.keys(localStorage)) {
    const hub = key === hubKey
    if (!hub && key !== bookKey && !key.startsWith(`${bookKey}?`)) continue
    const data = read(key)
    if (!Array.isArray(data?.items)) continue
    let found = false
    const items = data.items.map((clip) => {
      if (clip.id !== id || (hub && clip.document !== document)) return clip
      if ((clip.revision ?? 0) > (result.revision ?? 0)) return clip
      found = true
      return { ...clip, note: result.note, revision: result.revision }
    })
    if (found && !keep(key, { ...data, items })) localStorage.removeItem(key)
  }
}

export function sortClippings(items) {
  const byCreation = (a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id)
  function sortSpine(group) {
    if (group.every((clip) => clip.source_order != null)) {
      return group.sort((a, b) => a.source_order - b.source_order || byCreation(a, b))
    }
    const hasPage = group.every((clip) => clip.start_page != null)
    const hasWord = hasPage && group.every((clip) => clip.start_word != null)
    const remaining = group.sort((a, b) =>
      (hasPage ? a.start_page - b.start_page : 0) ||
      (hasWord ? a.start_word - b.start_word : 0) || byCreation(a, b))
    if (remaining.every((clip) => clip.start_offset != null && clip.para != null)) {
      const byOffset = [...remaining].sort((a, b) => a.start_offset - b.start_offset || a.para - b.para)
      if (byOffset.every((clip, index) => !index || clip.para >= byOffset[index - 1].para)) return byOffset
    }
    const paraAtOffset = new Map()
    for (const clip of remaining) {
      if (clip.start_offset != null && clip.para != null) {
        paraAtOffset.set(clip.start_offset, Math.max(paraAtOffset.get(clip.start_offset) ?? -Infinity, clip.para))
      }
    }
    const paragraph = (clip) => clip.para ?? paraAtOffset.get(clip.start_offset)
    const ordered = []
    while (remaining.length) {
      let minOffset = Infinity
      let minPara = Infinity
      for (const clip of remaining) {
        if (clip.start_offset != null) minOffset = Math.min(minOffset, clip.start_offset)
        if (paragraph(clip) != null) minPara = Math.min(minPara, paragraph(clip))
      }
      // Page 0 is a placeholder for imported highlights, so known offsets and
      // paragraphs take precedence over page and word hints.
      let next = remaining.findIndex((clip) =>
        (clip.start_offset == null || clip.start_offset === minOffset) &&
        (paragraph(clip) == null || paragraph(clip) === minPara))
      if (next < 0) next = remaining.findIndex((clip) => clip.start_offset === minOffset)
      ordered.push(remaining.splice(next, 1)[0])
    }
    return ordered
  }
  items.sort((a, b) => a.spine - b.spine)
  for (let start = 0; start < items.length;) {
    let end = start + 1
    while (end < items.length && items[end].spine === items[start].spine) end++
    items.splice(start, end - start, ...sortSpine(items.slice(start, end)))
    start = end
  }
  return items
}

// Stage complete clipping reads so a failed legacy batch cannot alter later snapshots.
async function readClippings(s, doc, requireOnline = false) {
  const complete = saved(s, `/api/v1/clippings/${doc}`)
  const items = []
  let fromCache = false
  try {
    for (let cursor = 0; ; ) {
      const path = `/api/v1/clippings/${doc}?cursor=${cursor}&limit=100`
      const page = await call(s, path, {}, true, { store: false, offlineFallback: !requireOnline && !complete })
      fromCache ||= offlineCopies.has(page)
      items.push(...page.items)
      if (!page.more) break
      cursor = page.cursor
    }
  } catch (error) {
    if (requireOnline || !complete || error.status || error.stale) throw error
    if (!error.unreachable) offline.dispatchEvent(new Event('offline')) // lost during the answer: call() did not say so
    return { items: sortClippings(complete.items), fromCache: true }
  }
  const live = sortClippings(items.filter((c) => !c.deleted))
  return { items: live, fromCache }
}

function cacheClippings(s, doc, result, savedAt = Date.now()) {
  const key = `${OFFLINE}${s.username}@${s.server}/api/v1/clippings/${doc}`
  const previous = result.fromCache && read(key)
  const record = previous
    ? { items: previous.items, savedAt: Object.hasOwn(previous, 'savedAt') ? previous.savedAt : read(`${key}:saved-at`) }
    : { items: result.items, savedAt: result.fromCache ? null : savedAt }
  // Store one complete representation, including freshness. Free legacy page
  // copies first so migration doesn't require twice the payload's storage quota.
  const legacy = Object.keys(localStorage).filter((k) => k.startsWith(`${key}?`) || k === `${key}:saved-at`)
    .map((k) => [k, localStorage.getItem(k)])
  for (const [k] of legacy) localStorage.removeItem(k)
  try {
    localStorage.setItem(key, JSON.stringify(record))
    return true
  } catch {
    // setItem is atomic; the prior aggregate remains. Restore legacy fallbacks.
    for (const [k, value] of legacy) {
      try { localStorage.setItem(k, value) } catch { /* storage unavailable */ }
    }
    return false
  }
}

function cacheClippingsHub(s, data) {
  const key = `${OFFLINE}${s.username}@${s.server}/api/v1/clippings`
  const savedAt = offlineCopies.has(data)
    ? Object.hasOwn(data, 'savedAt') ? data.savedAt : read(`${key}:saved-at`)
    : Date.now()
  // One atomic write keeps payload and freshness consistent even at quota.
  if (!keep(key, { ...data, savedAt }) || !Number.isFinite(savedAt) || data.truncated || data.items.length >= 5000) return
  // A complete hub proves both presence and absence for every older book copy.
  // Persist that knowledge before a later capped response can use those copies.
  const documents = new Set(Object.keys(localStorage).filter((k) => k.startsWith(`${key}/`))
    .map((k) => k.slice(key.length + 1).split('?')[0].replace(/:saved-at$/, '')))
  const byDocument = new Map()
  for (const c of data.items) {
    if (!byDocument.has(c.document)) byDocument.set(c.document, [])
    byDocument.get(c.document).push(c)
  }
  for (const doc of documents) {
    const bookKey = `${key}/${doc}`
    const per = read(bookKey)
    const at = per && Object.hasOwn(per, 'savedAt') ? per.savedAt : read(`${bookKey}:saved-at`)
    if ((at ?? 0) > savedAt || (offlineCopies.has(data) && at === savedAt)) continue
    const previous = new Map(per?.items.map((c) => [c.id, c]) ?? [])
    const items = sortClippings((byDocument.get(doc) ?? []).map(({ document, ...c }) => ({ ...previous.get(c.id), ...c })))
    if (!cacheClippings(s, doc, { items, fromCache: false }, savedAt)) {
      // Failed replacement must not leave a disproven copy available to revive.
      for (const k of Object.keys(localStorage)) {
        if (k === bookKey || k === `${bookKey}:saved-at` || k.startsWith(`${bookKey}?`)) localStorage.removeItem(k)
      }
    }
  }
}

function invalidateClippingCaches(s, documents) {
  const hubKey = `${OFFLINE}${s.username}@${s.server}/api/v1/clippings`
  const hub = read(hubKey)
  if (Array.isArray(hub?.items)) {
    const items = hub.items.filter((c) => !documents.includes(c.document))
    // Retain unrelated passages and their original freshness. The affected
    // books still need a fetch, so this filtered hub is an incomplete copy.
    if (items.length !== hub.items.length && !keep(hubKey, { ...hub, items, truncated: true })) {
      localStorage.removeItem(hubKey)
      localStorage.removeItem(`${hubKey}:saved-at`)
    }
  }
  for (const key of Object.keys(localStorage)) {
    if (documents.some((doc) => {
      const bookKey = `${hubKey}/${doc}`
      return key === bookKey || key === `${bookKey}:saved-at` || key.startsWith(`${bookKey}?`)
    })) localStorage.removeItem(key)
  }
}

const PROGRESS = '/api/v1/progress?limit=500'

export const applySavedPosition = (books, position, display = false) => books.map((book) =>
  book.document === position.document
    ? { ...book, progress: position.progress, percentage: display && book.status === 'finished' ? 1 : position.percentage,
      device_percentage: position.percentage, timestamp: position.timestamp, device: position.device ?? book.device,
      device_id: position.device_id ?? book.device_id, history_only: false }
    : book)

export function cacheSavedPosition(session, position) {
  readingVersion++ // An older in-flight library read cannot restore the previous place.
  const key = `${OFFLINE}${session.username}@${session.server}${PROGRESS}`
  const snapshot = read(key)
  if (!snapshot?.items.some((book) => book.document === position.document)) return
  if (!keep(key, { ...snapshot, items: applySavedPosition(snapshot.items, position) })) {
    localStorage.removeItem(key)
    localStorage.removeItem(`${key}:saved-at`)
  }
  syncShortcutsCache(session)
}

function patchCachedBook(session, document, field, result) {
  // A title/author correction or explicit cover clear also invalidates lookups.
  if (field === 'info') localStorage.removeItem(`${OFFLINE}${session.username}@${session.server}/api/v1/documents/${document}/cover`)
  const key = `${OFFLINE}${session.username}@${session.server}${PROGRESS}`
  const progress = read(key)
  if (!progress?.items.some((b) => b.document === document)) return
  // Clearing a manual status needs server-side reading stats to derive it.
  if (field === 'status' && result.status === null) {
    localStorage.removeItem(key)
    localStorage.removeItem(`${key}:saved-at`)
    return
  }
  const fields = field === 'info'
    ? ['title', 'author', 'language', 'cover_url', 'page_count', 'genres', 'moods', 'content_warnings', 'series', 'series_position', 'release_year']
    : field === 'status' ? ['status', 'status_at'] : field === 'rating' ? ['user_rating'] : ['status']
  const patch = Object.fromEntries(fields.filter((f) => Object.hasOwn(result, f) && (f !== 'status' || result[f] !== null)).map((f) => [f, result[f]]))
  const items = progress.items.map((b) => {
    if (b.document !== document) return b
    const edited = { ...b, ...patch }
    if (field === 'status' && patch.status) edited.pause_reason = patch.status === 'paused' ? 'manual' : null
    if (field === 'dates' && patch.status && patch.status !== b.status) {
      delete edited.status_at // The dates response does not include this timestamp.
      edited.pause_reason = null
    }
    return edited
  })
  // Keep the library's fetch time and the reader's Last Sync unchanged.
  if (!keep(key, { ...progress, items })) {
    localStorage.removeItem(key)
    localStorage.removeItem(`${key}:saved-at`)
  }
}

function removeCachedBook(session, document) {
  localStorage.removeItem(`${OFFLINE}${session.username}@${session.server}/api/v1/documents/${document}/cover`)
  const prefix = `${OFFLINE}${session.username}@${session.server}`
  const key = `${prefix}${PROGRESS}`
  const progress = read(key)
  if (Array.isArray(progress?.items)) {
    keep(key, { ...progress, items: progress.items.filter((b) => b.document !== document) })
  }
  removeCachedClipping(session, document)
  // Discard complete and legacy per-book copies, including freshness metadata.
  for (const key of Object.keys(localStorage)) {
    for (const kind of ['progress', 'clippings']) {
      const bookKey = `${prefix}/api/v1/${kind}/${document}`
      if (key === bookKey || key === `${bookKey}:saved-at` || key.startsWith(`${bookKey}?`)) localStorage.removeItem(key)
    }
  }
}

// Every synced book: follows the server's pages, then saves the whole list as the first page's offline copy.
// A page that fails leaves the previous complete copy in place.
async function allProgress(session) {
  const version = sessionVersion
  const reading = readingVersion
  const sequence = ++libraryReadSequence
  const first = await call(session, `${PROGRESS}&include_history=1`, {}, true, { store: false, cachePath: PROGRESS })
  const items = [...first.items]
  for (let next = first.next, seen = new Set(); next; ) {
    // A loop would otherwise end early and save a short list as the whole library.
    if (seen.has(next)) throw new Error('Server repeated a page cursor')
    seen.add(next)
    const page = await call(session, `${PROGRESS}&include_history=1&cursor=${encodeURIComponent(next)}`, {}, false)
    items.push(...page.items)
    next = page.next
  }
  assertReadingVersion(version, reading)
  const all = { items, next: null }
  if (version === sessionVersion) {
    if (sequence < latestLibraryRead) throw Object.assign(new Error('Reading data changed while loading'), { stale: true })
    if (!offlineCopies.has(first)) latestLibraryRead = sequence
    const key = `${OFFLINE}${session.username}@${session.server}${PROGRESS}`
    const savedAt = offlineCopies.has(first)
      ? Object.hasOwn(first, 'savedAt') ? first.savedAt : read(`${key}:saved-at`)
      : Date.now()
    // Commit the complete library and its freshness in one atomic write.
    keep(key, { ...all, savedAt })
    syncShortcutsCache(session)
  }
  return all
}

// "192.168.1.20:8080" or "sync.example.com" -> candidate base URLs, https first.
export function serverCandidates(input) {
  const s = input.trim().replace(/\/+$/, '')
  return /^https?:\/\//i.test(s) ? [s] : [`https://${s}`, `http://${s}`]
}

async function readHealth(base) {
  const res = await http(`${base}/healthz`, { cache: 'no-store', signal: AbortSignal.timeout(6000) })
  if (!res.ok) throw new Error(`Server error ${res.status}`)
  return res.json()
}

// First candidate that answers /healthz like a crosspoint-sync server (the app needs /api/v1, so stock kosync servers are out).
async function resolveServer(input) {
  for (const base of serverCandidates(input)) {
    try {
      if ((await readHealth(base)).status === 'ok') return base
    } catch {
      // unreachable over this scheme; try the next
    }
  }
  throw new Error(`Could not reach a CrossPoint Sync server at ${input.trim()}.`)
}

/** Create a sync account (the same registration a reader does), then sign in to it. */
export async function register(server, username, password) {
  const base = await resolveServer(server)
  const res = await http(`${base}/users/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/vnd.koreader.v1+json' },
    body: JSON.stringify({ username: username.trim(), password: SparkMD5.hash(password) }),
  })
  if (res.status !== 201) {
    const body = await res.json().catch(() => null)
    throw new Error(
      res.status === 402 ? 'That username is taken.' : body?.message === 'Registration is disabled' ? 'This server does not allow new accounts.' : body?.message || `Server error ${res.status}`
    )
  }
  return login(base, username, password)
}

/**
 * Lost password: the recovery token from Settings sets a new one, then signs in with it.
 * Returns the session and the recovery token that replaces the one used.
 */
export async function recover(server, token, password) {
  const base = await resolveServer(server)
  const res = await http(`${base}/auth/recover`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: token.trim(), key: SparkMD5.hash(password) }),
  })
  const body = await res.json().catch(() => null)
  if (!res.ok) throw new Error(body?.error || `Server error ${res.status}`)
  // The token is already replaced: if signing in fails, still return the new one so it is not lost.
  try {
    return { session: await login(base, body.username, password), token: body.token ?? null, username: body.username }
  } catch (err) {
    if (!body.token) throw err
    return { session: null, token: body.token, username: body.username, loginError: err }
  }
}

export async function login(server, username, password) {
  const session = {
    server: await resolveServer(server),
    username: username.trim(),
    key: SparkMD5.hash(password),
  }
  // Sign-in must be verified online, never accepted from an old offline copy.
  await call(session, '/users/auth', {}, false)
  sessionVersion++
  clearOffline()
  publishShortcuts(null)
  localStorage.setItem(KEY, JSON.stringify(session))
  localStorage.setItem(LAST_SERVER, JSON.stringify(session.server))
  return session
}

// The last saved copy of a GET (the offline cache), for painting before the network answers.
function saved(session, path) {
  try {
    return JSON.parse(localStorage.getItem(`${OFFLINE}${session.username}@${session.server}${path}`))
  } catch {
    return null
  }
}
// Books synced with no title or filename (e.g. KOReader on a binary hash) are hidden
// unless Settings > Show books without metadata is on, remembered on this device, so
// they can be named by hand and then match like any other book.
const SHOW_UNTITLED = 'crosspoint-show-untitled'
export const untitled = (b) => !b.title && !b.filename
export function showUntitled() {
  try {
    return localStorage.getItem(SHOW_UNTITLED) === '1'
  } catch {
    return false
  }
}
export function setShowUntitled(on) {
  try {
    if (on) localStorage.setItem(SHOW_UNTITLED, '1')
    else localStorage.removeItem(SHOW_UNTITLED)
  } catch {
    // this session only
  }
  dispatchEvent(new Event('crosspoint-books-filter'))
}

// A book marked finished reads as 100% wherever the reader left off; the reader's
// real position stays in device_percentage (and on the server, which syncs it back).
const bookList = (r, all = showUntitled()) =>
  r.items
    .filter((b) => all || !untitled(b))
    .map((b) => (b.status === 'finished' ? { ...b, device_percentage: b.percentage, percentage: 1 } : b))

// A credential-free mirror of the data already saved by this app. No requests.
export function syncShortcutsCache(session) {
  if (!supportsShortcuts()) return
  if (session && logoutPending) return
  if (!session) return publishShortcuts(null)
  const prefix = `${OFFLINE}${session.username}@${session.server}`
  const books = saved(session, PROGRESS)
  const all = saved(session, '/api/v1/clippings')
  const allAt = all && Object.hasOwn(all, 'savedAt') ? all.savedAt : read(`${prefix}/api/v1/clippings:saved-at`)
  let clippings = all ? { items: all.items.map((c) => ({ ...c, cachedAt: allAt })) } : null
  // Complete per-book fetches supersede older hub data, including deletions.
  const perPrefix = `${prefix}/api/v1/clippings/`
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(perPrefix) || key.includes('?') || key.endsWith(':saved-at')) continue
    const doc = key.slice(perPrefix.length)
    const per = read(key)
    if (!per) continue
    const at = Object.hasOwn(per, 'savedAt') ? per.savedAt : read(`${key}:saved-at`)
    if (all && (at ?? 0) < (allAt ?? 0)) {
      if (all.truncated || all.items.length >= 5000) {
        // The capped hub cannot establish that omitted passages were deleted.
        const known = new Set(clippings.items.filter((c) => c.document === doc).map((c) => c.id))
        clippings.items.push(...per.items.filter((c) => !known.has(c.id)).map((c) => ({ ...c, document: doc, cachedAt: at })))
      }
      continue
    }
    clippings ??= { items: [] }
    clippings.items = clippings.items.filter((c) => c.document !== doc)
    clippings.items.push(...per.items.map((c) => ({ ...c, document: doc, cachedAt: at })))
  }
  // Allowlist fields rather than exposing server responses or session credentials.
  return publishShortcuts({
    account: JSON.stringify([session.server, session.username]),
    books: books ? {
      savedAt: Object.hasOwn(books, 'savedAt') ? books.savedAt : read(`${prefix}${PROGRESS}:saved-at`),
      items: bookList(books, false).map((b) => ({
        document: b.document, title: b.title || b.filename, author: b.author ?? '',
        status: b.status ?? 'reading', percentage: b.percentage ?? 0, timestamp: b.timestamp,
      })),
    } : null,
    clippings: clippings ? { items: clippings.items.map((c) => ({
      document: c.document, id: c.id, text: c.text ?? '', note: c.note ?? '',
      chapter: c.chapter ?? '', created_at: c.created_at ?? 0, cachedAt: c.cachedAt,
    })) } : null,
  })
}

const goalsPath = () => `/api/v1/account/reading-goals?tz=${new Date().getTimezoneOffset()}`
const GOALS_CACHE = '/api/v1/account/reading-goals'
async function changeReadingGoal(s, year, init) {
  const version = sessionVersion, revision = ++goalsVersion
  const result = await call(s, `/api/v1/account/reading-goals/${year}?tz=${new Date().getTimezoneOffset()}`, init, false)
  if (version !== sessionVersion || revision !== goalsVersion) throw Object.assign(new Error('Reading goals changed while saving'), { stale: true })
  keep(`${OFFLINE}${s.username}@${s.server}${goalsPath()}`, result)
  keep(`${OFFLINE}${s.username}@${s.server}${GOALS_CACHE}`, result)
  window.dispatchEvent(new Event('crosspoint-goals-changed'))
  return result
}

export const cached = {
  cover: (s, doc) => saved(s, `/api/v1/documents/${doc}/cover`)?.url ?? null,
  readingGoals: (s) => saved(s, GOALS_CACHE) ?? saved(s, goalsPath()),
  books: (s) => {
    const r = saved(s, PROGRESS)
    return r ? bookList(r) : null
  },
  summary: (s) => saved(s, '/api/v1/stats/summary'),
  clippings: (s) => saved(s, '/api/v1/clippings')?.items ?? null,
  activity: (s) => saved(s, `/api/v1/stats/activity?tz=${new Date().getTimezoneOffset()}`),
  activityUpdatedAt: (s) => {
    const at = saved(s, `/api/v1/stats/activity?tz=${new Date().getTimezoneOffset()}:saved-at`)
    return Number.isFinite(at) && at > 0 ? at : null
  },
}

export const readerKey = (s, doc) => s
  ? `${OFFLINE}${s.username}@${s.server}/reader/${doc}`
  : `crosspoint-guest-reader:${doc}`

export const api = {
  health: readHealth,
  // The reader format leaves out a clipping's note.
  readerChanges: (s, kind, doc, cursor) => call(s, `/api/v1/${kind}/${doc}?cursor=${cursor}&limit=50${kind === 'clippings' ? '' : '&format=reader'}`, { signal: AbortSignal.timeout(15000) }, false),
  saveReaderItems: (s, kind, doc, items) => call(s, `/api/v1/${kind}/${doc}`, { method: 'PUT', body: JSON.stringify({ items }), signal: AbortSignal.timeout(15000) }),
  saveReadingTime: (s, device_id, items) => call(s, '/api/v1/stats/sessions', { method: 'PUT', body: JSON.stringify({ device_id, items }), signal: AbortSignal.timeout(15000) }),
  readerPositions: (s, doc) => call(s, `/api/v1/progress/${doc}`, { signal: AbortSignal.timeout(10000) }, false),
  savePosition: (s, body) => call(s, '/api/v1/progress', { method: 'PUT', body: JSON.stringify(body), signal: AbortSignal.timeout(10000) }),
  readingGoals: async (s) => {
    const version = sessionVersion, revision = goalsVersion
    const sequence = ++goalReadSequence
    const account = JSON.stringify([s.server, s.username])
    let result
    try { result = await call(s, goalsPath(), {}, true, { store: false, offlineFallback: false }) }
    catch (error) {
      // Targets survive DST/travel. These completion counts remain the last
      // saved snapshot until a successful read in the new timezone.
      const fallback = !error.status && saved(s, GOALS_CACHE)
      if (!fallback) throw error
      if (!error.unreachable) offline.dispatchEvent(new Event('offline'))
      offlineCopies.add(fallback)
      result = fallback
    }
    if (version !== sessionVersion || revision !== goalsVersion) throw Object.assign(new Error('Reading goals changed while loading'), { stale: true })
    // A delayed response must not replace a newer successful account snapshot.
    // Failed reads and offline copies leave pending online refreshes eligible.
    if (!offlineCopies.has(result) && sequence > (latestGoalReads.get(account) ?? 0)) {
      latestGoalReads.set(account, sequence)
      keep(`${OFFLINE}${s.username}@${s.server}${goalsPath()}`, result)
      keep(`${OFFLINE}${s.username}@${s.server}${GOALS_CACHE}`, result)
    }
    return result
  },
  setReadingGoal: (s, year, target) => changeReadingGoal(s, year, { method: 'PUT', body: JSON.stringify({ target }) }),
  removeReadingGoal: (s, year) => changeReadingGoal(s, year, { method: 'DELETE' }),
  crossPaperCounts: (s) => call(s, '/api/v1/account/crosspaper-counts'),
  setCrossPaperCounts: async (s, include_finished) => {
    const result = await call(s, '/api/v1/account/crosspaper-counts', { method: 'PUT', body: JSON.stringify({ include_finished }) }, false)
    goalsVersion++
    window.dispatchEvent(new Event('crosspoint-goals-changed'))
    return result
  },
  // Books a device synced without any metadata are hidden unless showUntitled().
  books: (s) => allProgress(s).then((r) => bookList(r)),
  // The hidden ones, so they can be merged into the book they really are.
  untitledBooks: (s) => allProgress(s).then((r) => r.items.filter(untitled)),
  summary: (s) => call(s, '/api/v1/stats/summary'),
  // tz: minutes behind UTC, so the server buckets pages into local days.
  // Saved activity paints immediately via cached.activity, but a failed refresh
  // must reject so the screen can warn about stale data and retry.
  activity: (s) => call(s, `/api/v1/stats/activity?tz=${new Date().getTimezoneOffset()}`, {}, true, { offlineFallback: false, timestampSaved: true }),
  bookStats: (s, doc) => call(s, `/api/v1/stats/books/${doc}`),
  cover: (s, doc) => call(s, `/api/v1/documents/${doc}/cover`),
  next: (s, doc) => call(s, `/api/v1/documents/${doc}/next`),
  about: (s, doc) => call(s, `/api/v1/documents/${doc}/about`),
  // Adds a book before its first position. The library lists it once it has one, or a status.
  addBook: async (s, book) => {
    await call(s, '/api/v1/documents', { method: 'PUT', body: JSON.stringify({ items: [book] }) })
    return call(s, `/api/v1/documents/${book.document}/info`, { method: 'PUT', body: '{}' }) // Changes nothing, returns the details.
  },
  // CrossPoint OPDS: once turned on, the catalogs are kept on the account and readers browse them all as one catalog at /opds.
  setOpds: (s, enabled) => call(s, '/api/v1/opds', { method: 'PUT', body: JSON.stringify({ enabled }) }),
  opdsSources: (s, withLogins = false) => call(s, `/api/v1/opds/sources${withLogins ? '?auth=1' : ''}`, {}, false),
  saveOpdsSources: (s, sources) => call(s, '/api/v1/opds/sources', { method: 'PUT', body: JSON.stringify({ sources }) }),
  addOpdsSource: (s, source) => call(s, '/api/v1/opds/sources', { method: 'POST', body: JSON.stringify(source) }),
  removeOpdsSource: (s, id) => call(s, `/api/v1/opds/sources/${id}`, { method: 'DELETE' }),
  // CrossPaper: saved pages and RSS feeds, bundled into a daily EPUB.
  // tz closes out past days into their own editions, by the reader's local date.
  crossPaper: (s) => call(s, `/api/v1/newspaper?tz=${new Date().getTimezoneOffset()}`, {}, false),
  refreshCrossPaper: (s) => call(s, '/api/v1/newspaper/refresh', { method: 'POST' }),
  saveArticle: (s, url) => call(s, '/api/v1/newspaper/articles', { method: 'POST', body: JSON.stringify({ url }) }),
  removeArticle: (s, id) => call(s, `/api/v1/newspaper/articles/${id}`, { method: 'DELETE' }),
  addFeed: (s, url) => call(s, '/api/v1/newspaper/feeds', { method: 'POST', body: JSON.stringify({ url }) }),
  removeFeed: (s, id) => call(s, `/api/v1/newspaper/feeds/${id}`, { method: 'DELETE' }),
  crossPaperKagiCategories: (s) => call(s, '/api/v1/newspaper/kagi/categories', {}, false),
  saveCrossPaperKagi: (s, categories) => call(s, `/api/v1/newspaper/kagi?tz=${new Date().getTimezoneOffset()}`, { method: 'PUT', body: JSON.stringify({ categories }) }),
  // An edition as a File, named by the server: today's, or a past one by its YYYY-MM-DD date.
  async crossPaperEpub(s, date = 'today') {
    const res = await http(`${s.server}/api/v1/newspaper/issue/${date}.epub?tz=${new Date().getTimezoneOffset()}`, {
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'x-auth-user': s.username, 'x-auth-key': s.key },
    })
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.message || `Server error ${res.status}`)
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'CrossPaper.epub'
    return new File([await res.blob()], name, { type: 'application/epub+zip' })
  },
  // Reading history as the reader's own session log (JSON Lines), for seeding its on-device stats.
  async readerSessions(s) {
    const res = await http(`${s.server}/api/v1/stats/sessions/export?tz=${new Date().getTimezoneOffset()}`, {
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'x-auth-user': s.username, 'x-auth-key': s.key },
    })
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.message || `Server error ${res.status}`)
    return res.text()
  },
  // Connected services (same endpoints as the web dashboard).
  connectors: (s) => call(s, '/api/v1/connectors'),
  linkConnector: (s, id, credential) => call(s, `/api/v1/connectors/${id}`, { method: 'PUT', body: JSON.stringify({ credential }) }),
  unlinkConnector: (s, id, keepMatches) => call(s, `/api/v1/connectors/${id}${keepMatches ? '?keep_matches=1' : ''}`, { method: 'DELETE' }),
  syncConnector: (s, id) => call(s, `/api/v1/connectors/${id}/sync`, { method: 'POST' }),
  addMicroblogClipping: (s, doc, clippingId) => call(s, `/api/v1/connectors/microblog/clippings/${encodeURIComponent(doc)}/${encodeURIComponent(clippingId)}`, { method: 'POST' }),
  microblogDestinations: (s) => call(s, '/api/v1/connectors/microblog/destinations'),
  setMicroblogDestination: (s, destination) => call(s, '/api/v1/connectors/microblog/destination', { method: 'PUT', body: JSON.stringify({ destination }) }),
  microblogClippingPosts: (s) => call(s, '/api/v1/connectors/microblog/clipping-posts'),
  recreateMicroblogPost: (s, doc, target = 'original') => call(s, `/api/v1/connectors/microblog/clipping-posts/${encodeURIComponent(doc)}/recreate`, { method: 'POST', body: JSON.stringify({ target }) }),
  syncBook: (s, id, doc) => call(s, `/api/v1/connectors/${id}/sync/${doc}`, { method: 'POST' }),
  setConnectorOptions: (s, id, options) => call(s, `/api/v1/connectors/${id}/options`, { method: 'PUT', body: JSON.stringify(options) }),
  beginLink: (s, id) => call(s, `/api/v1/connectors/${id}/link/begin`, { method: 'POST' }),
  // Browser sign-in (OAuth): the server holds PKCE; the app finishes it only when its app link catches the redirect.
  oauthBegin: (s, id, client) => call(s, `/api/v1/connectors/${id}/oauth/begin`, { method: 'POST', body: JSON.stringify({ client }) }),
  setClientId: (s, id, clientId) =>
    call(s, `/api/v1/connectors/${id}/client-id`, { method: 'PUT', body: JSON.stringify({ client_id: clientId }) }),
  removeClientId: (s, id) => call(s, `/api/v1/connectors/${id}/client-id`, { method: 'DELETE' }),
  oauthComplete: (s, id, params) => call(s, `/api/v1/connectors/${id}/oauth/complete`, { method: 'POST', body: JSON.stringify(params) }),
  pollLink: (s, id, deviceCode) =>
    call(s, `/api/v1/connectors/${id}/link/poll`, { method: 'POST', body: JSON.stringify({ device_code: deviceCode }) }),
  // Matches review (which book at the service each synced title maps to).
  async review(s, id) {
    const url = `/api/v1/connectors/${id}/review`
    const first = await call(s, url)
    const books = [...first.books]
    for (let next = first.next, seen = new Set(); next; ) {
      if (seen.has(next)) throw new Error('Server repeated a page cursor')
      seen.add(next)
      const page = await call(s, `${url}?cursor=${encodeURIComponent(next)}`, {}, false)
      books.push(...page.books)
      next = page.next
    }
    return books
  },
  candidates: (s, id) => call(s, `/api/v1/connectors/${id}/candidates`).then((r) => r.books ?? []),
  searchConnector: (s, id, q) => call(s, `/api/v1/connectors/${id}/search?q=${encodeURIComponent(q)}`).then((r) => {
    if (r.error) throw new Error(r.error)
    return r.books ?? []
  }),
  bookMatches: (s, doc) => call(s, `/api/v1/documents/${doc}/matches`).then((r) => r.services),
  // Spotify audiobook position, and "Resume in Spotify" (a user tap; never background sync).
  spotifyPosition: (s, doc) => call(s, `/api/v1/connectors/spotify/position/${doc}`),
  spotifySync: (s, doc) => call(s, `/api/v1/connectors/spotify/sync/${doc}`, { method: 'POST' }),
  spotifyResume: (s, doc) => call(s, `/api/v1/connectors/spotify/resume/${doc}`, { method: 'POST' }),
  // Calibration: the audiobook's tracks, and "my reader is here = this track at this time".
  spotifyTracks: (s, doc) => call(s, `/api/v1/connectors/spotify/tracks/${doc}`),
  setSpotifyAnchor: (s, doc, track, positionMs) =>
    call(s, `/api/v1/connectors/spotify/anchor/${doc}`, { method: 'PUT', body: JSON.stringify({ track, position_ms: positionMs }) }),
  clearSpotifyAnchor: (s, doc) => call(s, `/api/v1/connectors/spotify/anchor/${doc}`, { method: 'DELETE' }),
  // Audiobookshelf calibration: the item's chapters + listening position, and the anchor.
  absTracks: (s, doc) => call(s, `/api/v1/connectors/audiobookshelf/tracks/${doc}`),
  setAbsAnchor: (s, doc, track, positionMs) =>
    call(s, `/api/v1/connectors/audiobookshelf/anchor/${doc}`, { method: 'PUT', body: JSON.stringify({ track, position_ms: positionMs }) }),
  clearAbsAnchor: (s, doc) => call(s, `/api/v1/connectors/audiobookshelf/anchor/${doc}`, { method: 'DELETE' }),
  // pick: a search/candidate row, or null for "don't sync this book".
  setMatch: (s, id, doc, pick) =>
    call(s, `/api/v1/connectors/${id}/matches/${doc}`, {
      method: 'PUT',
      body: JSON.stringify(pick ? { external_id: pick.externalId, external_edition: pick.edition ?? null, title: pick.title, author: pick.author } : { external_id: null }),
    }),
  // Undo "don't sync this book".
  clearMatch: (s, id, doc) => call(s, `/api/v1/connectors/${id}/matches/${doc}`, { method: 'DELETE' }),
  // Days without progress before a book auto-pauses: { days } (0 = never).
  autoPause: (s) => call(s, '/api/v1/account/auto-pause'),
  setAutoPause: (s, days) => call(s, '/api/v1/account/auto-pause', { method: 'PUT', body: JSON.stringify({ days }) }),
  // Public reading profile: { slug (null = off), display_name (null = username) }.
  profile: (s) => call(s, '/api/v1/profile'),
  setProfile: (s, enabled) => call(s, '/api/v1/profile', { method: 'PUT', body: JSON.stringify({ enabled }) }),
  setDisplayName: (s, display_name) => call(s, '/api/v1/profile', { method: 'PUT', body: JSON.stringify({ display_name }) }),
  // Archives must be fetched online and never stored in the offline cache.
  exportAccount: (s) => call(s, '/api/v1/account/export', {}, false),
  async importHistory(s, file, timezone, choices) {
    const body = new FormData()
    body.append('file', file)
    body.append('timezone', timezone)
    if (choices) body.append('choices', JSON.stringify(choices))
    const result = await call(s, `/api/v1/account/import/history${choices ? '' : '?preview=1'}`, { method: 'POST', body }, false)
    if (choices) {
      sessionVersion++
      clearOffline()
    }
    return result
  },
  async importAccount(s, archive, mode) {
    const result = await call(s, '/api/v1/account/import', { method: 'POST', body: JSON.stringify({ archive, mode }) }, false)
    sessionVersion++
    clearOffline()
    return result
  },
  // The sync account itself.
  recoveryToken: (s) => call(s, '/api/v1/account/recovery-token', {}, false),
  newRecoveryToken: (s) => call(s, '/api/v1/account/recovery-token', { method: 'POST' }, false),
  changePassword: (s, password) => call(s, '/api/v1/account/password', { method: 'POST', body: JSON.stringify({ key: SparkMD5.hash(password) }) }),
  async clearData(s) {
    const version = sessionVersion
    const result = await call(s, '/api/v1/account/data', { method: 'DELETE' })
    if (version === sessionVersion) {
      sessionVersion++ // Older in-flight reads must not restore pre-clear data.
      clearOffline(s, true)
      await publishShortcuts(null) // Settings reloads as soon as this resolves.
    }
    return result
  },
  deleteAccount: async (s) => {
    const result = await call(s, '/api/v1/account', { method: 'DELETE' })
    clearOffline(s, true)
    return result
  },
  async removeBook(s, doc) {
    const version = sessionVersion
    const result = await call(s, `/api/v1/progress/${doc}`, { method: 'DELETE' })
    if (version === sessionVersion) {
      readingVersion++
      removeCachedBook(s, doc)
      const root = readerKey(s, doc)
      const place = read(root)
      // `removed` keeps the place off the server until the book is opened again.
      if (place?.timestamp) {
        try { localStorage.setItem(root, JSON.stringify({ ...place, pending: true, removed: true })) } catch { /* Keep the place even if storage is full. */ }
      }
      localStorage.removeItem(root + ':clippings') // Deleted with the book, as on the server.
      const marks = read(root + ':bookmarks')
      if (Array.isArray(marks) && marks.length) {
        try { localStorage.setItem(root + ':bookmarks', JSON.stringify(marks.map(item => ({ ...item, pending: true })))) } catch { /* Keep the marks. */ }
      }
      await syncShortcutsCache(s)?.catch(() => {})
    }
    return result
  },
  // Manual reading dates: { start_date, finished_date } as 'YYYY-MM-DD', null clears, omitted = unchanged.
  setDates: (s, doc, dates) => editBook(s, doc, 'dates', dates),
  setInfo: (s, doc, patch) => editBook(s, doc, 'info', patch),
  coverCandidates: (s, doc, q) => call(s, `/api/v1/documents/${doc}/cover/candidates${q ? `?q=${encodeURIComponent(q)}` : ''}`).then((r) => r.items),
  // `document` becomes an alias of `into`: its progress, clippings and stats move there.
  async merge(s, document, into, stats = true) {
    const version = sessionVersion
    const source = readerKey(s, document)
    const target = readerKey(s, into)
    if (read(source)?.pending) throw Error('Sync your reading position in the source book before merging.')
    if (!stats && read(source + ':time')?.length) {
      if (!localStorage.getItem('crosspoint-reader-id')) throw Error('Sync your reading time in the source book before merging.')
      const { syncTime } = await import('./epub/annotations.js')
      await syncTime({ key: source, session: s })
      if (read(source + ':time')?.length) throw Error('Sync your reading time in the source book before merging.')
    }
    const result = await call(s, '/api/v1/documents/merge', { method: 'POST', body: JSON.stringify({ document, into, stats }) })
    if (version === sessionVersion) {
      readingVersion++
      invalidateClippingCaches(s, [document, into])
      for (const suffix of [':bookmarks', ':clippings', ':time']) {
        if (suffix === ':time' && !stats) continue
        const items = read(source + suffix)
        if (!items?.length) continue
        const id = item => item.id ?? item.session_id
        // An unsynced edit or deletion in the source wins over the target's copy of the same mark.
        const edited = new Set(items.filter(item => item.pending).map(id))
        const existing = (read(target + suffix) || []).filter(item => !edited.has(id(item)))
        const ids = new Set(existing.map(id))
        const additions = items.filter(item => !ids.has(id(item)))
        const moved = suffix === ':time' ? additions.map(item => ({ ...item, document: into })) : additions
        if (keep(target + suffix, [...existing, ...moved])) localStorage.removeItem(source + suffix)
      }
      removeCachedBook(s, document)
      // The server selects furthest progress and assigns a new Last Sync.
      // Its merge response lacks those values; fetch before exposing the target.
      removeCachedBook(s, into)
      await syncShortcutsCache(s)?.catch(() => {})
    }
    return result
  },
  unmerge: (s, alias) => call(s, `/api/v1/documents/merge/${alias}`, { method: 'DELETE' }),
  // Every clipping across books; older servers without /clippings get fetched book by book.
  async allClippings(s, books) {
    const version = sessionVersion
    const reading = readingVersion
    const sequence = ++clippingReadSequence
    try {
      const data = await call(s, '/api/v1/clippings', {}, true, { store: false })
      assertReadingVersion(version, reading)
      finishClippingRead(version, sequence, undefined, !offlineCopies.has(data))
      if (version === sessionVersion) {
        cacheClippingsHub(s, data)
        syncShortcutsCache(s)
      }
      return data.items
    } catch (e) {
      if (version !== sessionVersion || e.status !== 404) throw e
      assertReadingVersion(version, reading)
      const per = await Promise.all(books.map(async (b) => ({ document: b.document, ...await readClippings(s, b.document) })))
      assertReadingVersion(version, reading)
      const fresh = per.every((result) => !result.fromCache)
      finishClippingRead(version, sequence, undefined, fresh)
      if (!fresh) {
        for (const result of per) {
          if (!result.fromCache) finishClippingRead(version, sequence, result.document, true)
        }
      }
      if (version === sessionVersion) {
        if (!per.length) cacheClippingsHub(s, { items: [] })
        for (const result of per) cacheClippings(s, result.document, result)
        syncShortcutsCache(s)
      }
      return per.flatMap((result) => result.items.map((c) => ({ ...c, document: result.document })))
        .sort((a, b) => b.created_at - a.created_at)
    }
  },
  async deleteClipping(s, doc, id) {
    const version = sessionVersion
    const result = await call(s, `/api/v1/clippings/${doc}`, { method: 'PUT', body: JSON.stringify({ items: [{ id, deleted: 1 }] }) })
    if (version === sessionVersion) {
      readingVersion++ // Reads begun before this deletion cannot restore it.
      removeCachedClipping(s, doc, id)
      // Native publication already logs failures; the server deletion succeeded.
      await syncShortcutsCache(s)?.catch(() => {})
    }
    return result
  },
  async saveClippingNote(s, doc, id, note, revision) {
    const version = sessionVersion
    const result = await call(s, `/api/v1/clippings/${encodeURIComponent(doc)}/${encodeURIComponent(id)}`, {
      method: 'PATCH', body: JSON.stringify({ note, revision }),
    })
    if (version === sessionVersion) {
      readingVersion++
      patchCachedClippingNote(s, doc, id, result)
      await syncShortcutsCache(s)?.catch(() => {})
    }
    return result
  },
  setStatus: (s, doc, status) => editBook(s, doc, 'status', { status }),
  setRating: (s, doc, rating) => editBook(s, doc, 'rating', { rating }),
  async clippings(s, doc, { syncShortcuts = true, requireOnline = false } = {}) {
    const version = sessionVersion
    const reading = readingVersion
    const sequence = ++clippingReadSequence
    const result = await readClippings(s, doc, requireOnline)
    assertReadingVersion(version, reading)
    finishClippingRead(version, sequence, doc, !result.fromCache)
    if (version === sessionVersion) {
      cacheClippings(s, doc, result)
      if (syncShortcuts) syncShortcutsCache(s)
    }
    return result.items
  },
}
