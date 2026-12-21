import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { ArrowLeft, Bookmark, ChevronLeft, ChevronRight, List, Menu, RefreshCw, Type, X } from 'lucide-react'
import { cached } from '../api.js'
import { readImport } from '../importQueue.js'
import { useSheet } from '../tabbar.js'
import { anchor, openEpub, spine } from './read.js'
import { readerState, savedPlace } from './position.js'
import { usePosition } from './usePosition.js'
import { metrics, restore, visiblePlace } from './layout.js'
import { bookmarkId, bookmarkSummary, editMark, highlight, kindleEntry, marks, selectionIn, syncMarks, syncTime, textPoint } from './annotations.js'
import { preferenceKey, preferences, typography, useFonts } from './preferences.jsx'
import { useDisplay, useReadingTime } from './platform.js'
import Panels from './Panels.jsx'
import './reader.css'

export default function Reader({ session, file, onClose }) {
  useSheet()
  const dialog = useRef(null)
  const [book, setBook] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    const modal = dialog.current
    modal.showModal()
    async function open() {
      const data = file instanceof File ? await file.arrayBuffer() : file.id ? await (await readImport(file)).arrayBuffer() : await invoke('read_download', { name: file.name })
      const epub = await openEpub(data)
      const state = readerState(session, file.name, epub, session ? cached.books(session) ?? [] : [], file.document)
      if (live) setBook({ ...epub, title: epub.title || file.name, state, initial: savedPlace(state.key) ?? state.fallback })
    }
    open().catch(e => { if (live) setError(e.message || String(e)) })
    return () => { live = false; modal.close() }
  }, [file.id, file.name, file.document, session])
  return <dialog ref={dialog} role="dialog" aria-label="EPUB reader" onCancel={onClose} className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none bg-stone-50 reader-safe text-stone-900 open:flex open:flex-col">
    {!book && <header className="mx-auto flex w-full max-w-2xl items-center gap-3 border-b border-stone-200 px-4 py-1">
      <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{book?.title || file.name}</h2>
      <button aria-label="Close reader" onClick={onClose} className="grid size-11 place-items-center"><X className="size-5" /></button>
    </header>}
    {error ? <p role="alert" className="p-5 text-red-700">{error}</p> : book ? <Pages book={book} close={onClose} /> : <p role="status" className="p-5">Opening book…</p>}
  </dialog>
}

const icon = 'grid size-11 shrink-0 place-items-center rounded-full active:bg-stone-200 disabled:opacity-50'
const activeItems = key => marks(key).filter(item => !item.deleted)

