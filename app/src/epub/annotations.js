import { api } from '../api.js'
import { activeSession } from './position.js'
import { locate } from './read.js'

export function marks(key) {
  return JSON.parse(localStorage.getItem(key) || '[]')
}

export function editMark(key, item) {
  const next = marks(key).filter(m => m.id !== item.id)
  next.push({ ...item, pending: true })
  localStorage.setItem(key, JSON.stringify(next))
}

export async function itemId(source) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))
  return [...new Uint8Array(digest, 0, 8)].map(b => b.toString(16).padStart(2, '0')).join('')
}

export function bookmarkSummary(chapter, place) {
  const point = locate(chapter, place.progress)
  const entry = point && chapter.nodes.find(n => n.node === point.node)
  return point ? { summary: point.node.data.slice(point.offset, point.offset + 140), vo: entry && entry.visible + Array.from(point.node.data.slice(0, point.offset)).length } : {}
}

export async function syncMarks(state, kind) {
  const { session, document } = state
  const key = state.key + ':' + kind
  const before = localStorage.getItem(key)
  const local = marks(key)
  const pending = local.filter(m => m.pending)
  let page = await api.readerChanges(session, kind, document, 0)
  if (page.sync_version !== 2) throw Error('Update the server to sync ' + kind + '.')
  for (let i = 0; i < pending.length; i += 10) {
    if (!activeSession(session) || localStorage.getItem(key) !== before) return
    const batch = pending.slice(i, i + 10)
    const response = await api.saveReaderItems(session, kind, document, batch)
    if (response.accepted !== batch.length) throw Error('Could not sync all ' + kind + '.')
  }
  if (pending.length) page = await api.readerChanges(session, kind, document, 0)
  // The server lists all clippings, so one it no longer has was removed with its book.
  const merged = new Map((kind === 'clippings' ? pending : local).map(item => [item.id, item]))
  let cursor = 0
  for (;;) {
    for (const item of page.items) {
      if (item.deleted) merged.delete(item.id)
      else merged.set(item.id, item)
    }
    if (!page.more) break
    if (!(page.cursor > cursor)) throw Error('Could not load ' + kind + '.')
    cursor = page.cursor
    page = await api.readerChanges(session, kind, document, cursor)
  }
  if (activeSession(session) && localStorage.getItem(key) === before && (before || merged.size)) localStorage.setItem(key, JSON.stringify([...merged.values()]))
}

export async function syncTime(state) {
  const key = state.key + ':time'
  const items = marks(key)
  const device = localStorage.getItem('crosspoint-reader-id')
  for (let i = 0; i < items.length && device; i += 20) {
    if (!activeSession(state.session)) return
    const batch = items.slice(i, i + 20)
    const result = await api.saveReadingTime(state.session, device, batch)
    const ids = new Set(result.accepted_session_ids)
    if (activeSession(state.session) && localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(marks(key).filter(item => !ids.has(item.session_id))))
    if (ids.size && activeSession(state.session)) window.dispatchEvent(new CustomEvent('crosspoint-reading-time-saved', {
      detail: { server: state.session.server, username: state.session.username },
    }))
    if (!batch.every(item => ids.has(item.session_id))) throw Error('Reading time is waiting to sync.')
  }
}
