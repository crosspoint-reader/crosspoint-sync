import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { ArrowLeft, Bookmark, BookmarkCheck, Link, List, MoreHorizontal, RefreshCw, Type, X } from 'lucide-react'
import { cached } from '../api.js'
import { readImport } from '../importQueue.js'
import { useNativeButton, useSheet } from '../tabbar.js'
import { openEpub, spine } from './read.js'
import { readerState, savedPlace } from './position.js'
import { usePosition } from './usePosition.js'
import { metrics, restore, visiblePlace } from './layout.js'
import { bookmarkId, bookmarkSummary, editMark, marks, syncMarks, syncTime } from './annotations.js'
import { preferenceKey, preferences, twoPageSupported, typography, useFonts } from './preferences.jsx'
import { android, useDisplay, useReadingTime } from './platform.js'
import Panels from './Panels.jsx'
import './reader.css'

// onOpen gets the opened book as { title, author, document }; document only when it is a library book.
export default function Reader({ session, file, onClose, onOpen }) {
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
      if (!live) return
      setBook({ ...epub, title: epub.title || file.name, state, initial: savedPlace(state.key) ?? state.fallback })
      onOpen?.({ title: epub.title, author: epub.authors, document: state.metadata ? undefined : state.document })
    }
    open().catch(e => { if (live) setError(e.message || String(e)) })
    return () => { live = false; modal.close() }
  }, [file.id, file.name, file.document, session])
  return <dialog ref={dialog} role="dialog" aria-label="EPUB reader" onCancel={onClose} className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none bg-stone-50 reader-dialog text-stone-900 open:flex open:flex-col">
    {!book && <button aria-label="Close reader" onClick={onClose} className="grid size-11 place-items-center self-start rounded-full text-stone-500 active:bg-stone-950/5"><X className="size-5" /></button>}
    {error ? <p role="alert" className="p-5 text-red-700">{error}</p> : book ? <Pages book={book} close={onClose} /> : <p role="status" className="m-auto pb-11 text-sm text-stone-500">Opening book…</p>}
  </dialog>
}

// The ⋯ menu: [sheet it opens, icon, iOS symbol]. Aa opens the Appearance sheet directly.
const tools = [['Contents', List, 'list.bullet'], ['Bookmarks', BookmarkCheck, 'bookmark'], ['Links and footnotes', Link, 'link']]
const item = 'flex min-h-12 w-full items-center gap-3.5 px-4 text-left active:bg-stone-950/5 disabled:opacity-60'
const icon = 'grid size-11 shrink-0 place-items-center rounded-full active:bg-stone-950/10 disabled:opacity-50'
const activeItems = key => marks(key).filter(item => !item.deleted)
const steps = { ArrowLeft: -1, PageUp: -1, ArrowRight: 1, PageDown: 1 }

