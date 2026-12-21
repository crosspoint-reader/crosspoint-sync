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

export async function bookmarkId(xpath) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(xpath))
  return [...new Uint8Array(digest, 0, 8)].map(b => b.toString(16).padStart(2, '0')).join('')
}

export function sourceOffset(chapter, node, offset) {
  const entry = chapter.nodes.find(n => n.node === node)
  return entry && entry.visible + Array.from(node.data.slice(0, offset)).length
}

export function textPoint(chapter, offset) {
  if (offset == null) return
  const entry = chapter.nodes.findLast(n => n.visible <= offset)
  if (!entry) return
  const raw = Array.from(entry.node.data)
  if (offset - entry.visible > raw.length) return
  return { node: entry.node, offset: raw.slice(0, offset - entry.visible).join('').length }
}

export function selectionIn(chapter, index, title, selection) {
  if (!selection.rangeCount || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  // Selecting a whole paragraph can give element boundaries instead of text nodes.
  const first = range.startContainer.nodeType === 3 ? range.startContainer : chapter.nodes.find(n => range.intersectsNode(n.node))?.node
  const last = range.endContainer.nodeType === 3 ? range.endContainer : chapter.nodes.findLast(n => range.intersectsNode(n.node))?.node
  if (!first || !last) return
  const start_offset = sourceOffset(chapter, first, first === range.startContainer ? range.startOffset : 0)
  const end_offset = sourceOffset(chapter, last, last === range.endContainer ? range.endOffset : last.length)
  if (start_offset == null || end_offset == null || end_offset <= start_offset) return
  const text = range.toString().trim()
  if (!text) return
  return { text, spine: index, chapter: title, start_offset, end_offset, words: text.split(/\s+/).length }
}

export function highlight(chapter, index, clippings, focus) {
  if (!CSS.highlights) return
  const passages = new Highlight()
  const words = new Highlight()
  for (const clip of clippings) {
    if (clip.deleted || clip.spine !== index) continue
    const a = textPoint(chapter, clip.start_offset)
    const b = textPoint(chapter, clip.end_offset)
    if (!a || !b) continue
    const range = document.createRange()
    range.setStart(a.node, a.offset)
    range.setEnd(b.node, b.offset)
    passages.add(range)
  }
  if (focus) for (const { node } of chapter.nodes) {
    for (const word of node.data.matchAll(/[\p{L}\p{M}]+/gu)) {
      const range = document.createRange()
      range.setStart(node, word.index)
      range.setEnd(node, word.index + Math.ceil(word[0].length / 2))
      words.add(range)
    }
  }
  CSS.highlights.set('clippings', passages)
  CSS.highlights.set('focus-reading', words)
}

export function bookmarkSummary(chapter, place) {
  const point = locate(chapter, place.progress)
  return point ? { summary: point.node.data.slice(point.offset, point.offset + 140), vo: sourceOffset(chapter, point.node, point.offset) } : {}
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
  const merged = new Map(local.map(item => [item.id, item]))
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
    const batch = items.slice(i, i + 20)
    const result = await api.saveReadingTime(state.session, device, batch)
    const ids = new Set(result.accepted_session_ids)
    if (activeSession(state.session) && localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(marks(key).filter(item => !ids.has(item.session_id))))
    if (!batch.every(item => ids.has(item.session_id))) throw Error('Reading time is waiting to sync.')
  }
}

export function kindleEntry(book, clip) {
  const date = new Date(clip.created_at * 1000).toLocaleString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })
  const title = book.authors ? book.title + ' (' + book.authors + ')' : book.title
  const page = (clip.start_page ?? 0) + 1
  const chapter = clip.chapter ? ' | ' + clip.chapter : ''
  return `${title}\n- Your Highlight on Page ${page}${chapter} | Added on ${date}\n\n${clip.text}\n==========\n`
}
