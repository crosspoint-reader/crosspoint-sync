import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { impactFeedback } from '@tauri-apps/plugin-haptics'
import { Trans } from 'react-i18next'
import { BookOpen, ChevronLeft, ChevronRight, Merge, Plus, Search, Smartphone, Star } from 'lucide-react'
import { OpenEpub, ReadBook, ReaderSheet, catalogSearchHref, fileBook, libraryBook, libraryMatchKey, localEpubs, usePhoneFiles } from './ReadBook.jsx'
import { isApp } from './api.js'
import { t, translateError } from './i18n.js'
import { loadCatalogs } from './catalogs.js'
import { useShowCrossPaper } from './CrossPaper.jsx'
import { RATING_WORDS, StarRating, decimal, firstDuplicate, hold, norm, useRating } from './Book.jsx'
import { useSheet } from './tabbar.js'
import { nativeSheets, useNativeSheet } from './nativeSheet.js'
import { BackBar, Card, FadeIn, SHELVES, STATUS, OfflineNote, Sheet, Cover, EmptyAction, EmptyState, ProgressBar, PageSearch, ago, arrowButton, haptic, pct } from './ui.jsx'

const h1 = 'pr-24 font-display text-[2.125rem]/11 font-semibold text-title'
const h2 = 'font-display text-xl font-semibold text-stone-900'

// epub: the book's copy on this phone, if there is one.
function ReadingCard({ session, book, epub, onRead }) {
  return (
    // The title link covers the whole card, cover included; the footer sits above it so Read stays
    // tappable. The texture sits behind the content, so the text column needs no positioning.
    <div className="relative isolate rounded-xl bg-surface ring-1 ring-stone-950/5">
      <div aria-hidden="true" className="paper-grain pointer-events-none absolute inset-0 -z-10 rounded-xl opacity-[0.04]" />
      <div aria-hidden="true" className="dot-field-sm pointer-events-none absolute inset-y-0 right-0 -z-10 w-1/2 rounded-r-xl text-stone-200 [mask-image:linear-gradient(to_left,black,transparent)]" />
      <div className="flex items-start gap-4 p-3.5 md:gap-6 md:p-5">
        <Cover session={session} book={book} className="w-24" />
        <div className="flex min-w-0 flex-1 flex-col self-stretch">
          <h2 className="line-clamp-2 font-display text-lg/snug font-semibold text-stone-900 md:text-xl/snug">
            <a href={`#/book/${book.document}`} className="outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:underline">{book.title || book.filename || t('common.untitledBook')}</a>
          </h2>
          <p className="truncate text-sm text-stone-500">{book.author}</p>
          <div className="mt-auto pt-3 md:max-w-md">
            <div className="mb-1.5 flex justify-between text-xs tabular-nums text-stone-500">
              <span className="font-semibold text-brand-600">{book.history_only ? t('library.history') : pct(book.percentage)}</span>
              <span>{ago(book.timestamp)}</span>
            </div>
            {!book.history_only && <ProgressBar value={book.percentage} />}
          </div>
        </div>
      </div>
      {epub && !book.history_only && (
        <div className="relative z-10 flex min-h-11 items-center gap-2 border-t border-stone-100 px-4 text-sm text-stone-500 md:px-6">
          <Smartphone className="size-4" /><span className="flex-1">{t('library.onThisPhone')}</span><ReadBook session={session} file={epub} onRead={onRead} />
        </div>
      )}
    </div>
  )
}

function coverLabel(b) {
  const title = b.title || b.filename || t('common.untitledBook')
  const book = b.author ? t('library.titleByAuthor', { title, author: b.author }) : title
  return b.history_only ? t('library.coverHistory', { book }) : t('library.coverRead', { book, progress: pct(b.percentage) })
}

const scrollTimelines = globalThis.CSS?.supports?.('animation-timeline: view()')

