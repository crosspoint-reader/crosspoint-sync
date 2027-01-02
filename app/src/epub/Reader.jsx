import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { invoke } from '@tauri-apps/api/core'
import { ArrowLeft, Bookmark, BookmarkCheck, CircleMinus, Link, List, MoreHorizontal, Pencil, Quote, RefreshCw, Search, Type, X } from 'lucide-react'
import { api, cached, fileBytes, isApp } from '../api.js'
import { isIos, isIosApp } from '../shareCard.js'
import { paperColors, paperPage, usePaper } from '../theme.js'
import { nativeSheets } from '../nativeSheet.js'
import { useNativeButton, useSheet } from '../tabbar.js'
import { t, translateError } from '../i18n.js'
import { openEpub, sameChapter, spine } from './read.js'
import { readerState, savedPlace } from './position.js'
import { usePosition } from './usePosition.js'
import { useSearch } from './search.js'
import { aimAnchors, boldWordStarts, hideBefore, keepDrawings, metrics, opensFile, pageBox, restore, startsBefore, startShows, visiblePlace } from './layout.js'
import { covers, markFound, onPage, pageEdge, paint, passageBox, passageRange, selectedClip, selectedPassage, wholeSelection } from './clippings.js'
import { ClippingMenu, NoteSheet, changedNote } from './ClippingMenu.jsx'
import { itemId, bookmarkSummary, editMark, marks, syncMarks, syncTime } from './annotations.js'
import { boldText, preferences, savePreferences, twoPageSupported, typography, useFonts } from './preferences.jsx'
import { android, useBack, useDisplay, useReadingTime } from './platform.js'
import Panels, { panelTitles } from './Panels.jsx'
import './reader.css'

// onOpen gets the opened book as { title, author, document }; document only when it is a library book.
export default function Reader({ session, file, onClose, onOpen }) {
  useSheet()
  const dialog = useRef(null)
  const [book, setBook] = useState(null)
  const [error, setError] = useState('')
  const [paper, setPaper] = useState(() => preferences('').paper)
  usePaper(paper)
  useBack(!book && onClose)
  useEffect(() => {
    let live = true
    const modal = dialog.current
    modal.showModal()
    async function open() {
      const data = file instanceof File ? await fileBytes(file) : file.id ? await invoke('read_import', { id: file.id }) : await invoke('read_download', { name: file.name })
      const epub = await openEpub(data)
      // Known before the first page is placed: the Duo's spreads start on the right.
      const duo = await invoke('reader_is_duo').catch(() => false)
      const state = readerState(session, file.name, epub, session ? cached.books(session) ?? [] : [], file.document)
      if (!live) return
      setPaper(preferences('').paper) // as Pages reads it now, in case it changed in another tab
      setBook({ ...epub, duo, title: epub.title || file.name, state, initial: savedPlace(state.key) ?? state.fallback })
      onOpen?.({ title: epub.title, author: epub.authors, document: state.metadata ? undefined : state.document })
    }
    open().catch(e => { if (live) setError(translateError(e.message || String(e))) })
    return () => { live = false; modal.close() }
  }, [file.id, file.name, file.document, session])
  return <dialog ref={dialog} role="dialog" aria-label={t('reading.readerLabel')} onCancel={onClose} style={{ background: paperPage(paper) }} className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none bg-stone-50 reader-dialog text-stone-900 open:flex open:flex-col">
    {!book && <button {...paperColors(paper)} aria-label={t('reading.closeReader')} onClick={onClose} className="grid size-11 place-items-center self-start rounded-full text-stone-500 active:bg-stone-950/5"><X className="size-5" /></button>}
    {error ? <p {...paperColors(paper)} role="alert" className="p-5 text-red-700">{error}</p> : book ? <Pages book={book} close={onClose} setPaper={setPaper} /> : <p {...paperColors(paper)} role="status" className="m-auto pb-11 text-sm text-stone-500">{t('reading.opening')}</p>}
  </dialog>
}

// The ⋯ menu: [sheet it opens, icon, iOS symbol]. Aa opens the Appearance sheet directly.
const tools = [['Contents', List, 'list.bullet'], ['Search', Search, 'magnifyingglass'], ['Bookmarks', BookmarkCheck, 'bookmark'], ['Links and footnotes', Link, 'link']]
const item = 'flex min-h-12 w-full items-center gap-3.5 px-4 text-left active:bg-stone-950/5 disabled:opacity-60'
const icon = 'grid size-11 place-items-center rounded-full active:bg-stone-950/10 disabled:opacity-50'
const activeItems = key => marks(key).filter(item => !item.deleted)
const steps = { ArrowLeft: -1, PageUp: -1, ArrowRight: 1, PageDown: 1 }

// Changes with the size of the page or its box.
// Unrounded, since a part of a pixel can wrap a line.
const layout = box => {
  const { width, height } = getComputedStyle(box)
  return [metrics(box).size, width, height].join()
}

