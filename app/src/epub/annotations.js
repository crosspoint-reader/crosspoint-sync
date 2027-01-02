import { api } from '../api.js'
import { sha256 } from '../ids.js'
import { activeSession } from './position.js'
import { locate } from './read.js'
import { t } from '../i18n.js'

export function marks(key) {
  return JSON.parse(localStorage.getItem(key) || '[]')
}

export function editMark(key, item) {
  const next = marks(key).filter(m => m.id !== item.id)
  next.push({ ...item, pending: true })
  localStorage.setItem(key, JSON.stringify(next))
}

export const itemId = source => sha256(source).slice(0, 16)

export function bookmarkSummary(chapter, place) {
  const point = locate(chapter, place.progress)
  const entry = point && chapter.nodes.find(n => n.node === point.node)
  return point ? { summary: point.node.data.slice(point.offset, point.offset + 140), vo: entry && entry.visible + Array.from(point.node.data.slice(0, point.offset)).length } : {}
}

// One at a time, so an older edit never reaches the server after a newer one.
const last = {}
export const syncMarks = (state, kind) => last[kind] = Promise.resolve(last[kind]).catch(() => {}).then(() => sync(state, kind))

async function sync(state, kind) {
  const { session, document } = state
  const key = state.key + ':' + kind
  let before = localStorage.getItem(key)
  let local = marks(key)
  const pending = local.filter(m => m.pending)
  let page = await api.readerChanges(session, kind, document, 0)
  if (page.sync_version !== 2) throw Error(t('reading.sync.updateServer.' + kind))
  for (let i = 0; i < pending.length; i += 10) {
    if (!activeSession(session) || localStorage.getItem(key) !== before) return
    const batch = pending.slice(i, i + 10)
    const response = await api.saveReaderItems(session, kind, document, batch)
    if (response.accepted !== batch.length) throw Error(t('reading.sync.incomplete.' + kind))
    // Not sent again if the next request fails: another device may have changed it by then.
    if (!activeSession(session) || localStorage.getItem(key) !== before) return
    // The server may still keep another device's note, so this one stays as a draft until the list shows it.
    local = local.map(m => batch.includes(m) ? { ...m, pending: undefined, draft: m.note || undefined } : m)
    localStorage.setItem(key, before = JSON.stringify(local))
  }
  if (pending.length) page = await api.readerChanges(session, kind, document, 0)
  // The server lists all clippings, so one it no longer has was removed with its book.
  const merged = new Map((kind === 'clippings' ? pending : local).map(item => [item.id, item]))
  const drafts = new Map(local.map(m => [m.id, m.draft]))
  let cursor = 0
  for (;;) {
    for (const item of page.items) {
      if (item.deleted) merged.delete(item.id)
      else merged.set(item.id, drafts.get(item.id) && drafts.get(item.id) !== item.note ? { ...item, draft: drafts.get(item.id) } : item)
    }
    if (!page.more) break
    if (!(page.cursor > cursor)) throw Error(t('reading.sync.loadFailed.' + kind))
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
    if (!batch.every(item => ids.has(item.session_id))) throw Error(t('reading.sync.timeWaiting'))
  }
}