// The books you are reading: one in the middle, the others tucked behind it on both sides.
// findEpub: finds a book's copy on this phone, once the files are listed.
function ReadingCarousel({ session, books, findEpub, onRead }) {
  const list = useRef(null)
  const [middle, setMiddle] = useState(books[0].document)
  const [inside, setInside] = useState(false) // the keyboard focus is in the list
  // The last read starts in the middle, so the older half goes to its left.
  const left = Math.floor((books.length - 1) / 2)
  const order = [...books.slice(books.length - left), ...books.slice(0, books.length - left)]
  const ids = order.map((b) => b.document).join()

  // Books are one item width apart. Their tilt follows the scroll in CSS (.carousel-item); a
  // browser without scroll timelines only gets their size and order, set here.
  const place = () => {
    // No width while the page is hidden.
    const at = list.current.scrollLeft / (list.current.children[0].offsetWidth || 1)
    if (!scrollTimelines) [...list.current.children].forEach((item, i) => {
      const away = Math.min(2, Math.abs(i - at))
      item.firstElementChild.style.transform = `scale(${1 - 0.18 * away})`
      item.style.zIndex = Math.round(100 - 5 * Math.abs(i - at))
    })
    setMiddle(order[Math.max(0, Math.min(order.length - 1, Math.round(at)))].document)
  }
  useLayoutEffect(() => {
    list.current.scrollLeft = left * list.current.children[0].offsetWidth
    place()
  }, [ids])

  // Not drawn again when only the middle book changes.
  const covers = useMemo(() => order.map((b) => <Cover session={session} book={b} moves className="w-full" />), [books, session])
  const book = books.find((b) => b.document === middle) ?? books[0]
  const epub = !book.history_only && findEpub?.(book)
  const at = order.indexOf(book)
  const show = (i) => list.current?.children[i]?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  // From the focused cover, not the middle, so a held key keeps moving while it scrolls.
  const onKeyDown = (e) => {
    const from = [...list.current.children].indexOf(e.target.closest('li'))
    const to = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: order.length - 1 }[e.key]
    if (to === undefined || e.altKey || e.ctrlKey || e.metaKey) return
    e.preventDefault()
    show(to)
    list.current.children[to]?.querySelector('a').focus({ preventScroll: true })
  }
  // A mouse brings a cover to the front first; a finger, which can swipe, opens any book.
  const onClick = (e, i) => {
    if (i === at || e.metaKey || e.ctrlKey || e.shiftKey || !matchMedia('(hover: hover) and (pointer: fine)').matches) return
    e.preventDefault()
    show(i)
  }
  // The cover that Tab or a screen reader moves to comes to the middle. A mouse press waits for its click.
  // A frame later: Safari stops a scroll that starts during the focus event.
  const onFocus = (e, i) => {
    const link = e.currentTarget
    requestAnimationFrame(() => {
      if (document.activeElement === link && (!matchMedia('(hover: hover) and (pointer: fine)').matches || link.matches(':focus-visible'))) show(i)
    })
  }
  const canRead = useRemembered('crosspoint-library-read', findEpub ? books.some((b) => findEpub(b)) : undefined)
  // aria-disabled, so the keyboard focus stays on the button at either end.
  const arrow = (step, label, Icon) => books.length > 1 && (
    <button type="button" aria-label={label} aria-disabled={!order[at + step]} onClick={() => show(at + step)} className={`${arrowButton} pointer-events-auto hidden! aria-disabled:opacity-30 md:grid!`}>
      <Icon className="size-5" />
    </button>
  )
  return (
    <div className={`carousel -mx-4 grid grid-cols-1 md:-mx-8 lg:-mx-12 ${canRead ? '-mb-3 grid-rows-[calc(var(--cover)*1.5+2.75rem)_auto_3rem]' : 'grid-rows-[calc(var(--cover)*1.5+2.75rem)_auto]'}`}>
      <ul ref={list} onScroll={place} onKeyDown={onKeyDown} onFocus={() => setInside(true)} onBlur={(e) => setInside(e.currentTarget.contains(e.relatedTarget))} className="isolate col-start-1 row-span-full row-start-1 flex snap-x snap-mandatory overflow-x-auto pt-6 [scrollbar-width:none] before:w-[calc(50%-var(--step)/2)] before:shrink-0 after:w-[calc(50%-var(--step)/2)] after:shrink-0">
        {order.map((b, i) => (
          <li key={b.document} className="carousel-item relative w-(--step) shrink-0 snap-center">
            {/* Tab enters the list at the middle cover, then goes through the others. */}
            <a href={`#/book/${b.document}`} tabIndex={inside || i === at ? 0 : -1} onClick={(e) => onClick(e, i)} onFocus={(e) => onFocus(e, i)} aria-label={coverLabel(b)} className="relative mx-[calc((var(--step)-var(--cover))/2)] block rounded-md bg-stone-200 shadow-lg ring-offset-stone-50 outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2">
              <FadeIn books={[b]} className="relative">{covers[i]}</FadeIn>
            </a>
            {/* In the list, so a screen reader gets it right after its book. */}
            {i === at && epub && <div className="absolute bottom-0 left-1/2 flex -translate-x-1/2"><ReadBook session={session} file={epub} onRead={onRead} /></div>}
          </li>
        ))}
      </ul>
      {/* Lies over the list, between the covers and Read; a swipe goes through to the list. */}
      <div className="pointer-events-none z-1 col-start-1 row-start-2">
        <div className="flex items-center justify-center gap-3 px-4">
          {arrow(-1, t('library.previousBook'), ChevronLeft)}
          {/* The cover's label says all of this. */}
          <div aria-hidden="true" className="min-w-0 text-center md:w-72">
            <p className="truncate font-display text-base/snug font-semibold text-stone-900 md:text-lg/snug">{book.title || book.filename || t('common.untitledBook')}</p>
            <p className="truncate text-sm text-stone-500">{book.author || '\u00a0'}</p>
          </div>
          {arrow(1, t('library.nextBook'), ChevronRight)}
        </div>
        {/* The bar is as wide as the cover. */}
        <div aria-hidden="true" className="mx-auto mt-3 w-32 text-center text-xs text-stone-500 tabular-nums md:w-44">
          {book.history_only ? t('library.history') : <><ProgressBar value={book.percentage} className="mb-1.5" />{t('library.read', { progress: pct(book.percentage) })}</>}
        </div>
      </div>
    </div>
  )
}

