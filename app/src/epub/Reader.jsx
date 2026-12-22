import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { ArrowLeft, Bookmark, BookmarkCheck, Link, List, MonitorSmartphone, MoreHorizontal, Pointer, RefreshCw, Type, X } from 'lucide-react'
import { cached } from '../api.js'
import { readImport } from '../importQueue.js'
import { useNativeButton, useSheet } from '../tabbar.js'
import { anchor, openEpub, spine } from './read.js'
import { readerState, savedPlace } from './position.js'
import { usePosition } from './usePosition.js'
import { metrics, restore, visiblePlace } from './layout.js'
import { bookmarkId, bookmarkSummary, editMark, marks, syncMarks, syncTime, textPoint } from './annotations.js'
import { preferenceKey, preferences, twoPageSupported, typography, useFonts } from './preferences.jsx'
import { android, useDisplay, useReadingTime } from './platform.js'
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
  return <dialog ref={dialog} role="dialog" aria-label="EPUB reader" onCancel={onClose} className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none bg-stone-50 reader-safe reader-dialog text-stone-900 open:flex open:flex-col">
    {!book && <header className="mx-auto flex w-full max-w-2xl items-center gap-3 border-b border-stone-200 px-4 py-1">
      <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{book?.title || file.name}</h2>
      <button aria-label="Close reader" onClick={onClose} className="grid size-11 place-items-center"><X className="size-5" /></button>
    </header>}
    {error ? <p role="alert" className="p-5 text-red-700">{error}</p> : book ? <Pages book={book} close={onClose} /> : <p role="status" className="p-5">Opening book…</p>}
  </dialog>
}

// The ⋯ and Aa menus; each item opens its own sheet.
const menus = {
  'Reading tools': [['Contents', List], ['Bookmarks', BookmarkCheck], ['Links and footnotes', Link]],
  Appearance: [['Typography', Type], ['Display', MonitorSmartphone], ['Controls', Pointer]],
}
const symbols = { Contents: 'list.bullet', Bookmarks: 'bookmark', 'Links and footnotes': 'link', Typography: 'textformat', Display: 'iphone', Controls: 'hand.tap' }
const item = 'flex min-h-12 w-full items-center gap-3.5 px-4 text-left active:bg-stone-950/5 disabled:opacity-60'
const icon = 'grid size-11 shrink-0 place-items-center rounded-full active:bg-stone-950/10 disabled:opacity-50'
const activeItems = key => marks(key).filter(item => !item.deleted)