function Pages({ book, close, setPaper }) {
  const { state, initial, chapters, ends, toc, duo } = book
  const total = chapters.length
  const view = useRef(null)
  const current = useRef(null)
  const visible = useRef(null)
  const lastOffset = useRef(0)
  const lastLayout = useRef('')
  const lastExtent = useRef(0)
  // A continuous-scroll place, saved by finish() once the scrolling pauses: { finish, timer, place }. Closing, leaving the app and
  // a new layout save it at once: the text goes, the app can be stopped, or the text moves.
  const scrolling = useRef(null)
  useLayoutEffect(() => {
    // Before usePosition uploads the place.
    const left = () => { if (document.hidden) scrolling.current?.finish() }
    document.addEventListener('visibilitychange', left)
    return () => {
      document.removeEventListener('visibilitychange', left)
      scrolling.current?.finish()
    }
  }, [])
  const lastDuoPages = useRef(false)
  const history = useRef([])
  const touch = useRef(null)
  const dismissing = useRef(false) // this tap only clears the selection
  const active = useRef(false)
  const [prefs, setPrefs] = useState(() => preferences(state.key))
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
  const [shown, setShown] = useState(0) // counts the chapters opened. loading can stay false when one was ready.
  const [page, setPage] = useState({ page: 1, pages: 1 })
  const [target, setTarget] = useState(() => ({ index: spine(initial, ends), position: initial }))
  const bookmarkKey = state.key + ':bookmarks'
  const [bookmarks, setBookmarks] = useState(() => activeItems(bookmarkKey))
  const clippingKey = state.key + ':clippings'
  const [clips, setClips] = useState(() => activeItems(clippingKey))
  // Each clipping in this chapter with its place on the page: [clip, range].
  const painted = useRef([])
  // A selection that goes on from another page, where iOS only gets the part on this one:
  // { rest: its end over there, word: the word at the edge here, back: the other page is the next one }.
  const carried = useRef(null)
  const [passage, setPassage] = useState(null) // the selected text, for the bar at it
  const [openClip, setOpenClip] = useState(null) // a tapped clipping: { id, box }
  const [noting, setNoting] = useState(null) // the clipping whose note is being written
  const [saving, setSaving] = useState(false) // its note is on the way to the server
  const [clipped, setClipped] = useState('') // for screen readers
  const [syncMessage, setSyncMessage] = useState('')
  const search = useSearch(book)
  const searched = useRef() // the result the page shows
  const byKey = useRef(false) // the search was opened with the keyboard
  useEffect(() => { if (!panel) byKey.current = false }, [panel])
  const { place, fraction, status, conflict, resolve, sync, save } = usePosition(book, setTarget, warn)
  // An imported font can arrive after the page was placed. It moves the text, so the page is placed again at once,
  // before a scroll can note a place in the moved text.
  const [fonts, saveFonts] = useFonts(prefs.family, warn, show => {
    scrolling.current?.finish()
    show()
    relayout()
  })
  useDisplay(prefs, !panel)
  const { index } = target
  // Set with each page, so while another chapter loads they stay as they were. A file alone does not tell its entry.
  const { entry } = page
  const title = entry?.label || (page.index >= 0 ? t('reading.chapter', { number: page.index + 1 }) : '')
  const duoPages = box => duo && getComputedStyle(box).columnCount === '2'
  const currentPlace = (box, chapter) => visiblePlace(box, chapter, index, ends, duoPages(box))
  // Two pages can show a bookmark that was added when its page was on the other side, or alone.
  const bookmarkAt = ({ progress, left }) => bookmarks.find(b => b.xpath === progress) ?? bookmarks.find(b => b.xpath === left)
  const marked = bookmarkAt(page)
  active.current = !panel && !loading && !!current.current && !conflict
  useReadingTime(state, active)
  useEffect(() => { window.dispatchEvent(new Event('reader-active')) }, [panel, loading, conflict, error])

  function drop() {
    clearTimeout(scrolling.current?.timer)
    scrolling.current = null
  }

  function saveScrolled() {
    const place = scrolling.current?.place
    drop()
    if (!place) return
    unmark()
    visible.current = place
    lastOffset.current = null // unknown: a bounce can end where the page was before
    save(place)
    const position = { ...place, left: place.progress }
    setPage(page => ({ ...page, ...position }))
    return position
  }

  // The words a search went to are marked until the page is turned.
  function unmark() {
    searched.current = null
    markFound()
  }

  // Place the current chapter again at the place being read, e.g. after its layout changed.
  function replace(box) {
    saveScrolled()
    box.style.setProperty('--page-height', box.clientHeight + 'px')
    // A percentage alone falls on other words in each layout, so then the first words on the page are kept.
    if (!restore(box, current.current, index, ends, visible.current, duoPages(box))) visible.current = null
    updatePage()
  }

  const awaited = useRef(new WeakSet()) // font files
  const latest = useRef()
  latest.current = relayout // the chapter or the screen can have changed when a font arrives
  function relayout() {
    if (!current.current?.readable) return
    lastDuoPages.current = duoPages(view.current) // these are in place already, so they need not fade in
    replace(view.current)
    paint(painted.current) // the marks in a drawing are placed by its letters
    if (!panel) markFound(current.current, searched.current)
    // A font just chosen loads while the text shows in another one. Its bold and italic can come later than the rest, and each
    // of them moves the text, so the page is placed again each time.
    for (const face of document.fonts) {
      if (face.status !== 'loading' || awaited.current.has(face)) continue
      awaited.current.add(face)
      face.loaded.then(() => latest.current(), () => {})
    }
  }

  // The last contents entry that has started. Before the first one of a file, the one before goes on, unless there is no text yet.
  function entryWhere(started) {
    const chapter = current.current
    const anchor = item => item.fragment && chapter.fragments.get(item.fragment)
    const last = toc.findLast(item => item.index < index || (item.index === index && (!anchor(item) || started(anchor(item)))))
    const first = last?.index !== index && toc.find(item => item.index === index)
    return first && opensFile(chapter, anchor(first)) ? first : last
  }

  function updatePage(moved = false) {
    const box = view.current
    const chapter = current.current
    if (!chapter?.readable) return
    const info = metrics(box)
    lastOffset.current = info.offset
    lastExtent.current = info.extent
    lastLayout.current = layout(box)
    // A page turn while the text still scrolls is newer than the place that waits for the pause.
    if (moved) {
      drop()
      unmark()
    }
    const position = { ...currentPlace(box, chapter), start: startShows(box, chapter) }
    // A new layout keeps the place it was laid out for: the top of its page can be before it, and each fold would go further back.
    if (moved || !visible.current) visible.current = position
    if (android) hideBefore(box)
    const { right, bottom } = box.getBoundingClientRect()
    const entry = entryWhere(anchor => {
      const rect = anchor.getClientRects()[0]
      return !rect || (info.paged ? rect.left < right - 1 : rect.top < bottom)
    })
    const left = duoPages(box) ? visiblePlace(box, chapter, index, ends).progress : position.progress
    setPage({ ...info, ...position, left, entry, index })
    // A book new to the library is saved on opening, so it shows in the Library before a page turn.
    if (moved || (!place.current && state.session && state.metadata)) save(position)
    return { ...position, left }
  }

  // A chapter that loads. ahead: before it is opened.
  function load(index, ahead) {
    const item = { prefs, wanted: true, media: [] }
    if (ahead) item.opened = new Promise(done => { item.open = done })
    item.chapter = book.chapter(index, prefs, item)
    item.chapter.catch(() => {}) // told when it is opened
    return item
  }

  function discard(item) {
    item.wanted = false
    item.open?.()
    item.chapter.then(chapter => chapter.dispose(), () => {})
  }

  // The next and the previous chapter wait here, so turning to them shows no empty page.
  const prepared = useRef(new Map())
  useEffect(() => () => prepared.current.forEach(discard), [])
  function prepare() {
    for (const i of [index + 1, index - 1]) {
      if (i < 0 || i >= total || prepared.current.has(i)) continue
      const item = load(i, true)
      prepared.current.set(i, item)
      // It is tried again when it is opened.
      item.chapter.catch(() => { if (prepared.current.get(i) === item) prepared.current.delete(i) })
    }
  }
  // Those that are not near this chapter, or were made for other settings or another screen.
  function release() {
    for (const [i, item] of prepared.current) {
      if (Math.abs(i - index) < 2 && sameChapter(item.prefs, prefs) && item.media.every(([query, matched]) => query.matches === matched)) continue
      discard(item)
      prepared.current.delete(i)
    }
  }

  useEffect(() => {
    let live = true, timer
    const box = view.current
    drop() // the new text has its own place
    setLoading(true)
    warn('')
    const position = visible.current = target.fragment ? { fragment: target.fragment } : target.position
    release()
    const item = prepared.current.get(index) ?? load(index)
    prepared.current.delete(index)
    item.open?.()
    item.chapter.then(async chapter => {
      if (!live) return
      current.current = chapter
      chapter.fonts.forEach(font => document.fonts.add(font))
      box.style.setProperty('--page-height', box.clientHeight + 'px')
      // The flick that turned the page still moves the box, on into this text. That stops when the box cannot scroll for a moment.
      const flicked = prefs.continuous && (android || isIos())
      if (flicked) box.style.overflow = 'hidden'
      box.replaceChildren(chapter.content)
      keepDrawings(box)
      const readable = chapter.nodes.filter(entry => !entry.node.parentElement.closest('[style*="display: none"]'))
      if (prefs.focus) boldWordStarts(readable)
      aimAnchors(box, chapter)
      box.getBoundingClientRect()
      await document.fonts.ready
      if (!live) return
      chapter.readable = readable
      const found = restore(box, chapter, index, ends, position, duoPages(box))
      if (target.backward) {
        box.scrollTop = box.scrollHeight
        box.scrollLeft = box.scrollWidth
      }
      visible.current = null
      updatePage(target.moved)
      searched.current = target.found
      // A heading or bookmark can be further down the page than its first words. A new layout keeps what was jumped to.
      if (found) visible.current = position
      if (flicked) requestAnimationFrame(() => requestAnimationFrame(() => { if (live) box.style.overflow = '' }))
      setLoading(false)
      setShown(count => count + 1)
      timer = setTimeout(prepare, 100) // once this page is on the screen
    }).catch(e => {
      if (!live) return
      box.style.overflow = ''
      warn(e.message)
      setPage(page => ({ ...page, index, entry: toc.findLast(item => item.index <= index) }))
      setLoading(false)
    })
    return () => {
      live = false
      clearTimeout(timer)
      discard(item)
      current.current = null
      setPassage(null) // selected in the text that goes
      box.style.overflow = ''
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
      // The observer also calls once at the start. The page is in its place then, unless its size changed while the chapter loaded.
      if (layout(box) === lastLayout.current && box.style.getPropertyValue('--page-height') === box.clientHeight + 'px') return
      // Until the page is placed again, a scroll is the browser's, even if the old size comes back.
      lastLayout.current = ''
      if (opening) box.style.opacity = '0'
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        replace(box)
        if (opening) fadeFrame = requestAnimationFrame(() => { box.style.opacity = '1' })
      })
    })
    observer.observe(box)
    return () => { observer.disconnect(); cancelAnimationFrame(frame); cancelAnimationFrame(fadeFrame); box.style.opacity = '1' }
  }, [loading, target, duo])

  const unlock = useRef()
  // Android makes the screen shorter for the keyboard. The page keeps its height, or it would be laid out again and move.
  const typing = !!noting || (android && panel === 'Search')
  useLayoutEffect(() => {
    if (!typing) return
    clearTimeout(unlock.current)
    const { style, offsetHeight } = view.current
    style.minHeight = offsetHeight + 'px'
    return () => { unlock.current = setTimeout(() => { style.minHeight = '' }, 500) } // the keyboard is still closing
  }, [typing])

  useEffect(() => {
    if (loading || !current.current?.readable) return
    // The shortest first, so a clipping inside a longer one can be opened.
    painted.current = clips.filter(c => c.spine === index).map(c => [c, passageRange(current.current, c)]).filter(([, range]) => range)
      .sort(([a], [b]) => a.text.length - b.text.length)
    paint(painted.current)
    return () => { painted.current = []; paint([]) }
  }, [clips, loading, target, shown])

  // WebKit leaves the highlights out of text it lays out again while a panel covers the page.
  useEffect(() => { if (!panel) paint(painted.current) }, [panel])

  useEffect(() => {
    if (loading || panel || !current.current?.readable) return
    markFound(current.current, searched.current)
    return () => markFound()
  }, [target, shown, loading, panel])

  useEffect(() => {
    const send = () => syncClips().catch(() => {})
    send()
    window.addEventListener('online', send)
    return () => window.removeEventListener('online', send)
  }, [])

  // The bar follows the selection once it settles. The iOS app has its buttons in the system's own menu,
  // which only needs to know if the text is clipped already: 0 no, 1 yes, 2 with a note.
  // VoiceOver cannot reach that menu, so iOS answers if it is on, and then the bar shows there too.
  useEffect(() => {
    let timer, pressed = false
    const settle = () => {
      const saved = selectedClip(painted.current, carried.current)
      const bar = !(isApp && isIosApp()) || invoke('reader_selection', { clipping: saved ? saved.note ? 2 : 1 : 0 }).catch(() => false)
      clearTimeout(timer)
      timer = setTimeout(async () => {
        if (pressed || !await bar) return
        const found = selectedPassage(current.current)
        const box = found && passageBox(window.getSelection().getRangeAt(0), view.current)
        setPassage(box ? { ...found, box, saved: selectedClip(painted.current, carried.current) } : null)
        if (box) setClipped('') // the same message again is spoken only after a change
      }, 200)
    }
    const press = e => { pressed = e.type === 'pointerdown' && e.pointerType === 'mouse'; if (!pressed) settle() }
    const hide = () => { setPassage(null); settle() }
    settle() // text selected while the chapter was loading
    document.addEventListener('selectionchange', settle)
    document.addEventListener('scroll', hide, true)
    document.addEventListener('pointerdown', press)
    document.addEventListener('pointerup', press)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('selectionchange', settle)
      document.removeEventListener('scroll', hide, true)
      document.removeEventListener('pointerdown', press)
      document.removeEventListener('pointerup', press)
    }
  }, [loading])

  // The selection as it really is, for what is clipped or copied.
  function restoreSelection() {
    if (!carried.current || window.getSelection().isCollapsed) return
    const { startContainer, startOffset, endContainer, endOffset } = wholeSelection(carried.current)
    carried.current = null
    window.getSelection().setBaseAndExtent(startContainer, startOffset, endContainer, endOffset)
  }

  function wholePassage() {
    if (!carried.current) return passage
    restoreSelection()
    return selectedPassage(current.current) ?? passage
  }

  function copied() {
    const from = carried.current
    if (!from || window.getSelection().isCollapsed) return
    const { startContainer, startOffset, endContainer, endOffset } = window.getSelection().getRangeAt(0)
    restoreSelection()
    // iOS would show the part on the page before in the margin.
    setTimeout(() => {
      carried.current = from
      window.getSelection().setBaseAndExtent(startContainer, startOffset, endContainer, endOffset)
    })
  }

  // Holding a selection at the end of the page turns it, to select on, and at the start turns it back. A finger on
  // the handles sends no pointer events. The menu opens when it lifts: Android sends contextmenu then, and Reader.swift reader-menu.
  // Safari on iPhone and iPad sends nothing, so there the page turns only while the finger still moves the selection.
  useEffect(() => {
    const droid = /android/i.test(navigator.userAgent) // in the browser too
    const ios = isIos(), touch = ios || droid
    let timer, since, moved = 0, last, turned, back, held = touch, place = view.current.scrollLeft
    const reached = lines => held && pageEdge(current.current, view.current, place, back, lines)
    const stop = () => { clearTimeout(timer); timer = null; moved = 0 }
    const put = (...ends) => {
      window.getSelection().setBaseAndExtent(...ends)
      last = window.getSelection().getRangeAt(0).cloneRange()
    }
    const keep = edge => {
      const { startContainer, startOffset, endContainer, endOffset } = window.getSelection().getRangeAt(0)
      if (!back) put(startContainer, startOffset, ...edge)
      // A mouse goes on from the end that stays.
      else if (held === 'mouse') put(endContainer, endOffset, ...edge)
      else put(...edge, endContainer, endOffset)
    }
    // Android scrolls along with the selection, between two pages, so the page's own place is kept.
    const scrolled = () => {
      const { paged, offset, size } = metrics(view.current)
      const between = Math.abs(offset - Math.round(offset / size) * size)
      if (window.getSelection().isCollapsed || (droid && paged && between < 1)) place = view.current.scrollLeft
      else if (droid && paged && between > 2) view.current.scrollLeft = place
    }
    const turnOn = () => {
      stop()
      const at = ios && reached()
      turned = at?.word ?? true // once, until the selection leaves the end of the page
      place = view.current.scrollLeft = turnedOffset(view.current, place, back ? -1 : 1)
      if (!at) return
      // iOS measures a drag from the height of the selection's other end, so it goes on from the edge of this page.
      const { startContainer, startOffset, endContainer, endOffset } = wholeSelection(carried.current)
      carried.current = { rest: back ? [endContainer, endOffset] : [startContainer, startOffset], word: at.word, back }
      put(...at.word)
    }
    const select = () => {
      const before = last, selection = window.getSelection()
      last = selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null
      view.current.toggleAttribute('data-selecting', !selection.isCollapsed)
      if (selection.isCollapsed) { carried.current = null; scrolled() }
      // iOS: the finger is still at the edge, which would select all of the new page. Only the word there is, until the finger moves away.
      if (turned?.length) {
        const [node, offset] = back ? turned : turned.slice(2)
        if (last && (back ? last.startContainer === node && last.startOffset === offset : last.endContainer === node && last.endOffset === offset)) return
        if (reached(true)) return put(...turned)
      }
      const kept = carried.current && last && !last.collapsed && onPage(carried.current)
      if (kept) return put(...kept)
      const still = edge => before?.compareBoundaryPoints(edge, last) === 0
      if (last && held === touch) {
        const start = still(Range.START_TO_START), end = still(Range.END_TO_END)
        if (start && end) return
        // With a finger, a new word or Select all moves both ends; dragging a handle leaves the other.
        if (!start && !end) { turned = false; return stop() }
        if (back !== end) { turned = false; stop() }
        back = end
      } else if (last) {
        const drag = document.createRange()
        drag.setStart(selection.anchorNode, selection.anchorOffset)
        drag.setEnd(selection.focusNode, selection.focusOffset)
        back = drag.collapsed
      }
      const at = reached()
      if (!at) { turned = false; return stop() }
      if (droid && held === touch && !at.past) return
      if (ios && !isApp) {
        const now = Date.now()
        if (now - moved > 500) since = now
        moved = now
        if (!turned && now - since > 700) return turnOn()
      } else if (!turned) timer ??= setTimeout(turnOn, 700)
      // Dragged past the edge, browsers select up to the end of the chapter or the next page.
      // Android would let go of the handle if that changed under the finger.
      if (at.past && !droid) keep(at.end)
    }
    const lift = () => {
      const at = (timer || turned) && reached()
      stop()
      turned = false
      if (at?.past) keep(at.end)
      if (at?.past || droid) view.current.scrollLeft = place
    }
    const press = e => { if (e.pointerType === 'mouse') { held = e.type === 'pointerdown' && 'mouse'; stop() } else held = touch }
    const lifts = ['pointercancel', 'contextmenu', 'reader-menu']
    document.addEventListener('selectionchange', select)
    document.addEventListener('pointerdown', press)
    document.addEventListener('pointerup', press)
    document.addEventListener('scroll', scrolled, true)
    document.addEventListener('copy', copied)
    lifts.forEach(name => window.addEventListener(name, lift))
    return () => {
      stop()
      document.removeEventListener('selectionchange', select)
      document.removeEventListener('pointerdown', press)
      document.removeEventListener('pointerup', press)
      document.removeEventListener('scroll', scrolled, true)
      document.removeEventListener('copy', copied)
      lifts.forEach(name => window.removeEventListener(name, lift))
    }
  }, [])

  // Reader.swift sends which button of the iOS menu was tapped.
  useEffect(() => {
    const chosen = e => {
      restoreSelection()
      const saved = selectedClip(painted.current), found = selectedPassage(current.current)
      if (saved && e.detail !== 'clip') clipActions(saved).find(a => a.id === e.detail).run()
      else if (found && e.detail !== 'remove') clip(found, e.detail === 'note')
    }
    window.addEventListener('reader-clip', chosen)
    return () => window.removeEventListener('reader-clip', chosen)
  })

  function go(item, remember = true) {
    if (conflict) { setPanel(''); return }
    if (remember && current.current?.readable) history.current.push({ index, position: currentPlace(view.current, current.current) })
    if (item.xpath) {
      const position = { progress: item.xpath, percentage: item.percentage }
      item = { index: spine(position, ends), position }
    }
    if (!Number.isInteger(item.index) || item.index < 0 || item.index >= total) return warn(t('reading.missingPassage'))
    setTarget({ ...item, moved: true })
    setPanel('')
  }

  // Where a page turn from the scroll position `from` leads. An unfolded Duo can show any two neighbouring pages, since the
  // passage being read opens on the right, so there the turn counts from the page on the left. The column before page 1 is empty.
  function turnedOffset(box, from, direction) {
    const { size } = metrics(box)
    const step = duoPages(box) ? size / 2 : size
    const to = Math.round(from / step) * step + direction * size
    return step < size && to < 0 ? from : to
  }

  function turn(direction, keyboard = false) {
    if (panel || menu || tapped || noting || loading || document.hidden || conflict || window.getSelection()?.isCollapsed === false) return
    if (!keyboard) setControls(false)
    const box = view.current
    const { paged, offset, size } = metrics(box)
    if (paged) box.scrollLeft = turnedOffset(box, offset, direction)
    else box.scrollTop += direction * Math.max(1, size - prefs.size * 2)
    // Pulled past the end of a chapter, iOS reports an offset out of range. The way back from there is no page turn.
    if ((metrics(box).offset - offset) * direction > 1) return updatePage(true)
    const next = index + direction
    if (next >= 0 && next < total) go({ index: next, backward: direction < 0 }, false)
    else if (next === total && current.current?.readable) {
      updatePage(true) // or the scroll to the end would be saved after this
      save({ progress: place.current.progress, percentage: 1 })
    }
  }

  // Back to the start of the book text, so the next swipe reads the new page.
  function turnTo(direction) {
    turn(direction, true)
    view.current.focus({ preventScroll: true })
  }

  function back() {
    if (saving) return
    if (noting) closeNote()
    else if (tapped) setOpenClip(null)
    else if (menu) setMenu(false)
    else if (panel) closePanel()
    else if (history.current.length) go(history.current.pop(), false)
    else close()
  }

  useEffect(() => {
    const key = e => {
      if (e.detail === 'back' || e.key === 'Escape') { e.preventDefault(); return back() }
      // Not over another panel, where the new name of a bookmark would be lost.
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key?.toLowerCase() === 'f' && !noting && !conflict && (!panel || panel === 'Search')) {
        e.preventDefault()
        byKey.current = true
        flushSync(() => {
          setMenu(false)
          setOpenClip(null)
          deselect()
          setPanel('Search')
        })
        search.field.current?.focus()
        return search.field.current?.select()
      }
      if (panel || noting || e.target.closest?.('input,select,textarea')) return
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

  // Anywhere, since the browser can give the text a tap that began beside it.
  useEffect(() => {
    const down = () => {
      touch.current = null // a mouse has no touchstart to replace the last touch
      dismissing.current = !window.getSelection().isCollapsed
    }
    document.addEventListener('pointerdown', down)
    return () => document.removeEventListener('pointerdown', down)
  }, [])

  function tap(e) {
    if (e.target.closest('button')) return // for TalkBack, it turns the page itself
    const link = e.target.closest('a')
    if (link) { e.preventDefault(); return go(current.current.links[link.dataset.link]) }
    if (!window.getSelection().isCollapsed || touch.current?.swiped || dismissing.current) return
    // Beside the page lies the text of the next one, cut off.
    const hit = view.current.contains(e.target) && painted.current.find(([, range]) => covers(range, e.clientX, e.clientY))
    const box = hit && passageBox(hit[1], view.current)
    if (box) {
      setClipped('')
      return setOpenClip({ id: hit[0].id, box })
    }
    const rect = pageBox(view.current)
    const x = (e.clientX - rect.left) / rect.width
    if (x > 1/3 && x < 2/3) return setControls(!controls)
    if (touchTurns && !touch.current?.early) turn(x > 0.5 ? 1 : -1)
  }

  function swipe(e) {
    const start = touch.current
    if (!start || start.early || !window.getSelection().isCollapsed) return
    const dx = e.changedTouches[0].clientX - start.x
    const dy = e.changedTouches[0].clientY - start.y
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 48) return
    start.swiped = true
    if (Math.abs(dx) > Math.abs(dy) * 1.5) {
      if (touchTurns) turn(dx < 0 ? 1 : -1)
    } else if (prefs.continuous && ((dy < 0 && start.bottom) || (dy > 0 && start.top))) turn(dy < 0 ? 1 : -1)
  }

  function change(next) {
    scrolling.current?.finish()
    deselect() // its bar would stay where the text was
    if (next.family !== prefs.family) showAdded.current = false
    if (added.error) setAdded({})
    const saved = savePreferences(prefs, next, state.key)
    setPaper(saved.paper)
    // Focus Reading splits the text. Most other settings are only styles, so the chapter stays, with its pictures.
    if (!sameChapter(saved, prefs) || saved.focus !== prefs.focus || (!loading && !current.current?.readable)) {
      setPrefs(saved)
      return setTarget({ index, position: visible.current ?? place.current, found: loading ? target.found : searched.current })
    }
    flushSync(() => { setPrefs(saved); warn('') })
    relayout()
  }

  // Reading goes on while the files are picked and saved. A font chosen meanwhile stays.
  const chooseFont = useRef()
  const showAdded = useRef(false)
  // For the Appearance sheet, which can be closed and opened again meanwhile: { adding, error }.
  const [added, setAdded] = useState({})
  useEffect(() => {
    chooseFont.current = family => change({ ...prefs, family })
    return () => { chooseFont.current = null }
  })
  function closePanel() {
    setPanel('')
    if (added.error) setAdded({})
  }
  const open = useRef()
  open.current = panel
  // What went wrong is told in the sheet, or on the page once the sheet is closed.
  async function addFonts(files) {
    let problem = ''
    showAdded.current = true
    setAdded({ adding: true })
    try {
      const family = await saveFonts(files)
      if (showAdded.current) chooseFont.current?.(family)
    } catch (e) { problem = e?.message || String(e) }
    const inSheet = open.current === 'Appearance'
    setAdded(inSheet ? { error: problem } : {})
    if (problem && !inSheet) warn(problem)
  }

  async function manual() {
    setSyncMessage('')
    window.dispatchEvent(new Event('reader-time-flush'))
    await sync()
    try {
      await syncMarks(state, 'bookmarks')
      setBookmarks(activeItems(bookmarkKey))
      await syncClips()
      await syncTime(state)
    } catch (e) { setSyncMessage(t('reading.sync.extraFailed', { reason: translateError(e.message) })) }
  }

  function edit(item) {
    try {
      editMark(bookmarkKey, item)
      setBookmarks(activeItems(bookmarkKey))
    } catch { warn(t('reading.saveFailed')) }
  }

  function bookmark() {
    // While the text still scrolls, the page and the button are from before. The button only removes its own bookmark.
    const at = scrolling.current?.finish() ?? page
    const found = bookmarkAt(at)
    if (found) return found === marked && edit({ id: found.id, deleted: 1 })
    const xpath = at.progress
    if (!xpath || xpath.length > 512) return warn(t('reading.cannotBookmark'))
    const summary = bookmarkSummary(current.current, at)
    edit({ id: itemId(xpath), xpath, percentage: at.percentage, si: index, ...summary })
  }

  async function syncClips() {
    if (!state.session) return
    const before = localStorage.getItem(clippingKey)
    await syncMarks(state, 'clippings')
    setClips(activeItems(clippingKey))
    if (localStorage.getItem(clippingKey) === before) return
    window.dispatchEvent(new Event('crosspoint-clippings-saved'))
    if (activeItems(clippingKey).some(c => c.draft && c.draft !== c.note)) warn(t('reading.anotherNoteChanged'))
  }

  // Saved here first; without a connection it waits for the next sync.
  function saveClip(item, message, send = true) {
    try { editMark(clippingKey, item) } catch { throw Error(t('reading.saveFailed')) }
    setClips(activeItems(clippingKey))
    setClipped(message)
    if (send) syncClips().catch(() => {})
  }

  function deselect() {
    window.getSelection().removeAllRanges()
    setPassage(null)
  }

  // For a saved clipping, tapped or selected.
  const clipActions = saved => [
    { id: 'note', title: saved.note ? t('reading.editNote') : t('reading.addNote'), Icon: Pencil, sfSymbol: 'pencil', run: () => { deselect(); setNoting(saved) } },
    { id: 'remove', title: t('reading.removeClipping'), Icon: CircleMinus, sfSymbol: 'minus.circle', destructive: true, run: () => { deselect(); try { saveClip({ id: saved.id, deleted: 1 }, t('reading.clippingRemoved')) } catch (e) { warn(e.message) } } },
  ]

  function clip({ text, start_offset, end_offset }, withNote) {
    if (new TextEncoder().encode(text).length > 4096) return warn(t('reading.tooLong'))
    const created_at = Math.floor(Date.now() / 1000)
    const start = passageRange(current.current, { text, start_offset, end_offset })
    // The page's entry can start below the passage.
    const at = start ? entryWhere(anchor => startsBefore(anchor, start.startContainer, start.startOffset)) : page.entry
    const item = { id: itemId(created_at + text), spine: index, pages: 1, chapter: (at?.untitled ? 'Chapter ' + (at.index + 1) : at?.label ?? '').slice(0, 64), text, start_offset, end_offset, created_at }
    deselect()
    warn('')
    // With a note, both are sent together once the note is closed.
    try { saveClip(item, t('reading.clippingSaved'), !withNote) } catch (e) { return warn(e.message) }
    if (withNote) setNoting(item)
  }

  function closeNote() {
    // A screen reader goes on at the passage.
    const at = passageRange(current.current, noting)?.startContainer.parentElement.closest('p, li, blockquote, h1, h2, h3, h4, h5, h6')
    if (at) {
      at.tabIndex = -1
      at.dataset.focus = '' // for NativeSheet.swift
      setTimeout(() => at.focus({ preventScroll: true }))
    }
    // Closed after both notes were shown: the other device's one stays.
    if (noting.draft && noting.draft !== noting.note) {
      localStorage.setItem(clippingKey, JSON.stringify(marks(clippingKey).map(c => c.id === noting.id ? { ...c, draft: undefined } : c)))
      setClips(activeItems(clippingKey))
      warn('')
    }
    setNoting(null)
    syncClips().catch(() => {})
  }

  async function saveNote(note, again) {
    const saved = marks(clippingKey).find(c => c.id === noting.id)
    if (!saved) throw Error(t('reading.clippingDeleted'))
    if (saved.pending) return saveClip({ ...noting, ...saved, note }, '', false) // closeNote sends it
    if ((saved.note || null) !== (noting.note || null)) {
      setNoting(saved)
      throw Error(changedNote(saved.note))
    }
    // A note on a clipping the server has: it checks that nobody changed the note meanwhile.
    try {
      const result = await api.saveClippingNote(state.session, state.document, saved.id, note, saved.revision ?? 0)
      localStorage.setItem(clippingKey, JSON.stringify(marks(clippingKey).map(c => c.id === saved.id ? { ...c, ...((c.revision ?? 0) <= result.revision && result), draft: undefined } : c)))
      setClips(activeItems(clippingKey))
      window.dispatchEvent(new Event('crosspoint-clippings-saved'))
    } catch (e) {
      if (e.status !== 409 || again) throw e
      await syncClips()
      // An e-reader that sends the clipping again changes its revision, not its note.
      return saveNote(note, true)
    }
  }

  async function confirmNote(note) {
    setSaving(true)
    try { await saveNote(note) } finally { setSaving(false) }
    // Only spoken when the passage already has the focus: NativeSheet.swift sends the event then.
    const say = () => setTimeout(() => setClipped(t('reading.noteSaved')), 500)
    if (nativeSheets()) window.addEventListener('crosspoint-sheet-closed', say, { once: true })
    else say()
  }

  const tapped = openClip && clips.find(c => c.id === openClip.id)

  // On iOS the top buttons and their menus are the system ones, as on the book page;
  // the HTML ones below are hidden there.
  const syncItem = state.session ? [{ id: 'sync', title: t('reading.sync.now'), sfSymbol: 'arrow.triangle.2.circlepath', subtitle: syncMessage || status }] : []
  useNativeButton('reader-close', { sfSymbol: 'xmark', anchor: 'topLeading', label: t('reading.closeReader'), level: 1, hidden: !controls }, close)
  useNativeButton('reader-back', { sfSymbol: 'arrow.uturn.backward', anchor: 'topLeading', label: t('reading.backToPassage'), level: 1, hidden: !controls || !history.current.length }, back)
  useNativeButton('reader-tools', { sfSymbol: 'ellipsis', anchor: 'topTrailing', label: t('reading.tools'), level: 1, hidden: !controls, menu: [...tools.map(([id,, sfSymbol]) => ({ id, title: panelTitles[id], sfSymbol })), ...syncItem] },
    () => {}, id => id === 'sync' ? manual() : setPanel(id))
  useNativeButton('reader-appearance', { sfSymbol: 'textformat', anchor: 'topTrailing', label: t('reading.appearance'), level: 1, hidden: !controls }, () => setPanel('Appearance'))
  useNativeButton('reader-bookmark', { sfSymbol: marked ? 'bookmark.fill' : 'bookmark', anchor: 'topTrailing', label: marked ? t('reading.removeBookmark') : t('reading.addBookmark'), level: 1, hidden: !controls },
    () => { if (!loading && current.current) bookmark() })

  return <>
    <div inert={!!panel} className={`reader-page-frame relative mx-auto flex min-h-0 w-full flex-1 flex-col ${spread ? 'reader-spread' : ''} ${duo && spread ? 'reader-duo-spread' : ''} ${duo ? 'reader-duo' : ''}`}
      style={{ paddingTop: `max(${prefs.margin}px, 3.5rem, calc(66px - var(--safe-top)))` }}>
      {/* The page keeps room for these controls, so showing them never moves the text: 3.5rem below the safe area, and at least 66px from the top, where iOS puts its buttons in landscape. */}
      {controls && <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex items-center gap-2 px-3 pt-1">
        <div className="native-hide reader-glass pointer-events-auto flex min-w-0 rounded-full">
          <button className={icon} aria-label={t('reading.closeReader')} onClick={close}><X className="size-5" /></button>
          {!!history.current.length && <button className={icon} aria-label={t('reading.backToPassage')} onClick={back}><ArrowLeft className="size-5" /></button>}
        </div>
        <div className="flex-1" />
        <div className="native-hide reader-glass pointer-events-auto flex min-w-0 rounded-full">
          <button className={icon} aria-label={marked ? t('reading.removeBookmark') : t('reading.addBookmark')} disabled={loading || !current.current} onClick={bookmark}><Bookmark className="size-5" fill={marked ? 'currentColor' : 'none'} /></button>
          <button className={icon} aria-label={t('reading.appearance')} onClick={() => { setMenu(false); setPanel('Appearance') }}><Type className="size-5" /></button>
          <button ref={toolsButton} className={icon} aria-label={t('reading.tools')} aria-expanded={menu} onClick={() => setMenu(!menu)}><MoreHorizontal className="size-5" /></button>
        </div>
      </div>}
      {controls && menu && <>
        <button type="button" aria-label={t('reading.closeTools')} className="absolute inset-0 z-20" onClick={() => setMenu(false)} />
        <div role="group" aria-label={t('reading.tools')} className="reader-glass absolute top-14 right-3 z-20 w-64 max-w-[calc(100%-1.5rem)] overflow-hidden rounded-[22px] py-1.5">
          {tools.map(([name, Icon]) =>
            <button key={name} className={item} onClick={() => { setMenu(false); setPanel(name) }}><Icon className="size-5 shrink-0" />{panelTitles[name]}</button>)}
          {state.session && <>
            <div className="mx-4 my-1.5 border-t border-stone-950/10" />
            <button className={item} disabled={syncing} onClick={async () => { setSyncing(true); await manual(); setSyncing(false) }}>
              <RefreshCw className={`size-5 shrink-0 ${syncing ? 'motion-safe:animate-spin' : ''}`} />
              <span className="min-w-0">{t('reading.sync.now')}<span role="status" className="block truncate text-xs text-stone-500">{syncing ? t('reading.sync.syncing') : syncMessage || status}</span></span>
            </button>
          </>}
        </div>
      </>}
      {/* Floats over the page, clear of the top buttons, like a system banner. */}
      {conflict && <div className="pointer-events-none absolute inset-x-0 bottom-10 z-30 flex justify-center px-3">
        <div role="alert" className="reader-glass pointer-events-auto w-full max-w-sm rounded-3xl p-4 text-sm">
          <p className="text-center">{t('reading.conflict', { device: conflict.device || t('reading.anotherDevice'), percent: Math.round(conflict.percentage * 100) })}</p>
          <div className="mt-3 grid grid-cols-2 gap-2 font-semibold">
            <button className="min-h-11 rounded-full bg-stone-950/5 active:bg-stone-950/10" onClick={() => resolve(false)}>{t('reading.keepPlace')}</button>
            <button className="min-h-11 rounded-full bg-brand-500 text-white active:bg-brand-600" onClick={() => resolve(true)}>{t('reading.resumeThere')}</button>
          </div>
        </div>
      </div>}
      {error && <p {...paperColors(prefs.paper)} role="alert" className="px-4 py-2 text-sm text-red-700">{error}</p>}
      {loading && <p {...paperColors(prefs.paper)} role="status" className="absolute top-1/2 self-center text-stone-900">{t('reading.loadingChapter')}</p>}
      {/* Taps and swipes count in the margins too; reader.css makes them reach the sides of a wide window. */}
      <div className="reader-page-holder flex min-h-0 flex-1" style={{ paddingInline: prefs.margin, paddingBottom: 4 }}
        onClick={tap}
        onTouchStart={e => {
          const { offset, extent, size } = metrics(view.current)
          // early: the touch began before the chapter was there, so it turns no page in it.
          touch.current = { early: loading, x: e.touches[0].clientX, y: e.touches[0].clientY, top: offset <= 0, bottom: offset + size >= extent - 1 }
        }} onTouchEnd={swipe}>
        {/* Only for TalkBack, where a swipe goes to the next paragraph instead of turning the page. */}
        {android && <button className="sr-only" onClick={() => turnTo(-1)}>{t('reading.previousPage')}</button>}
        <article ref={view} {...paperColors(prefs.paper)} tabIndex={0} aria-label={t('reading.bookText')} lang={book.language || undefined} style={typography(prefs)}
          onScroll={() => {
            const box = view.current
            // Text that gets shorter as a font arrives can scroll the page to its new end. That is no page turn either.
            const { offset, size, extent, paged } = metrics(box)
            if (extent < lastExtent.current - 1 && offset + size >= extent - 1 && layout(box) === lastLayout.current) return relayout()
            // A resize can scroll the page before it is placed again, and iOS bounces past both ends. Neither is a page turn.
            const steady = () => {
              const { offset, size, extent } = metrics(box)
              return layout(box) === lastLayout.current && offset >= 0 && offset + size <= extent + 1
            }
            if (scrolling.current?.place && !steady()) return
            const moved = () => !loading && !conflict && current.current?.readable && steady() && metrics(box).offset !== lastOffset.current
            drop()
            if (paged) {
              // TalkBack centers a short text, which can stop between two pages.
              const page = Math.round(offset / size) * size
              if (android && Math.abs(page - offset) > 1) box.scrollLeft = page
              if (moved()) updatePage(true)
              return
            }
            // Continuous scroll saves once the scrolling pauses, not on every frame.
            const place = moved() && { ...currentPlace(box, current.current), start: startShows(box, current.current) }
            const finish = () => {
              if (!steady()) return saveScrolled()
              // The text can have moved on since the last event.
              drop()
              if (moved()) return updatePage(true)
            }
            scrolling.current = { finish, timer: setTimeout(finish, 200), place }
          }}
          className={`reader-text min-w-0 flex-1 text-stone-900 ${prefs.continuous ? 'overflow-y-auto' : 'paged'} ${boldText(prefs) ? 'reader-bold' : ''}`} />
        {android && <button className="sr-only" onClick={() => turnTo(1)}>{t('reading.nextPage')}</button>}
      </div>
    </div>
    {controls && <div {...paperColors(prefs.paper)} className={`reader-status reader-page-frame pointer-events-none select-none absolute inset-x-0 bottom-0 mx-auto flex items-start gap-3 text-xs text-stone-500 tabular-nums ${spread ? 'reader-spread' : ''}`} style={{ paddingInline: prefs.margin + 12 }}>
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <span className="shrink-0">{conflict ? t('reading.sync.paused') + ' · ' : ''}{page.page} / {page.pages} · {t('reading.percent', { value: Math.round(fraction * 100) })}</span>
    </div>}
    <p role="status" aria-live="assertive" className="sr-only">{clipped}</p>
    {passage && !noting && <ClippingMenu box={passage.box} entries={passage.saved ? clipActions(passage.saved) : [
      { id: 'clip', title: t('reading.addClipping'), Icon: Quote, run: () => clip(wholePassage()) },
      { id: 'note', title: t('reading.addNote'), Icon: Pencil, run: () => clip(wholePassage(), true) },
    ]} />}
    {tapped && <ClippingMenu box={openClip.box} onClose={() => setOpenClip(null)} entries={clipActions(tapped)} />}
    {noting && <NoteSheet clip={noting} saving={saving} onSave={confirmNote} onClose={closeNote} />}
    {panel && <Panels key={panel} panel={panel} close={closePanel} entry={entry} links={current.current?.links ?? []}
      book={book} go={go} prefs={prefs} fonts={fonts} added={added} addFonts={addFonts} change={change} bookmarks={bookmarks} edit={edit} search={{ ...search, focus: !search.query || byKey.current }} duo={duo}
      />}
  </>
}