// Your rating as small display-only stars; partial fills for imported halves.
function MiniStars({ value }) {
  return (
    <span className="inline-flex gap-px">
      {[1, 2, 3, 4, 5].map((n) => {
        const fill = Math.min(1, Math.max(0, value - (n - 1)))
        return (
          <span key={n} className="relative">
            <Star className="size-3.5 text-star-empty" strokeWidth={1.5} />
            <Star className="absolute inset-0 size-3.5 text-amber-500" fill="currentColor" strokeWidth={1.5} style={{ clipPath: `inset(0 ${(1 - fill) * 100}% 0 0)` }} />
          </span>
        )
      })}
    </span>
  )
}

// The native rating row sends 1–5, or 0 when the current star is tapped again.
export function NativeRatingSheet({ session, book, title, onChange, onClose }) {
  const { value, whole, error, rate } = useRating(session, book, onChange)
  useNativeSheet(useId(), {
    title,
    rows: [
      { id: 'rating', kind: 'rating', label: t('library.rating.question'), value: String(whole ?? 0), detail: whole ? (value === whole ? RATING_WORDS[whole - 1] : t('library.rating.exact', { value, words: RATING_WORDS[whole - 1] })) : t('library.rating.tap') },
      error && { id: 'error', kind: 'text', label: t('library.rating.failed', { reason: translateError(error) }), destructive: true },
    ].filter(Boolean),
  }, {
    onField: (_, v) => { const n = Number(v); if (n ? n !== whole : whole) rate(n || whole) },
    onDismiss: onClose,
  })
  return null
}

// Finished and abandoned books show your rating (or a "Rate" button) on the author line.
// Rating happens in a sheet with the book page's full-size stars.
function RowRating({ session, book, onChange }) {
  const [rating, setRating] = useState(book.user_rating || null)
  const [open, setOpen] = useState(false)
  useEffect(() => setRating(book.user_rating || null), [book.user_rating])
  const title = book.title || t('library.thisBook')
  const rated = (next, here) => { setRating(next); if (next && here) setOpen(false); onChange?.() }
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={rating ? t('library.rating.change', { title, rating }) : t('library.rating.rateBook', { title })}
        className={`relative z-10 inline-flex h-8 shrink-0 items-center gap-1 self-center rounded-full text-xs font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-brand-500/60 md:self-start ${
          rating ? 'px-1.5 active:bg-stone-100' : 'border border-stone-200 bg-surface/60 px-3 text-stone-600 active:bg-stone-100 md:hover:border-stone-300'
        }`}
      >
        {rating ? <MiniStars value={rating} /> : <><Star className="size-3.5 text-stone-400" strokeWidth={1.75} />{t('library.rating.rate')}</>}
      </button>
      {open && (nativeSheets() ? (
        <NativeRatingSheet session={session} book={{ ...book, user_rating: rating }} title={title} onChange={rated} onClose={() => setOpen(false)} />
      ) : (
        <Sheet title={title} onClose={() => setOpen(false)}>
          <p className="text-sm text-stone-500">{t('library.rating.question')}</p>
          <StarRating session={session} book={{ ...book, user_rating: rating }} onChange={rated} />
        </Sheet>
      ))}
    </>
  )
}