function Pages({ book, close }) {
  const { state, initial, chapters, toc } = book
  const total = chapters.length
  const view = useRef(null)
  const current = useRef(null)
  const lastOffset = useRef(0)
  const history = useRef([])
  const touch = useRef(null)
  const turns = useRef(0)
  const active = useRef(false)
  const [prefs, setPrefs] = useState(preferences)
  const [panel, setPanel] = useState('')
  const [controls, setControls] = useState(true)
  const [selection, setSelection] = useState(null)
  const [error, warn] = useState('')
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState({ page: 1, pages: 1 })
  const [target, setTarget] = useState(() => ({ index: spine(initial, total), position: initial }))
  const clipSetting = 'crosspoint-reader-sync-clips:' + JSON.stringify([state.session?.server, state.session?.username])
  const [append, setAppend] = useState(() => localStorage.getItem(state.key + ':append') === '1')
  const [syncClips, setSyncClips] = useState(() => localStorage.getItem(clipSetting) === '1')
  const [bookmarks, setBookmarks] = useState(() => activeItems(state.key + ':bookmarks'))
  const [clips, setClips] = useState(() => activeItems(state.key + ':clippings'))
  const [syncMessage, setSyncMessage] = useState('')
  const { place, fraction, status, conflict, resolve, sync, save } = usePosition(book, setTarget, warn)
  const fonts = useFonts(prefs.family, warn)
  const { battery, clock } = useDisplay(prefs, !panel)
  const { index } = target
  const title = toc.findLast(item => item.index <= index)?.label || 'Chapter ' + (index + 1)
  const marked = bookmarks.find(b => b.xpath === page.progress)
  active.current = !panel && !loading && !!current.current && !conflict
  useReadingTime(state, active)
  useEffect(() => { window.dispatchEvent(new Event('reader-active')) }, [panel, loading, conflict])

  function updatePage(moved = false) {
    const box = view.current
    const chapter = current.current
    if (!chapter) return
    const info = metrics(box)
    lastOffset.current = info.offset
    const position = visiblePlace(box, chapter, index, total)
    setPage({ ...info, ...position })
    if (moved) save(position)
  }

  useEffect(() => {
    let live = true
    const box = view.current
    setLoading(true)
    warn('')
    const position = target.position
    book.chapter(index, prefs).then(async chapter => {
      if (!live) return chapter.dispose()
      current.current = chapter
      box.style.setProperty('--page-height', box.clientHeight + 'px')
      box.replaceChildren(chapter.content)
      box.getBoundingClientRect()
      await document.fonts.ready
      if (!live) return
      chapter.readable = chapter.nodes.filter(entry => !entry.node.parentElement.closest('[style*="display: none"]'))
      let location = position
      const point = textPoint(chapter, target.start_offset)
      if (point) {
        const entry = chapter.nodes.find(n => n.node === point.node)
        location = { progress: anchor(entry, point.offset) }
      }
      restore(box, chapter, index, total, location, target.fragment)
      if (target.backward) {
        box.scrollTop = box.scrollHeight
        box.scrollLeft = box.scrollWidth
      }
      updatePage(target.moved)
      setLoading(false)
    }).catch(e => { if (live) { warn(e.message); setLoading(false) } })
    return () => {
      live = false
      current.current?.dispose()
      current.current = null
      box.replaceChildren()
    }
  }, [book, target])

  useEffect(() => {
    if (!loading && current.current) highlight(current.current, index, clips, prefs.focus)
    return () => {
      CSS.highlights?.delete('clippings')
      CSS.highlights?.delete('focus-reading')
    }
  }, [loading, clips, prefs.focus, target])

  useEffect(() => {
    const box = view.current
    const observer = new ResizeObserver(() => {
      if (!current.current?.readable || loading) return
      box.style.setProperty('--page-height', box.clientHeight + 'px')
      restore(box, current.current, index, total, place.current ?? target.position)
      updatePage()
    })
    observer.observe(box)
    return () => observer.disconnect()
  }, [loading, target])

  function go(item, remember = true) {
    if (conflict) { setPanel(''); return }
    if (remember && current.current?.readable) history.current.push({ index, position: visiblePlace(view.current, current.current, index, total) })
    if (item.xpath) {
      const position = { progress: item.xpath, percentage: item.percentage }
      item = { index: spine(position, total), position }
    }
    const next = item.index ?? item.spine
    if (!Number.isInteger(next) || next < 0 || next >= total) return warn('This passage is missing from this edition.')
    setTarget({ ...item, index: next, moved: true })
    setPanel('')
    setSelection(null)
  }

  function turn(direction) {
    if (panel || loading || document.hidden || conflict || selection) return
    const box = view.current
    const { paged, offset, size } = metrics(box)
    if (prefs.refresh && ++turns.current % prefs.refresh === 0 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      box.animate([{ opacity: 0.3 }, { opacity: 1 }], 100)
    }
    if (paged) box.scrollLeft = (Math.round(offset / size) + direction) * size
    else box.scrollTop += direction * Math.max(1, size - prefs.size * 2)
    if (Math.abs(metrics(box).offset - offset) > 1) return updatePage(true)
    const next = index + direction
    if (next >= 0 && next < total) go({ index: next, backward: direction < 0 }, false)
    else if (next === total && current.current) {
      save({ progress: page.progress, percentage: 1 })
      setPrefs(p => ({ ...p, auto: 0 }))
    }
  }

  function back() {
    if (panel) { setSelection(null); setPanel('') }
    else if (history.current.length) go(history.current.pop(), false)
    else close()
  }

  useEffect(() => {
    const key = e => {
      if (e.detail === 'back' || e.key === 'Escape') { e.preventDefault(); return back() }
      if (panel || e.target.closest?.('input,select,textarea')) return
      const side = prefs.keys.split(' / ')[e.detail === 'up' ? 0 : 1]
      if (e.type === 'reader-key') turn(side === 'Next' ? 1 : -1)
      else if (['ArrowLeft', 'PageUp', 'ArrowRight', 'PageDown'].includes(e.key)) {
        e.preventDefault()
        turn(e.key === 'ArrowLeft' || e.key === 'PageUp' ? -1 : 1)
      }
    }
    window.addEventListener('reader-key', key)
    window.addEventListener('keydown', key)
    return () => { window.removeEventListener('reader-key', key); window.removeEventListener('keydown', key) }
  })

  useEffect(() => {
    if (!prefs.auto || panel || loading || conflict || selection) return
    const timer = setTimeout(() => turn(1), 60000 / prefs.auto)
    return () => clearTimeout(timer)
  }, [prefs.auto, panel, loading, page, conflict, selection])

  function tap(e) {
    const link = e.target.closest('a')
    if (link) { e.preventDefault(); return go(current.current.links[link.dataset.link]) }
    if (!window.getSelection().isCollapsed || touch.current?.swiped) return
    const rect = view.current.getBoundingClientRect()
    const x = (e.clientX - rect.left) / rect.width
    if (x > 1/3 && x < 2/3 && prefs.menu === 'Tap center') return setControls(!controls)
    if (!prefs.touch) return
    const next = (x > 0.5) !== [prefs.next, prefs.previous].includes('Inverted tap')
    if (['Tap and swipe', 'Tap only', 'Inverted tap'].includes(next ? prefs.next : prefs.previous)) turn(next ? 1 : -1)
  }

  function swipe(e) {
    const start = touch.current
    if (!start || !window.getSelection().isCollapsed) return
    const dx = e.changedTouches[0].clientX - start.x
    const dy = e.changedTouches[0].clientY - start.y
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 48) return
    start.swiped = true
    if (Math.abs(dx) > Math.abs(dy) * 1.5) {
      const gesture = dx < 0 ? prefs.next : prefs.previous
      if (prefs.touch && ['Tap and swipe', 'Swipe only'].includes(gesture)) turn(dx < 0 ? 1 : -1)
    } else if (dy < 0 && prefs.menu === 'Swipe up' && start.y > innerHeight * 0.7) setControls(!controls)
    else if (prefs.continuous && ((dy < 0 && start.bottom) || (dy > 0 && start.top))) turn(dy < 0 ? 1 : -1)
  }

  function change(next) {
    const { auto, ...saved } = next
    localStorage.setItem(preferenceKey, JSON.stringify(saved))
    setPrefs(next)
    setTarget({ index, position: place.current || target.position })
  }

  async function exchange(kind) {
    await syncMarks(state, kind)
    const items = activeItems(state.key + ':' + kind)
    if (kind === 'bookmarks') setBookmarks(items)
    else setClips(items)
  }

  async function manual() {
    setSyncMessage('')
    window.dispatchEvent(new Event('reader-time-flush'))
    await sync()
    try {
      await exchange('bookmarks')
      await syncTime(state)
      if (syncClips) await exchange('clippings')
    } catch (e) { setSyncMessage('Extra data could not sync. ' + e.message) }
  }

  useEffect(() => {
    if (syncClips && state.session) exchange('clippings').catch(() => warn('Highlights could not sync. Try Sync now.'))
  }, [syncClips])

  function edit(kind, item) {
    try {
      const key = state.key + ':' + kind
      editMark(key, item)
      if (kind === 'bookmarks') setBookmarks(activeItems(key))
      else {
        setClips(activeItems(key))
        if (state.session && syncClips) exchange(kind).catch(() => warn('Highlights are waiting to sync.'))
      }
    } catch { warn('Could not save. Check available storage.') }
  }

  async function bookmark() {
    if (marked) return edit('bookmarks', { id: marked.id, deleted: 1 })
    const xpath = page.progress
    if (!xpath || xpath.length > 512) return warn('This passage cannot be bookmarked.')
    const summary = bookmarkSummary(current.current, page)
    edit('bookmarks', { id: await bookmarkId(xpath), xpath, percentage: page.percentage, si: index, ...summary })
  }

  useEffect(() => {
    function select() {
      if (!current.current || panel) return
      setSelection(selectionIn(current.current, index, title, window.getSelection()))
    }
    document.addEventListener('selectionchange', select)
    return () => document.removeEventListener('selectionchange', select)
  }, [panel, target])

  function clip() {
    if (new TextEncoder().encode(selection.text).length > 4096) return warn('Select a shorter passage to highlight.')
    const item = { ...selection, id: crypto.randomUUID().replaceAll('-', ''), created_at: Math.floor(Date.now() / 1000),
      start_page: page.page - 1, end_page: page.page - 1, pages: page.pages }
    edit('clippings', item)
    if (append) {
      const text = kindleEntry(book, item)
      const write = window.CrossPointReader ? Promise.resolve().then(() => window.CrossPointReader.appendClipping(text))
        : invoke('append_clipping', { text })
      write.then(ok => { if (!ok) warn('Could not append My Clippings.txt.') }, () => warn('Could not append My Clippings.txt.'))
    }
    window.getSelection().removeAllRanges()
    setSelection(null)
  }

  const progress = prefs.bar === 'Chapter' ? page.page / page.pages : fraction
  return <>
    <div inert={!!panel} className="mx-auto flex min-h-0 w-full max-w-2xl flex-1 flex-col">
      {controls && <header className="flex items-center border-b border-stone-200 px-2">
        <button className={icon} aria-label="Close reader" onClick={close}><X className="size-5" /></button>
        {!!history.current.length && <button className={icon} aria-label="Back to passage" onClick={back}><ArrowLeft className="size-5" /></button>}
        <h2 className="mx-1 min-w-0 flex-1 truncate text-sm font-medium">{book.title || 'EPUB reader'}</h2>
        <button className={icon} aria-label={marked ? 'Remove bookmark' : 'Add bookmark'} disabled={loading || !current.current} onClick={bookmark}><Bookmark className="size-5" fill={marked ? 'currentColor' : 'none'} /></button>
        <button className={icon} aria-label="Appearance" onClick={() => setPanel('Appearance')}><Type className="size-5" /></button>
        <button className={icon} aria-label="Reading tools" onClick={() => setPanel('Reading tools')}><Menu className="size-5" /></button>
      </header>}
      {conflict && <div role="alert" className="px-4 py-2 text-sm">
        {conflict.device || 'Another device'} saved a different place ({Math.round(conflict.percentage * 100)}%).
        <div className="flex gap-5 font-semibold text-brand-600">
          <button className="min-h-11" onClick={() => resolve(true)}>Resume there</button>
          <button className="min-h-11" onClick={() => resolve(false)}>Keep my place</button>
        </div>
      </div>}
      {error && <p role="alert" className="px-4 py-2 text-sm text-red-700">{error}</p>}
      {loading && <p role="status" className="absolute top-1/2 self-center">Loading chapter…</p>}
      <div className={`flex min-h-0 flex-1 ${prefs.night ? 'reader-night' : ''}`} style={{ padding: prefs.margin }}>
        <article ref={view} tabIndex={0} aria-label="Book text" lang={book.language || undefined} style={typography(prefs)}
          onScroll={() => {
            const { offset, size, extent } = metrics(view.current)
            if (!loading && !conflict && current.current?.readable && offset >= 0 && offset + size <= extent + 1 && offset !== lastOffset.current) updatePage(true)
          }}
          onClick={tap}
          onTouchStart={e => {
            const { offset, extent, size } = metrics(view.current)
            touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, top: offset <= 0, bottom: offset + size >= extent - 1 }
          }} onTouchEnd={swipe}
          className={`reader-text min-w-0 flex-1 ${prefs.continuous ? 'overflow-y-auto' : 'paged'}`} />
      </div>
      {selection && <div className="flex justify-center gap-5 bg-surface text-sm font-semibold text-brand-700">
        <button className="min-h-11" onClick={clip}>Highlight</button>
        <button className="min-h-11" onClick={() => setPanel('Dictionary')}>Look up</button>
        <button className="min-h-11" onClick={() => { navigator.clipboard.writeText(selection.text).catch(() => warn('Could not copy text.')); setSelection(null) }}>Copy</button>
      </div>}
      {prefs.status && <div className="flex min-h-7 items-center gap-3 px-4 text-xs text-stone-500 tabular-nums">
        {prefs.clock === 'Left' && clock}
        <span className="min-w-0 flex-1 truncate">{prefs.title === 'Book' ? book.title : prefs.title === 'Chapter' ? title : ''}</span>
        {prefs.pages && <span>{page.page} / {page.pages}</span>}
        {prefs.percent && <span>{Math.round(fraction * 100)}%</span>}
        {prefs.battery && battery != null && battery >= 0 && battery <= 100 && (prefs.hideBattery ? <meter aria-label="Battery" className="w-7" value={battery} max="100" /> : <span aria-label="Battery">▰ {battery}%</span>)}
        {prefs.clock === 'Right' && clock}
      </div>}
      {prefs.status && prefs.bar !== 'Hide' && <div className="bg-stone-200" style={{ height: { Thin: 2, Medium: 4, Thick: 6 }[prefs.thickness] }}>
        <div className="h-full bg-brand-500" style={{ width: progress * 100 + '%' }} />
      </div>}
      {controls && <footer className="flex items-center justify-between border-t border-stone-200 px-2">
        <button aria-label="Previous page" className={icon} disabled={loading} onClick={() => turn(-1)}><ChevronLeft /></button>
        <button aria-label="Contents" className={icon} onClick={() => setPanel('Contents')}><List className="size-5" /></button>
        {state.session && <button aria-label="Sync position" className="flex min-h-11 min-w-0 items-center gap-2 text-xs text-brand-700" disabled={!!conflict} onClick={() => sync()}>
          <RefreshCw className="size-3.5" /><span role="status">{conflict ? 'Sync paused' : status}</span>
        </button>}
        <button aria-label="Next page" className={icon} disabled={loading} onClick={() => turn(1)}><ChevronRight /></button>
      </footer>}
    </div>
    {panel && <Panels key={panel} panel={panel} open={setPanel} close={() => { setSelection(null); setPanel('') }} index={index} links={current.current?.links ?? []}
      book={book} go={go} prefs={prefs} fonts={fonts} change={change} bookmarks={bookmarks} clips={clips} edit={edit}
      selected={selection?.text || ''} session={state.session} syncClips={syncClips} manual={manual} status={syncMessage || status}
      append={append} toggleAppend={enabled => { localStorage.setItem(state.key + ':append', enabled ? '1' : '0'); setAppend(enabled) }}
      toggleClips={enabled => { localStorage.setItem(clipSetting, enabled ? '1' : '0'); setSyncClips(enabled) }} />}
  </>
}
