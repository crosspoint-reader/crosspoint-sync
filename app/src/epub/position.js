import SparkMD5 from 'spark-md5'
import { api, readerKey, loadSession, cacheSavedPosition } from '../api.js'
import { uuid } from '../ids.js'

const normalize = value => value?.trim().normalize().toLowerCase() || ''
// The document a file gets in your account once you read it.
export const fileDocument = name => SparkMD5.hash(name)
export function matchBook(books, { name, title, author }) {
  const id = fileDocument(name)
  const exact = books.filter(b => b.filename === name || b.document === id)
  if (exact.length) return exact.length === 1 ? exact[0] : null
  // A book without an author matches only a file without one.
  if (!normalize(title)) return null
  const matches = books.filter(b => normalize(b.title) === normalize(title) && normalize(b.author) === normalize(author))
  return matches.length === 1 ? matches[0] : null
}

export function readerState(session, filename, book, library, documentId) {
  const { title, authors, language } = book
  const match = documentId ? library.find(b => b.document === documentId) : matchBook(library, { name: filename, title, author: authors })
  const document = documentId || match?.document || fileDocument(filename)
  const key = readerKey(session, document)
  const metadata = match || documentId ? undefined : { filename, title, authors, language }
  const fallback = match && !match.history_only && Number.isFinite(match.percentage) ? {
    progress: match.progress, percentage: match.device_percentage ?? match.percentage, timestamp: match.timestamp,
  } : null
  return { key, session, document, metadata, fallback }
}

export function savedPlace(key) {
  return JSON.parse(localStorage.getItem(key))
}

// Which save of which device a place came from.
export const origin = place => place?.device_id && `${place.device_id}:${place.timestamp}`

// An unresolved tie, an offline edit or a backwards jump needs a choice.
export function reconcile(local, remote, deviceId) {
  if (!remote) return local?.pending && local.timestamp ? 'push' : 'keep'
  if (!local) return 'pull'
  if (local.pending && !local.timestamp) return 'choose'
  if (remote.progress === local.progress && remote.percentage === local.percentage) return 'pull'
  // Reading on from the other device's place is no conflict with it, even if its percentage is counted differently.
  if (local.pending && local.from && local.from === origin(remote)) return 'push'
  if (local.pending && remote.device_id !== deviceId && remote.percentage > local.percentage) return 'choose'
  if (remote.device_id === deviceId && local.pending && remote.timestamp <= local.timestamp) return 'push'
  if (remote.timestamp && local.timestamp && remote.timestamp < local.timestamp) {
    return local.pending ? 'push' : 'keep'
  }
  if (!remote.timestamp || !local.timestamp || remote.timestamp === local.timestamp || local.pending ||
      remote.percentage < local.percentage) return 'choose'
  return 'pull'
}

export function activeSession(session) {
  const account = loadSession()
  return account?.username === session.username && account.server === session.server && account.key === session.key
}

const running = new Map()
export function syncPlace(state, override) {
  const { key, session, document, metadata } = state
  // A late response must never acknowledge another page turn, even across remounts.
  const job = running.get(key)?.catch(() => {}) ?? Promise.resolve()
  const next = job.then(async () => {
    if (!activeSession(session)) return
    const before = localStorage.getItem(key)
    const local = JSON.parse(before) ?? state.fallback
    let device_id = localStorage.getItem('crosspoint-reader-id')
    if (!device_id) {
      device_id = uuid()
      localStorage.setItem('crosspoint-reader-id', device_id)
    }
    const { devices } = await api.readerPositions(session, document)
    if (!activeSession(session) || localStorage.getItem(key) !== before) return
    if (!Array.isArray(devices)) throw Error('Invalid reading positions.')
    const [remote] = devices
    if (remote && (typeof remote.progress !== 'string' || !Number.isFinite(remote.percentage) || remote.percentage < 0 || remote.percentage > 1)) throw Error('Invalid reading position.')
    const action = override && local?.pending && JSON.stringify(remote) === JSON.stringify(override)
      ? 'push' : reconcile(local, remote, device_id)
    if (action === 'choose') return { conflict: remote }
    if (action === 'pull') {
      localStorage.setItem(key, JSON.stringify({ progress: remote.progress, percentage: remote.percentage, timestamp: remote.timestamp, device_id: remote.device_id }))
      return { position: remote }
    }
    if (action === 'push') {
      const { progress, percentage, timestamp } = local
      const response = await api.savePosition(session, { document, device_id, device: 'CrossPoint Sync', metadata, progress, percentage, timestamp })
      if (!activeSession(session) || localStorage.getItem(key) !== before) return
      if (response.document !== document || !response.timestamp) throw Error('Position was not acknowledged.')
      localStorage.setItem(key, JSON.stringify({ progress, percentage, timestamp: response.timestamp }))
      const position = { document, progress, percentage, timestamp: response.timestamp, device: 'CrossPoint Sync', device_id }
      cacheSavedPosition(session, position)
      window.dispatchEvent(new CustomEvent('crosspoint-position-saved', { detail: { ...position, server: session.server, username: session.username } }))
    }
    return {}
  }).finally(() => { if (running.get(key) === next) running.delete(key) })
  running.set(key, next)
  return next
}

// Retry closed books too, without storing credentials or uploading an untouched cover.
export async function retryPositions(session) {
  const prefix = readerKey(session, '')
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix) || running.has(key)) continue
    const document = key.slice(prefix.length)
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(document)) continue
    const record = savedPlace(key)
    if (record?.pending && !record.removed) await syncPlace({ key, session, document, metadata: record.metadata })
  }
}