// The books of a shelf: cards on a phone, covers side by side on a wider screen.
const shelfGrid = 'mt-4 grid grid-cols-1 gap-3 md:mt-8 md:grid-cols-4 md:gap-x-6 md:gap-y-8 lg:grid-cols-5 xl:grid-cols-6'

function Row({ session, book, onChange }) {
  const rate = book.status === 'finished' || book.status === 'dnf'
  const title = book.title || book.filename || t('common.untitledBook')
  const link = 'block truncate md:text-sm text-[0.95rem] font-semibold text-stone-900 outline-none after:absolute after:inset-0 focus-visible:underline'
  return (
    // The link covers the whole row; the stars sit above it so they stay tappable.
    <div className="group relative flex items-center gap-3 rounded-xl bg-surface p-3 active:bg-stone-100 md:flex-col md:items-stretch md:gap-2.5 md:rounded-none md:bg-transparent md:p-0 md:active:bg-transparent">
      <Cover session={session} book={book} small className="w-12 transition md:w-full md:group-hover:-translate-y-0.5 md:group-hover:shadow-md" />
      <div className="min-w-0 flex-1">
        <a href={`#/book/${book.document}`} className={link}>{title}</a>
        <p className="truncate text-xs text-stone-500">{book.author}</p>
        {['reading', 'paused'].includes(book.status) && book.timestamp && <p className="text-xs text-stone-500">{ago(book.timestamp)}</p>}
        {/* A file you have not read yet has no progress. */}
        {book.status === 'finished' || book.percentage === undefined ? null : book.history_only ? <p className="mt-2 text-xs text-stone-500">{t('library.history')}</p> : <div className="mt-2 flex items-center gap-2">
          <ProgressBar value={book.percentage} className="flex-1" />
          <span className="font-mono text-[0.7rem] text-stone-500">{pct(book.percentage)}</span>
        </div>}
      </div>
      {rate && <RowRating session={session} book={book} onChange={onChange} />}
    </div>
  )
}

// Newest first, by what each tab is about: finish date for Finished, when the
// status was set for Paused / Did not finish, last sync for Reading.
function sortForTab(list, tab, activity) {
  const finishedAt = new Map((activity?.books ?? []).map((b) => [b.document, b.finished_at]))
  const key =
    tab === 'finished'
      ? (b) => finishedAt.get(b.document) ?? b.status_at ?? b.timestamp ?? 0
      : tab === 'reading'
        ? (b) => b.timestamp ?? 0
        : (b) => b.status_at ?? b.timestamp ?? 0
  return [...list].sort((a, b) => key(b) - key(a))
}

// A yes or no that takes a moment to find out (undefined until then): the last answer holds
// its place in the layout, so nothing moves when the new one arrives.
function useRemembered(key, value) {
  const [last] = useState(() => { try { return localStorage.getItem(key) === 'true' } catch { return false } })
  useEffect(() => {
    if (value !== undefined) try { localStorage.setItem(key, value) } catch { /* storage unavailable */ }
  }, [key, value])
  return value ?? last
}

const PHONE = { id: 'phone', label: t('library.phoneShelf') }

// The latest stands in front, the two before it lean out behind it, past the edges.
const places = ['z-1', '-translate-x-[56%] translate-y-[14%] scale-110 -rotate-6', 'translate-x-[56%] translate-y-[14%] scale-110 rotate-6']
// A shelf's latest covers. A layer of its own (will-change), so Safari does not redraw the blur, which
// blinks, when another tile is pressed or the carousel moves.
function ShelfCovers({ session, books }) {
  const latest = books.slice(0, 3)
  return (
    <span aria-hidden="true" className="relative isolate block aspect-square overflow-hidden rounded-2xl bg-stone-200 will-change-transform transition-transform group-active:scale-[0.97] motion-reduce:transition-none">
      <span className="absolute inset-x-[24%] top-[26%] aspect-[2/3] rounded-md bg-stone-300" />
      <FadeIn books={latest} className="absolute inset-0">
        {latest.length > 0 && <>
          {/* The colours of the front cover, as on a book's page. */}
          <span className="absolute -inset-1/4 blur-xl saturate-150"><Cover session={session} book={latest[0]} small className="size-full bg-stone-400!" /></span>
          <span className="absolute inset-0 bg-surface/30" />
        </>}
        {latest.map((b, i) => (
          <span key={`${b.document} ${i}`} className={`absolute inset-x-[24%] top-[26%] transition-transform duration-300 motion-reduce:transition-none ${places[i]} ${i ? '' : 'md:group-hover:-translate-y-1.5'}`}>
            <Cover session={session} book={b} small className="w-full shadow-md!" />
          </span>
        ))}
      </FadeIn>
    </span>
  )
}