function Pages({ book, close }) {
  const { state, initial, chapters, ends, toc } = book
  const total = chapters.length
  const view = useRef(null)
  const current = useRef(null)
  const visible = useRef(null)
  const duoPage = useRef(null)
  const lastOffset = useRef(0)
  const lastSize = useRef(0)
  // A continuous-scroll save waiting for the scrolling to pause; closing saves it at once, while the text is still there.
  const scrolling = useRef(null)
  useLayoutEffect(() => () => { clearTimeout(scrolling.current?.timer); scrolling.current?.run() }, [])
  const lastDuoPages = useRef(false)
  const history = useRef([])
  const touch = useRef(null)
  const active = useRef(false)
  const [prefs, setPrefs] = useState(preferences)
  const [duo, setDuo] = useState(false)
  const spread = prefs.spread && twoPageSupported(duo) && !prefs.continuous
  const touchTurns = !android || prefs.touch
  const [panel, setPanel] = useState('')
  const [menu, setMenu] = useState(false)
  // Focus returns to the tools button when its menu or a sheet opened from it closes.
  const toolsButton = useRef(null)
  const wasOpen = useRef(false)
  useEffect(() => {
    if (wasOpen.current && !menu && !panel && document.activeElement === document.body) toolsButton.current?.focus({ preventScroll: true })
    wasOpen.current = menu || !!panel
  }, [menu, panel])
  const [syncing, setSyncing] = useState(false)
  const [controls, setControls] = useState(true)
  const [error, warn] = useState('')
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState({ page: 1, pages: 1 })
  const [target, setTarget] = useState(() => ({ index: spine(initial, ends), position: initial }))
  const bookmarkKey = state.key + ':bookmarks'
  const [bookmarks, setBookmarks] = useState(() => activeItems(bookmarkKey))
  const [syncMessage, setSyncMessage] = useState('')
  const { place, fraction, status, conflict, resolve, sync, save } = usePosition(book, setTarget, warn)
  // An imported font can arrive after the page was placed; place it again once the text has reflowed.
  const [fontsLoaded, setFontsLoaded] = useState(0)
  const fonts = useFonts(prefs.family, warn, () => setFontsLoaded(n => n + 1))
  useDisplay(prefs, !panel)
  const { index } = target
  // Several contents entries can share a chapter file; the current one is set with each page.
  const entry = page.entry?.index === index ? page.entry : toc.findLast(item => item.index <= index)
  const title = entry?.label || 'Chapter ' + (index + 1)
  const duoPages = box => duo && getComputedStyle(box).columnCount === '2'
  const currentPlace = (box, chapter) => visiblePlace(box, chapter, index, ends, duoPages(box))
  const marked = bookmarks.find(b => b.xpath === page.progress)
  active.current = !panel && !loading && !!current.current && !conflict
  useReadingTime(state, active)
  useEffect(() => {
    let live = true
    invoke('reader_is_duo').then(value => { if (live) setDuo(value) }, () => {})
    return () => { live = false }
  }, [])
  useEffect(() => { window.dispatchEvent(new Event('reader-active')) }, [panel, loading, conflict])

  // Place the current chapter again at the place being read, e.g. after its layout changed.
  function replace(box) {
    restore(box, current.current, index, ends, visible.current ?? place.current ?? target.position, undefined, duoPages(box))
    updatePage()
  }

  function updatePage(moved = false) {
    const box = view.current
    const chapter = current.current
    if (!chapter) return
    const info = metrics(box)
    lastOffset.current = info.offset
    lastSize.current = info.size
    const position = currentPlace(box, chapter)
    visible.current = position
    // The last contents entry that starts on this page or before it.
    const { right, bottom } = box.getBoundingClientRect()
    const entry = toc.findLast(item => {
      if (item.index !== index) return item.index < index
      const rect = item.fragment && chapter.fragments.get(item.fragment)?.getClientRects()[0]
      return !rect || (info.paged ? rect.left < right : rect.top < bottom)
    })
    setPage({ ...info, ...position, entry })
    // A book new to the library is saved on opening, so it shows in the Library before a page turn.
    if (moved || (!place.current && state.session && state.metadata)) save(position)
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
      restore(box, chapter, index, ends, position, target.fragment, duoPages(box))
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
      if (duoPages(box)) {
        const holder = box.parentElement
        const holderStyle = getComputedStyle(holder)
        const gap = parseFloat(getComputedStyle(box).columnGap) || 0
        const availableWidth = holder.clientWidth - parseFloat(holderStyle.paddingLeft) - parseFloat(holderStyle.paddingRight)
        const availableHeight = holder.clientHeight - parseFloat(holderStyle.paddingTop) - parseFloat(holderStyle.paddingBottom)
        // Opened unfolded, the closed page size is unknown: split the open screen instead.
        const { width, height } = duoPage.current ?? { width: (availableWidth - gap) / 2, height: availableHeight }
        box.style.setProperty('--duo-page-width', width + 'px')
        box.style.setProperty('--duo-page-height', height + 'px')
        box.style.setProperty('--duo-scale', Math.min(1, availableWidth / (width * 2 + gap), availableHeight / height))
      }
      if (opening) box.style.opacity = '0'
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        box.style.setProperty('--page-height', box.clientHeight + 'px')
        replace(box)
        if (opening) fadeFrame = requestAnimationFrame(() => { box.style.opacity = '1' })
      })
    })
    observer.observe(box)
    return () => { observer.disconnect(); cancelAnimationFrame(frame); cancelAnimationFrame(fadeFrame); box.style.opacity = '1' }
  }, [loading, target, duo])

  useEffect(() => { if (fontsLoaded && !loading && current.current?.readable) replace(view.current) }, [fontsLoaded])

  function go(item, remember = true) {
    if (conflict) { setPanel(''); return }
    if (remember && current.current?.readable) history.current.push({ index, position: currentPlace(view.current, current.current) })
    if (item.xpath) {
      const position = { progress: item.xpath, percentage: item.percentage }
      item = { index: spine(position, ends), position }
    }
    if (!Number.isInteger(item.index) || item.index < 0 || item.index >= total) return warn('This passage is missing from this edition.')
    setTarget({ ...item, moved: true })
    setPanel('')
  }

  function turn(direction, keyboard = false) {
    if (panel || menu || loading || document.hidden || conflict || window.getSelection()?.isCollapsed === false) return
    if (!keyboard) setControls(false)
    const box = view.current
    const { paged, offset, size } = metrics(box)
    if (paged) box.scrollLeft = (Math.round(offset / size) + direction) * size
    else box.scrollTop += direction * Math.max(1, size - prefs.size * 2)
    if (Math.abs(metrics(box).offset - offset) > 1) return updatePage(true)
    const next = index + direction
    if (next >= 0 && next < total) go({ index: next, backward: direction < 0 }, false)
    else if (next === total && current.current) save({ progress: page.progress, percentage: 1 })
  }

  function back() {
    if (menu) setMenu(false)
    else if (panel) setPanel('')
    else if (history.current.length) go(history.current.pop(), false)
    else close()
  }

  useEffect(() => {
    const key = e => {
      if (e.detail === 'back' || e.key === 'Escape') { e.preventDefault(); return back() }
      if (panel || e.target.closest?.('input,select,textarea')) return
      const side = prefs.keys.split(' / ')[e.detail === 'up' ? 0 : 1]
      if (e.type === 'reader-key') turn(side === 'Next' ? 1 : -1)
      else if (steps[e.key]) {
        e.preventDefault()
        turn(steps[e.key], true)
      }
    }
    window.addEventListener('reader-key', key)
    window.addEventListener('keydown', key)
    return () => { window.removeEventListener('reader-key', key); window.removeEventListener('keydown', key) }
  })

  function tap(e) {
    const link = e.target.closest('a')
    if (link) { e.preventDefault(); return go(current.current.links[link.dataset.link]) }
    if (!window.getSelection().isCollapsed || touch.current?.swiped) return
    const rect = view.current.getBoundingClientRect()
    const x = (e.clientX - rect.left) / rect.width
    if (x > 1/3 && x < 2/3) return setControls(!controls)
    if (touchTurns) turn(x > 0.5 ? 1 : -1)
  }

  function swipe(e) {
    const start = touch.current
    if (!start || !window.getSelection().isCollapsed) return
    const dx = e.changedTouches[0].clientX - start.x
    const dy = e.changedTouches[0].clientY - start.y
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 48) return
    start.swiped = true
    if (Math.abs(dx) > Math.abs(dy) * 1.5) {
      if (touchTurns) turn(dx < 0 ? 1 : -1)
    } else if (prefs.continuous && ((dy < 0 && start.bottom) || (dy > 0 && start.top))) turn(dy < 0 ? 1 : -1)
  }

  function change(next) {
    localStorage.setItem(preferenceKey, JSON.stringify(next))
    setPrefs(next)
    setTarget({ index, position: place.current || target.position })
  }

  async function manual() {
    setSyncMessage('')
    window.dispatchEvent(new Event('reader-time-flush'))
    await sync()
    try {
      await syncMarks(state, 'bookmarks')
      setBookmarks(activeItems(bookmarkKey))
      await syncTime(state)
    } catch (e) { setSyncMessage('Extra data could not sync. ' + e.message) }
  }

  function edit(item) {
    try {
      editMark(bookmarkKey, item)
      setBookmarks(activeItems(bookmarkKey))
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
  const syncItem = state.session ? [{ id: 'sync', title: 'Sync now', sfSymbol: 'arrow.triangle.2.circlepath', subtitle: syncMessage || status }] : []
  useNativeButton('reader-close', { sfSymbol: 'xmark', anchor: 'topLeading', label: 'Close reader', level: 1, hidden: !controls }, close)
  useNativeButton('reader-back', { sfSymbol: 'arrow.uturn.backward', anchor: 'topLeading', label: 'Back to passage', level: 1, hidden: !controls || !history.current.length }, back)
  useNativeButton('reader-tools', { sfSymbol: 'ellipsis', anchor: 'topTrailing', label: 'Reading tools', level: 1, hidden: !controls, menu: [...tools.map(([title,, sfSymbol]) => ({ id: title, title, sfSymbol })), ...syncItem] },
    () => {}, id => id === 'sync' ? manual() : setPanel(id))
  useNativeButton('reader-appearance', { sfSymbol: 'textformat', anchor: 'topTrailing', label: 'Appearance', level: 1, hidden: !controls }, () => setPanel('Appearance'))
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
          <button className={icon} aria-label="Appearance" onClick={() => { setMenu(false); setPanel('Appearance') }}><Type className="size-5" /></button>
          <button ref={toolsButton} className={icon} aria-label="Reading tools" aria-expanded={menu} onClick={() => setMenu(!menu)}><MoreHorizontal className="size-5" /></button>
        </div>
      </div>}
      {controls && menu && <>
        <button type="button" aria-label="Close reading tools" className="absolute inset-0 z-20" onClick={() => setMenu(false)} />
        <div role="group" aria-label="Reading tools" className="reader-glass absolute top-14 right-3 z-20 w-64 overflow-hidden rounded-[22px] py-1.5">
          {tools.map(([name, Icon]) =>
            <button key={name} className={item} onClick={() => { setMenu(false); setPanel(name) }}><Icon className="size-5 shrink-0" />{name}</button>)}
          {state.session && <>
            <div className="mx-4 my-1.5 border-t border-stone-950/10" />
            <button className={item} disabled={syncing} onClick={async () => { setSyncing(true); await manual(); setSyncing(false) }}>
              <RefreshCw className={`size-5 shrink-0 ${syncing ? 'animate-spin' : ''}`} />
              <span className="min-w-0">Sync now<span role="status" className="block truncate text-xs text-stone-500">{syncing ? 'Syncing…' : syncMessage || status}</span></span>
            </button>
          </>}
        </div>
      </>}
      {/* Floats over the page, clear of the top buttons, like a system banner. */}
      {conflict && <div className="pointer-events-none absolute inset-x-0 bottom-10 z-30 flex justify-center px-3">
        <div role="alert" className="reader-glass pointer-events-auto w-full max-w-sm rounded-3xl p-4 text-sm">
          <p className="text-center">{conflict.device || 'Another device'} saved a different place ({Math.round(conflict.percentage * 100)}%).</p>
          <div className="mt-3 grid grid-cols-2 gap-2 font-semibold">
            <button className="min-h-11 rounded-full bg-stone-950/5 active:bg-stone-950/10" onClick={() => resolve(false)}>Keep my place</button>
            <button className="min-h-11 rounded-full bg-brand-500 text-white active:bg-brand-600" onClick={() => resolve(true)}>Resume there</button>
          </div>
        </div>
      </div>}
      {error && <p role="alert" className="px-4 py-2 text-sm text-red-700">{error}</p>}
      {loading && <p role="status" className="absolute top-1/2 self-center">Loading chapter…</p>}
      {/* Clear of the top buttons: 56px below the safe area, and at least 66px from the top, where iOS puts its buttons in landscape. */}
      <div className="reader-page-holder flex min-h-0 flex-1" style={{ paddingInline: prefs.margin, paddingTop: `max(${prefs.margin}px, 56px, calc(66px - env(safe-area-inset-top)))`, paddingBottom: 4 }}>
        <article ref={view} tabIndex={0} aria-label="Book text" lang={book.language || undefined} style={typography(prefs)}
          onScroll={() => {
            const scrolled = () => {
              const { offset, size, extent } = metrics(view.current)
              if (!loading && !conflict && current.current?.readable && size === lastSize.current && offset >= 0 && offset + size <= extent + 1 && offset !== lastOffset.current) updatePage(true)
            }
            // Continuous scroll saves once the scrolling pauses, not on every frame.
            clearTimeout(scrolling.current?.timer)
            scrolling.current = null
            if (metrics(view.current).paged) return scrolled()
            const run = () => { scrolling.current = null; scrolled() }
            scrolling.current = { run, timer: setTimeout(run, 200) }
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
    {panel && <Panels key={panel} panel={panel} close={() => setPanel('')} entry={entry} links={current.current?.links ?? []}
      book={book} go={go} prefs={prefs} fonts={fonts} change={change} bookmarks={bookmarks} edit={edit} duo={duo}
      />}
  </>
}