function Pages({ book, close }) {
  const { state, initial, chapters, toc } = book
  const total = chapters.length
  const view = useRef(null)
  const current = useRef(null)
  const visible = useRef(null)
  const duoPage = useRef(null)
  const lastOffset = useRef(0)
  const lastSize = useRef(0)
  const lastDuoPages = useRef(false)
  const history = useRef([])
  const touch = useRef(null)
  const active = useRef(false)
  const [prefs, setPrefs] = useState(preferences)
  const [duo, setDuo] = useState(false)
  const spread = prefs.spread && twoPageSupported(duo) && !prefs.continuous
  const touchTurns = !android || prefs.touch
  const [panel, setPanel] = useState('')
  const [menu, setMenu] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [controls, setControls] = useState(true)
  const [error, warn] = useState('')
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState({ page: 1, pages: 1 })
  const [target, setTarget] = useState(() => ({ index: spine(initial, total), position: initial }))
  const [bookmarks, setBookmarks] = useState(() => activeItems(state.key + ':bookmarks'))
  const [syncMessage, setSyncMessage] = useState('')
  const { place, fraction, status, conflict, resolve, sync, save } = usePosition(book, setTarget, warn)
  const fonts = useFonts(prefs.family, warn)
  useDisplay(prefs, !panel)
  const { index } = target
  const title = toc.findLast(item => item.index <= index)?.label || 'Chapter ' + (index + 1)
  const duoPages = box => duo && getComputedStyle(box).columnCount === '2'
  const currentPlace = (box, chapter) => visiblePlace(box, chapter, index, total, duoPages(box))
  const marked = bookmarks.find(b => b.xpath === page.progress)
  active.current = !panel && !loading && !!current.current && !conflict
  useReadingTime(state, active)
  useEffect(() => {
    let live = true
    invoke('reader_is_duo').then(value => { if (live) setDuo(value) }, () => {})
    return () => { live = false }
  }, [])
  useEffect(() => { window.dispatchEvent(new Event('reader-active')) }, [panel, loading, conflict])

  function updatePage(moved = false) {
    const box = view.current
    const chapter = current.current
    if (!chapter) return
    const info = metrics(box)
    lastOffset.current = info.offset
    lastSize.current = info.size
    const position = currentPlace(box, chapter)
    visible.current = position
    setPage({ ...info, ...position })
    if (moved) save(position)
  }

  useEffect(() => {
    let live = true
    const box = view.current
    setLoading(true)
    visible.current = null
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
      restore(box, chapter, index, total, location, target.fragment, duoPages(box))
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
    const box = view.current
    let frame, fadeFrame
    const observer = new ResizeObserver(() => {
      if (!current.current?.readable || loading) return
      const opening = duoPages(box) && !lastDuoPages.current
      lastDuoPages.current = duoPages(box)
      if (duo && !duoPages(box) && (!duoPage.current || box.clientWidth <= duoPage.current.width)) {
        duoPage.current = { width: box.clientWidth, height: box.clientHeight }
        box.style.setProperty('--duo-page-width', box.clientWidth + 'px')
        box.style.setProperty('--duo-page-height', box.clientHeight + 'px')
      }
      if (duoPages(box) && duoPage.current) {
        const { width, height } = duoPage.current
        const holder = box.parentElement
        const holderStyle = getComputedStyle(holder)
        const gap = parseFloat(getComputedStyle(box).columnGap) || 0
        const availableWidth = holder.clientWidth - parseFloat(holderStyle.paddingLeft) - parseFloat(holderStyle.paddingRight)
        const availableHeight = holder.clientHeight - parseFloat(holderStyle.paddingTop) - parseFloat(holderStyle.paddingBottom)
        box.style.setProperty('--duo-scale', Math.min(1, availableWidth / (width * 2 + gap), availableHeight / height))
      }
      if (opening) box.style.opacity = '0'
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        box.style.setProperty('--page-height', box.clientHeight + 'px')
        restore(box, current.current, index, total, visible.current ?? place.current ?? target.position, undefined, duoPages(box))
        updatePage()
        if (opening) fadeFrame = requestAnimationFrame(() => { box.style.opacity = '1' })
      })
    })
    observer.observe(box)
    return () => { observer.disconnect(); cancelAnimationFrame(frame); cancelAnimationFrame(fadeFrame); box.style.opacity = '1' }
  }, [loading, target, duo])

  function go(item, remember = true) {
    if (conflict) { setPanel(''); return }
    if (remember && current.current?.readable) history.current.push({ index, position: currentPlace(view.current, current.current) })
    if (item.xpath) {
      const position = { progress: item.xpath, percentage: item.percentage }
      item = { index: spine(position, total), position }
    }
    const next = item.index ?? item.spine
    if (!Number.isInteger(next) || next < 0 || next >= total) return warn('This passage is missing from this edition.')
    setTarget({ ...item, index: next, moved: true })
    setPanel('')
  }

  function turn(direction) {
    if (panel || loading || document.hidden || conflict || window.getSelection()?.isCollapsed === false) return
    setControls(false)
    const box = view.current
    const { paged, offset, size } = metrics(box)
    if (paged) box.scrollLeft = offset + direction * size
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
    if (panel) setPanel('')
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
    if (!prefs.auto || panel || loading || conflict) return
    const timer = setTimeout(() => turn(1), 60000 / prefs.auto)
    return () => clearTimeout(timer)
  }, [prefs.auto, panel, loading, page, conflict])

  function tap(e) {
    const link = e.target.closest('a')
    if (link) { e.preventDefault(); return go(current.current.links[link.dataset.link]) }
    if (!window.getSelection().isCollapsed || touch.current?.swiped) return
    const rect = view.current.getBoundingClientRect()
    const x = (e.clientX - rect.left) / rect.width
    if (x > 1/3 && x < 2/3) return setControls(!controls)
    if (!touchTurns) return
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
      if (touchTurns && ['Tap and swipe', 'Swipe only'].includes(gesture)) turn(dx < 0 ? 1 : -1)
    } else if (prefs.continuous && ((dy < 0 && start.bottom) || (dy > 0 && start.top))) turn(dy < 0 ? 1 : -1)
  }

  function change(next) {
    const { auto, ...saved } = next
    localStorage.setItem(preferenceKey, JSON.stringify(saved))
    setPrefs(next)
    setTarget({ index, position: place.current || target.position })
  }

  async function exchange() {
    await syncMarks(state, 'bookmarks')
    setBookmarks(activeItems(state.key + ':bookmarks'))
  }

  async function manual() {
    setSyncMessage('')
    window.dispatchEvent(new Event('reader-time-flush'))
    await sync()
    try {
      await exchange()
      await syncTime(state)
    } catch (e) { setSyncMessage('Extra data could not sync. ' + e.message) }
  }

  function edit(item) {
    try {
      const key = state.key + ':bookmarks'
      editMark(key, item)
      setBookmarks(activeItems(key))
    } catch { warn('Could not save. Check available storage.') }
  }

  async function bookmark() {
    if (marked) return edit({ id: marked.id, deleted: 1 })
    const xpath = page.progress
    if (!xpath || xpath.length > 512) return warn('This passage cannot be bookmarked.')
    const summary = bookmarkSummary(current.current, page)
    edit({ id: await bookmarkId(xpath), xpath, percentage: page.percentage, si: index, ...summary })
  }

  // On iOS the top buttons and their menus are the system ones, as on the book page;
  // the HTML ones below are hidden there.
  const nativeMenu = name => menus[name].map(([title]) => ({ id: title, title, sfSymbol: symbols[title] }))
  const syncItem = state.session ? [{ id: 'sync', title: 'Sync now', sfSymbol: 'arrow.triangle.2.circlepath', subtitle: syncMessage || status }] : []
  useNativeButton('reader-close', { sfSymbol: 'xmark', anchor: 'topLeading', label: 'Close reader', level: 1, hidden: !controls }, close)
  useNativeButton('reader-back', { sfSymbol: 'arrow.uturn.backward', anchor: 'topLeading', label: 'Back to passage', level: 1, hidden: !controls || !history.current.length }, back)
  useNativeButton('reader-tools', { sfSymbol: 'ellipsis', anchor: 'topTrailing', label: 'Reading tools', level: 1, hidden: !controls, menu: [...nativeMenu('Reading tools'), ...syncItem] },
    () => {}, id => id === 'sync' ? manual() : setPanel(id))
  useNativeButton('reader-appearance', { sfSymbol: 'textformat', anchor: 'topTrailing', label: 'Appearance', level: 1, hidden: !controls, menu: nativeMenu('Appearance') }, () => {}, setPanel)
  useNativeButton('reader-bookmark', { sfSymbol: marked ? 'bookmark.fill' : 'bookmark', anchor: 'topTrailing', label: marked ? 'Remove bookmark' : 'Add bookmark', level: 1, hidden: !controls },
    () => { if (!loading && current.current) bookmark() })

  return <>
    <div inert={!!panel} className={`reader-page-frame relative mx-auto flex min-h-0 w-full flex-1 flex-col ${spread ? 'reader-spread' : ''} ${duo && spread ? 'reader-duo-spread' : ''}`}>
      {/* The text keeps room for these controls, so showing them never moves the page. */}
      {controls && <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex items-center gap-2 px-3 pt-1">
        <div className="native-hide reader-glass pointer-events-auto flex rounded-full">
          <button className={icon} aria-label="Close reader" onClick={close}><X className="size-5" /></button>
          {!!history.current.length && <button className={icon} aria-label="Back to passage" onClick={back}><ArrowLeft className="size-5" /></button>}
        </div>
        <div className="flex-1" />
        <div className="native-hide reader-glass pointer-events-auto flex rounded-full">
          <button className={icon} aria-label={marked ? 'Remove bookmark' : 'Add bookmark'} disabled={loading || !current.current} onClick={bookmark}><Bookmark className="size-5" fill={marked ? 'currentColor' : 'none'} /></button>
          <button className={icon} aria-label="Appearance" aria-expanded={menu === 'Appearance'} onClick={() => setMenu(menu === 'Appearance' ? '' : 'Appearance')}><Type className="size-5" /></button>
          <button className={icon} aria-label="Reading tools" aria-expanded={menu === 'Reading tools'} onClick={() => setMenu(menu === 'Reading tools' ? '' : 'Reading tools')}><MoreHorizontal className="size-5" /></button>
        </div>
      </div>}
      {controls && menu && <>
        <div className="absolute inset-0 z-20" onClick={() => setMenu('')} />
        <div aria-label={menu} className="reader-glass absolute top-14 right-3 z-20 w-64 overflow-hidden rounded-[22px] py-1.5">
          {menus[menu].map(([name, Icon]) =>
            <button key={name} className={item} onClick={() => { setMenu(''); setPanel(name) }}><Icon className="size-5 shrink-0" />{name}</button>)}
          {menu === 'Reading tools' && state.session && <>
            <div className="mx-4 my-1.5 border-t border-stone-950/10" />
            <button className={item} disabled={syncing} onClick={async () => { setSyncing(true); await manual(); setSyncing(false) }}>
              <RefreshCw className={`size-5 shrink-0 ${syncing ? 'animate-spin' : ''}`} />
              <span className="min-w-0">Sync now<span role="status" className="block truncate text-xs text-stone-500">{syncing ? 'Syncing…' : syncMessage || status}</span></span>
            </button>
          </>}
        </div>
      </>}
      {conflict && <div role="alert" className="px-4 py-2 text-sm">
        {conflict.device || 'Another device'} saved a different place ({Math.round(conflict.percentage * 100)}%).
        <div className="flex gap-5 font-semibold text-brand-600">
          <button className="min-h-11" onClick={() => resolve(true)}>Resume there</button>
          <button className="min-h-11" onClick={() => resolve(false)}>Keep my place</button>
        </div>
      </div>}
      {error && <p role="alert" className="px-4 py-2 text-sm text-red-700">{error}</p>}
      {loading && <p role="status" className="absolute top-1/2 self-center">Loading chapter…</p>}
      <div className="reader-page-holder flex min-h-0 flex-1" style={{ padding: prefs.margin, paddingTop: Math.max(prefs.margin, 66), paddingBottom: 4 }}>
        <article ref={view} tabIndex={0} aria-label="Book text" lang={book.language || undefined} style={typography(prefs)}
          onScroll={() => {
            const { offset, size, extent } = metrics(view.current)
            if (!loading && !conflict && current.current?.readable && size === lastSize.current && offset >= 0 && offset + size <= extent + 1 && offset !== lastOffset.current) updatePage(true)
          }}
          onClick={tap}
          onTouchStart={e => {
            const { offset, extent, size } = metrics(view.current)
            touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, top: offset <= 0, bottom: offset + size >= extent - 1 }
          }} onTouchEnd={swipe}
          className={`reader-text min-w-0 flex-1 ${prefs.continuous ? 'overflow-y-auto' : 'paged'}`} />
      </div>
    </div>
    {controls && <div className={`reader-status reader-page-frame pointer-events-none absolute inset-x-0 bottom-0 mx-auto flex items-start gap-3 text-xs text-stone-500 tabular-nums ${spread ? 'reader-spread' : ''}`} style={{ paddingInline: prefs.margin + 12 }}>
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <span className="shrink-0">{conflict ? 'Sync paused · ' : ''}{page.page} / {page.pages} · {Math.round(fraction * 100)}%</span>
    </div>}
    {panel && <Panels key={panel} panel={panel} close={() => setPanel('')} index={index} links={current.current?.links ?? []}
      book={book} go={go} prefs={prefs} fonts={fonts} change={change} bookmarks={bookmarks} edit={edit} duo={duo}
      />}
  </>
}