// How many books you finished this year, and how you rated all of them.
function finishedLine(books, activity) {
  const finishedAt = new Map(activity?.books?.map((b) => [b.document, b.finished_at]))
  const year = new Date().getFullYear()
  const thisYear = books.filter((b) => finishedAt.get(b.document) && new Date(finishedAt.get(b.document) * 1000).getFullYear() === year).length
  const ratings = books.map((b) => b.user_rating).filter(Boolean)
  return [
    thisYear > 0 && t('library.finishedThisYear', { finished: thisYear }),
    ratings.length > 0 && t('library.averageRating', { stars: decimal(ratings.reduce((sum, r) => sum + r, 0) / ratings.length) }),
  ].filter(Boolean).join(' · ')
}

// The latest books of a shelf, in a card that grows out of its tile while that is held. tile: its DOMRect.
function ShelfPreview({ session, shelf, count, tile, line, onClose }) {
  const [closing, setClosing] = useState(false)
  const card = useRef(null)
  const pressed = useRef(false) // since it opened
  const close = () => setClosing(true)
  useSheet(!closing)
  useLayoutEffect(() => {
    const el = card.current
    const from = document.activeElement
    const x = tile.left + tile.width / 2
    const y = tile.top + tile.height / 2
    // Over the tile, as far as the screen goes.
    el.style.left = `clamp(1rem, ${x - el.offsetWidth / 2}px, calc(100vw - 1rem - ${el.offsetWidth}px))`
    el.style.top = `clamp(calc(var(--safe-top) + 1rem), ${y - el.offsetHeight / 2}px, calc(100dvh - var(--safe-bottom) - 1rem - ${el.offsetHeight}px))`
    el.style.transformOrigin = `${x - el.offsetLeft}px ${y - el.offsetTop}px`
    el.focus({ preventScroll: true })
    return () => from?.focus?.({ preventScroll: true })
  }, [tile])
  useEffect(() => {
    if (!closing) return
    const timer = setTimeout(onClose, 180)
    return () => clearTimeout(timer)
  }, [closing, onClose])
  return createPortal(
    <div
      className="fixed inset-0 z-40 touch-none"
      onKeyDown={(e) => { if (e.key === 'Escape') close(); if (e.key === 'Tab') e.preventDefault() }}
      onPointerDownCapture={() => { pressed.current = true }}
      // Lifting the finger that opened it is no tap. Enter on the card has no pointer.
      onClickCapture={(e) => { if (!pressed.current && e.detail) { e.preventDefault(); e.stopPropagation() } }}
    >
      <div onClick={close} className={`absolute inset-0 bg-black/20 transition-opacity duration-200 starting:opacity-0 ${closing ? 'opacity-0' : ''}`} />
      <div role="dialog" aria-modal="true" aria-label={`${shelf.label}, ${count}`}>
        <a
          ref={card}
          href={`#/library/${shelf.id}`}
          className={`fixed w-[min(20rem,calc(100vw-2rem))] rounded-3xl bg-stone-50 p-5 shadow-2xl outline-none [-webkit-touch-callout:none] motion-safe:starting:scale-50 starting:opacity-0 ${closing ? 'opacity-0 transition duration-150 ease-in motion-safe:scale-75' : 'transition duration-300 ease-[cubic-bezier(0.34,1.4,0.64,1)]'}`}
        >
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate font-display text-xl font-semibold text-stone-900">{shelf.label}</span>
            <span className="text-sm text-stone-500 tabular-nums">{count}</span>
          </span>
          {line && <span className="mt-0.5 block text-sm text-stone-500">{line}</span>}
          {shelf.books.slice(0, 4).map((b, i) => (
            <span key={`${b.document} ${i}`} className={`mt-3.5 flex items-center gap-3 ${i > 1 ? '[@media(max-height:460px)]:hidden' : ''}`}>
              <Cover session={session} book={b} tiny className="w-9 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold text-stone-900">{b.title || b.filename || t('common.untitledBook')}</span>
                {b.author && <span className="block truncate text-xs text-stone-500">{b.author}</span>}
                {shelf.id === 'finished' ? b.user_rating && <MiniStars value={b.user_rating} />
                  : b.percentage !== undefined && !b.history_only && (
                    <span className="mt-1.5 flex items-center gap-2">
                      <ProgressBar value={b.percentage} className="flex-1" />
                      <span className="font-mono text-[0.7rem] text-stone-500">{pct(b.percentage)}</span>
                    </span>
                  )}
              </span>
            </span>
          ))}
        </a>
      </div>
    </div>, document.body)
}

// A tile for the books on this phone and for each shelf; nothing for an empty one. Holding a tile shows its latest books.
function Shelves({ session, books, activity }) {
  const files = usePhoneFiles()
  const onPhone = useRemembered('crosspoint-library-phone', files ? files.length > 0 : undefined)
  const shelves = [
    ...(isApp && onPhone ? [{ ...PHONE, books: files?.map((f) => fileBook(f, libraryBook(books, f))) }] : []),
    ...SHELVES.map((s) => ({ ...s, books: sortForTab(books.filter((b) => b.status === s.id), s.id, activity) })).filter((s) => s.books.length > 0),
  ]
  // On This Phone can come in late, in front: the row, which snaps to its tiles, would stay on the one after it.
  const row = useRef(null)
  const [held, setHeld] = useState(null) // { id, tile } of the shelf in the preview
  const closePreview = useCallback(() => setHeld(null), [])
  const preview = held && shelves.find((s) => s.id === held.id && s.books?.length)
  const counted = (s) => t('library.books', { count: s.books.length })
  const first = shelves[0]?.id
  useLayoutEffect(() => { if (row.current) row.current.scrollLeft = 0 }, [first])
  return shelves.length > 0 && (
    <nav aria-label={t('library.shelves')} className="mt-7 will-change-transform">
      <h2 className={h2}>{t('library.shelves')}</h2>
      {/* Three fit on a phone, and the edge of a fourth shows that the row scrolls. */}
      <ul ref={row} className="-mx-4 mt-2 flex snap-x scroll-px-4 gap-3 overflow-x-auto px-4 py-1 [scrollbar-width:none] md:-mx-8 md:scroll-px-8 md:gap-6 md:px-8 lg:-mx-12 lg:scroll-px-12 lg:px-12">
        {shelves.map((s) => {
          const count = s.books && counted(s)
          const show = () => {
            if (!s.books?.length) return
            haptic(() => impactFeedback('medium'))
            setHeld({ id: s.id, tile: row.current.querySelector(`[href="#/library/${s.id}"]`).firstChild.getBoundingClientRect() })
          }
          return (
            <li key={s.id} className="w-[29%] shrink-0 snap-start md:w-44">
              <a
                href={`#/library/${s.id}`}
                aria-label={count ? `${s.label}, ${count}` : s.label}
                className="group block rounded-2xl outline-none select-none focus-visible:ring-2 focus-visible:ring-brand-500 [-webkit-touch-callout:none]"
                {...hold(show)}
                onClick={(e) => preview && e.preventDefault()} // the finger that held it lifts
                onContextMenu={(e) => e.nativeEvent.pointerType === 'touch' && e.preventDefault()} // Android's own menu for a held link
              >
                <ShelfCovers session={session} books={s.books ?? []} />
                <span aria-hidden="true" className="mt-2 block truncate text-sm font-semibold text-stone-900">{s.label}</span>
                <span aria-hidden="true" className="block text-xs text-stone-500 tabular-nums">{count ?? '\u00a0'}</span>
              </a>
            </li>
          )
        })}
      </ul>
      {preview && <ShelfPreview session={session} shelf={preview} count={counted(preview)} tile={held.tile} line={preview.id === 'finished' && finishedLine(preview.books, activity)} onClose={closePreview} />}
    </nav>
  )
}

// The On This Phone page.
function PhoneBooks({ session, books }) {
  const files = usePhoneFiles()
  return (
    <>
      {files?.length > 0 && (
        <div className={shelfGrid}>
          {/* Without its status a book shows neither stars nor a date, only how far it is. */}
          {files.map((file) => <Row key={file.id ?? file.name} session={session} book={{ ...fileBook(file, libraryBook(books, file)), status: undefined }} />)}
        </div>
      )}
      {files?.length === 0 && <p className="mt-2 text-sm/6 text-stone-500">{t('library.phoneEmpty')}</p>}
      <OpenEpub session={session} />
    </>
  )
}

// The foot of the Library in the app: CrossPaper, then the catalogs to find more books in.
function MoreBooks() {
  const paper = useShowCrossPaper()
  // Only this phone's copy: syncing it here could race an edit in Catalogs, or add it to another account.
  const [catalogs] = useState(loadCatalogs)
  return (
    <>
      {paper && <>
        <h2 className={`mt-8 ${h2}`}>CrossPaper</h2>
        <Card className="mt-3">
          <a href="#/crosspaper" className="flex min-h-13 items-center gap-3 px-5 py-3 text-base text-stone-900 active:bg-stone-100">
            <span className="flex-1">{t('library.crossPaper')}</span><ChevronRight className="size-4 text-stone-400" />
          </a>
        </Card>
      </>}

      <h2 className={`mt-8 ${h2}`}>{t('catalogs.online')}</h2>
      <Card className="mt-3 divide-y divide-stone-100">
        {catalogs.map((c) => (
          <a key={c.id} href={`#/browse/${c.id}`} className="flex min-h-13 items-center gap-3 px-5 py-3 text-base text-stone-900 active:bg-stone-100">
            <span className="min-w-0 flex-1 truncate">{c.name}</span><ChevronRight className="size-4 text-stone-400" />
          </a>
        ))}
        <a href="#/browse/manage" className="flex min-h-13 items-center gap-3 px-5 py-3 text-base text-brand-600 active:bg-stone-100">
          <span className="flex-1">{catalogs.length ? t('catalogs.addOrEdit') : t('catalogs.add')}</span><Plus className="size-4" />
        </a>
      </Card>
    </>
  )
}

// tab: a status, for the page listing its books, or none for the Library itself.
export default function Library({ session, books, activity, tab, onChange }) {
  const [reading, setReading] = useState(null)
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const toggleSearch = () => {
    setQuery('')
    setSearching(!searching)
  }
  const q = norm(query)
  const shelf = [...STATUS, PHONE].find((s) => s.id === tab)
  const shown = q
    ? books.filter((b) => [b.title || b.filename, b.author].some((value) => norm(value).includes(q)))
    : sortForTab(books.filter((b) => b.status === (tab || 'reading')), tab || 'reading', activity)
  // First book that looks like another synced copy of itself.
  // Only when the books change, not on every render.
  const dupe = useMemo(() => firstDuplicate(books), [books])
  // Finds each reading book's EPUB on this phone; listed again when the set of books changes,
  // not when a saved position replaces a book.
  const [findEpub, setFindEpub] = useState(null)
  const bookIds = libraryMatchKey(books)
  useEffect(() => {
    if (!isApp || (tab && tab !== 'reading')) return
    let live = true
    const list = () => localEpubs().then((find) => live && setFindEpub(() => find))
    list()
    // A book opened from Files is kept while this page stays mounted.
    window.addEventListener('crosspoint-downloads-changed', list)
    return () => { live = false; window.removeEventListener('crosspoint-downloads-changed', list) }
  }, [tab, bookIds, reading])

  const rows = shown.length > 0 && (!q && tab === 'reading' ? (
    <div className="mt-4 grid gap-3 md:mt-8 md:gap-4">
      {shown.map((b) => <ReadingCard key={b.document} session={session} book={b} epub={findEpub?.(b, books)} onRead={setReading} />)}
    </div>
  ) : (
    <div className={shelfGrid}>
      {shown.map((b) => <Row key={b.document} session={session} book={b} onChange={onChange} />)}
    </div>
  ))

  return (
    <div className="px-4 pt-4 pb-4 md:px-8 md:pt-6 lg:px-12">
      {reading && <ReaderSheet session={session} file={reading} onClose={() => setReading(null)} />}
      {shelf && <BackBar back="#/" label={t('library.title')} />}
      <h1 className={h1}>{!shelf || searching ? t('library.title') : tab === 'reading' ? t('library.currentlyReading') : shelf.label}</h1>
      <OfflineNote />
      <PageSearch open={searching} onToggle={toggleSearch} value={query} onChange={setQuery} label={t('library.search.label')} placeholder={t('library.search.placeholder')} className={shelf ? 'right-3' : 'right-14'} />
      {q ? (
        <>
          <p role="status" className="mt-4 text-sm text-stone-500">{t('library.search.found', { count: shown.length })}</p>
          {rows || <EmptyState compact icon={Search} title={t('library.search.none')}>{t('library.search.noneHint')}</EmptyState>}
          {isApp && (
            <Card className="mt-5"><a href={catalogSearchHref(query.trim())} className="flex min-h-13 items-center gap-3 px-5 py-3 text-base text-stone-900 active:bg-stone-100">
              <span className="min-w-0 flex-1 truncate">{t('library.search.online', { query: query.trim() })}</span><ChevronRight className="size-4 text-stone-400" />
            </a></Card>
          )}
        </>
      ) : tab === 'phone' ? <PhoneBooks session={session} books={books} /> : shelf ? (rows || <div className="mt-4"><LibraryEmpty tab={tab} hasBooks={books.length > 0} /></div>) : (
        <>
          {dupe && (
            <a href={`#/book/${dupe.document}`} className="mt-4 flex items-center gap-2 rounded-xl bg-brand-50 px-4 py-3 text-sm text-brand-800 active:bg-brand-100">
              <Merge className="size-4 shrink-0" />
              <span className="min-w-0 flex-1">
                <Trans i18nKey="library.duplicate" components={{ book: <span className="font-semibold">{dupe.title}</span> }} />
              </span>
              <ChevronRight className="size-4 shrink-0" />
            </a>
          )}
          {shown.length > 0 ? (
            <section className="mt-5">
              <h2 className={h2}>
                {/* Its parts are hidden, so a screen reader stops here once. */}
                <a href="#/library/reading" aria-label={`${t('library.currentlyReading')}, ${shown.length}`} className="flex min-h-11 items-center gap-1">
                  <span aria-hidden="true" className="flex-1">{t('library.currentlyReading')}</span>
                  <span aria-hidden="true" className="font-sans text-sm font-normal text-stone-500 tabular-nums">{shown.length}</span><ChevronRight aria-hidden="true" className="size-4 text-stone-400" />
                </a>
              </h2>
              <ReadingCarousel session={session} books={shown} findEpub={findEpub && ((b) => findEpub(b, books))} onRead={setReading} />
            </section>
          ) : <div className="mt-5"><LibraryEmpty tab="reading" hasBooks={books.length > 0} /></div>}
          <Shelves session={session} books={books} activity={activity} />
          {isApp && <MoreBooks />}
        </>
      )}
    </div>
  )
}

// What each Library tab says when it's empty, and where to go instead.
const EMPTY = {
  reading: {
    note: t('library.empty.reading.note'),
    title: t('library.empty.reading.title'),
    body: t('library.empty.reading.body'),
  },
  paused: {
    note: t('library.empty.paused.note'),
    title: t('library.empty.paused.title'),
    body: t('library.empty.paused.body'),
  },
  finished: {
    note: t('library.empty.finished.note'),
    title: t('library.empty.finished.title'),
    body: t('library.empty.finished.body'),
    action: ['#/stats', t('library.empty.finished.action')],
  },
  dnf: {
    note: t('library.empty.dnf.note'),
    title: t('library.empty.dnf.title'),
    body: t('library.empty.dnf.body'),
  },
}

function LibraryEmpty({ tab, hasBooks }) {
  if (!hasBooks) {
    return (
      <EmptyState
        icon={BookOpen}
        note={t('library.empty.library.note')}
        title={t('library.empty.library.title')}
        action={isApp ? <EmptyAction href="#/send">{t('library.empty.library.action')}</EmptyAction> : null}
      >
        {t('library.empty.library.body')}
      </EmptyState>
    )
  }
  const e = EMPTY[tab]
  const status = STATUS.find((s) => s.id === tab)
  return (
    <EmptyState icon={status?.icon} note={e.note} title={e.title} action={e.action && <EmptyAction href={e.action[0]}>{e.action[1]}</EmptyAction>}>
      {e.body}
    </EmptyState>
  )
}
