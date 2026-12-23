import { hasReadingTime, localDay } from './readingHistory.js'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BookOpen, ChevronLeft, ChevronRight, Merge, Plus, Search, Smartphone, Star } from 'lucide-react'
import { OpenEpub, ReadBook, ReaderSheet, catalogSearchHref, epubFiles, epubTitle, libraryBook, libraryMatchKey, localEpubs } from './ReadBook.jsx'
import { isApp } from './api.js'
import { epubCover, loadCatalogs } from './catalogs.js'
import { useShowCrossPaper } from './CrossPaper.jsx'
import { StarRating, firstDuplicate, norm } from './Book.jsx'
import { SHADES } from './WeekGrid.jsx'
import { BackBar, Card, SHELVES, STATUS, Sheet, Cover, EmptyAction, EmptyState, ProgressBar, SearchField, SearchToggle, ago, arrowButton, duration, pct } from './ui.jsx'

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
            <a href={`#/book/${book.document}`} className="outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:underline">{book.title || book.filename || 'Untitled book'}</a>
          </h2>
          <p className="truncate text-sm text-stone-500">{book.author}</p>
          <div className="mt-auto pt-3 md:max-w-md">
            <div className="mb-1.5 flex justify-between text-xs tabular-nums text-stone-500">
              <span className="font-semibold text-brand-600">{book.history_only ? 'Historical reading' : pct(book.percentage)}</span>
              <span>{ago(book.timestamp)}</span>
            </div>
            {!book.history_only && <ProgressBar value={book.percentage} />}
          </div>
        </div>
      </div>
      {epub && !book.history_only && (
        <div className="relative z-10 flex min-h-11 items-center gap-2 border-t border-stone-100 px-4 text-sm text-stone-500 md:px-6">
          <Smartphone className="size-4" /><span className="flex-1">On this phone</span><ReadBook session={session} file={epub} onRead={onRead} />
        </div>
      )}
    </div>
  )
}

const seen = new Set() // Covers shown before; they do not fade in again.
// Shows the covers of books together once they are loaded. Until then a light glides over what lies behind them.
function FadeIn({ books, className, children }) {
  const key = books.map((b) => b.cover_url || b.document).join('\n')
  const ref = useRef(null)
  const [, redraw] = useState(null)
  useEffect(() => {
    if (!key || seen.has(key)) return
    let live = true
    const loading = [...ref.current.querySelectorAll('img')].filter((img) => !img.complete)
    Promise.all(loading.map((img) => new Promise((done) => { img.addEventListener('load', done); img.addEventListener('error', done) }))).then(() => {
      if (!live) return
      seen.add(key)
      redraw(key)
    })
    return () => { live = false }
  }, [key])
  return <>
    {!seen.has(key) && <span aria-hidden="true" className="shimmer absolute inset-0 overflow-hidden rounded-[inherit]" />}
    <span ref={ref} className={`block transition-opacity duration-300 motion-reduce:transition-none ${seen.has(key) ? '' : 'opacity-0'} ${className}`}>{children}</span>
  </>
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
    <div className={`carousel -mx-4 grid grid-cols-1 md:-mx-8 lg:-mx-12 ${canRead ? '-mb-3 grid-rows-[calc(var(--cover)*1.5+2.25rem)_auto_3rem]' : 'grid-rows-[calc(var(--cover)*1.5+2.25rem)_auto]'}`}>
      <ul ref={list} onScroll={place} onKeyDown={onKeyDown} onFocus={() => setInside(true)} onBlur={(e) => setInside(e.currentTarget.contains(e.relatedTarget))} className="isolate col-start-1 row-span-full row-start-1 flex snap-x snap-mandatory overflow-x-auto pt-4 [scrollbar-width:none] before:w-[calc(50%-var(--step)/2)] before:shrink-0 after:w-[calc(50%-var(--step)/2)] after:shrink-0">
        {order.map((b, i) => (
          <li key={b.document} className="carousel-item relative w-(--step) shrink-0 snap-center">
            {/* Tab enters the list at the middle cover, then goes through the others. */}
            <a href={`#/book/${b.document}`} tabIndex={inside || i === at ? 0 : -1} onClick={(e) => onClick(e, i)} onFocus={(e) => onFocus(e, i)} aria-label={`${b.title || b.filename || 'Untitled book'}${b.author ? ` by ${b.author}` : ''}, ${b.history_only ? 'historical reading' : `${pct(b.percentage)} read`}`} className="relative mx-[calc((var(--step)-var(--cover))/2)] block rounded-md bg-stone-200 shadow-lg ring-offset-stone-50 outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2">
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
          {arrow(-1, 'Previous book', ChevronLeft)}
          {/* The cover's label says all of this. */}
          <div aria-hidden="true" className="min-w-0 text-center md:w-72">
            <p className="truncate font-display text-base/snug font-semibold text-stone-900 md:text-lg/snug">{book.title || book.filename || 'Untitled book'}</p>
            <p className="truncate text-sm text-stone-500">{book.author || '\u00a0'}</p>
          </div>
          {arrow(1, 'Next book', ChevronRight)}
        </div>
        {/* The bar is as wide as the cover. */}
        <div aria-hidden="true" className="mx-auto mt-3 w-32 text-center text-xs text-stone-500 tabular-nums md:w-44">
          {book.history_only ? 'Historical reading' : <><ProgressBar value={book.percentage} className="mb-1.5" />{pct(book.percentage)} read</>}
        </div>
      </div>
    </div>
  )
}

// Reading over the last seven days, today last: time where a reader reports it, else pages.
export function lastWeek(summary, activity, now = new Date()) {
  const timed = hasReadingTime(summary) && summary.daily?.length > 0
  const byDay = new Map(timed ? summary.daily.map((d) => [d.date, d.seconds]) : (activity?.days ?? []).map((d) => [d.day, d.pages]))
  const days = Array.from({ length: 7 }, (_, i) => byDay.get(localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6 + i, 12))) ?? 0)
  const total = days.reduce((a, b) => a + b, 0)
  return { days, label: timed ? duration(total) : `${total.toLocaleString()} page${total === 1 ? '' : 's'}` }
}

function Week({ summary, activity }) {
  const { days, label } = lastWeek(summary, activity)
  const most = Math.max(...days)
  return (
    <a href="#/stats" className="mt-7 block rounded-md">
      <span className="flex items-baseline justify-between gap-3">
        <span className="font-semibold text-stone-900">{label}</span>
        <span className="text-sm text-stone-500">Last 7 days</span>
      </span>
      <span aria-hidden="true" className="mt-2.5 grid grid-cols-7 gap-1.5">
        {days.map((v, i) => <span key={i} className={`h-2 rounded-full ${v ? SHADES[v >= most * 0.95 ? 4 : v >= most * 0.4 ? 2 : 1] : 'bg-stone-200'}`} />)}
      </span>
    </a>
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
            <Star className="size-3.5 text-stone-300" strokeWidth={1.5} />
            <Star className="absolute inset-0 size-3.5 text-amber-500" fill="currentColor" strokeWidth={1.5} style={{ clipPath: `inset(0 ${(1 - fill) * 100}% 0 0)` }} />
          </span>
        )
      })}
    </span>
  )
}

// Finished and abandoned books show your rating (or a "Rate" button) on the author line.
// Rating happens in a sheet with the book page's full-size stars.
function RowRating({ session, book, onChange }) {
  const [rating, setRating] = useState(book.user_rating || null)
  const [open, setOpen] = useState(false)
  useEffect(() => setRating(book.user_rating || null), [book.user_rating])
  const title = book.title || 'this book'
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={rating ? `Your rating for ${title}: ${rating} of 5. Change` : `Rate ${title}`}
        className={`relative z-10 inline-flex h-8 shrink-0 items-center gap-1 self-center rounded-full text-xs font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-brand-500/60 md:self-start ${
          rating ? 'px-1.5 active:bg-stone-100' : 'border border-stone-200 bg-surface/60 px-3 text-stone-600 active:bg-stone-100 md:hover:border-stone-300'
        }`}
      >
        {rating ? <MiniStars value={rating} /> : <><Star className="size-3.5 text-stone-400" strokeWidth={1.75} />Rate</>}
      </button>
      {open && (
        <Sheet title={title} onClose={() => setOpen(false)}>
          <p className="text-sm text-stone-500">How was it?</p>
          <StarRating session={session} book={{ ...book, user_rating: rating }} onChange={(next, here) => { setRating(next); if (next && here) setOpen(false); onChange?.() }} />
        </Sheet>
      )}
    </>
  )
}

function Row({ session, book, onChange }) {
  const rate = book.status === 'finished' || book.status === 'dnf'
  return (
    // The link covers the whole row; the stars sit above it so they stay tappable.
    <div className="group relative flex items-center gap-3 py-3 active:bg-stone-100 md:flex-col md:items-stretch md:gap-2.5 md:py-0 md:active:bg-transparent">
      <Cover session={session} book={book} small className="w-12 transition md:w-full md:group-hover:-translate-y-0.5 md:group-hover:shadow-md" />
      <div className="min-w-0 flex-1">
        <a href={`#/book/${book.document}`} className="block truncate md:text-sm text-[0.95rem] font-semibold text-stone-900 outline-none after:absolute after:inset-0 focus-visible:underline">{book.title || book.filename || 'Untitled book'}</a>
        <p className="truncate text-xs text-stone-500">{book.author}</p>
        {['reading', 'paused'].includes(book.status) && book.timestamp && <p className="text-xs text-stone-500">{ago(book.timestamp)}</p>}
        {book.status === 'finished' ? null : book.history_only ? <p className="mt-2 text-xs text-stone-500">Historical reading</p> : <div className="mt-2 flex items-center gap-2">
          <ProgressBar value={book.percentage} className="flex-1" />
          <span className="w-9 text-right font-mono text-[0.7rem] text-stone-500">{pct(book.percentage)}</span>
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

let lastFiles = null // Shown at once when the Library opens again.
// The EPUBs on this phone with the covers inside them, once listed; none on the web.
function usePhoneFiles() {
  const [files, setFiles] = useState(lastFiles)
  useEffect(() => {
    if (!isApp) return
    let live = true
    const list = async () => {
      const found = await epubFiles()
      const covers = await Promise.all(found.map(epubCover))
      if (!live) return
      lastFiles = found.map((file, i) => ({ ...file, cover: covers[i] }))
      setFiles(lastFiles)
    }
    list()
    // A book opened from Files is kept while this page stays mounted.
    const events = ['crosspoint-downloads-changed', 'crosspoint-imports-changed']
    events.forEach((e) => window.addEventListener(e, list))
    return () => { live = false; events.forEach((e) => window.removeEventListener(e, list)) }
  }, [])
  return files
}

const PHONE = { id: 'phone', label: 'On This Phone' }
// What Cover and a list row need for a file: its library book, else what the file says about itself.
const fileBook = (file, book) => ({ document: file.name, title: epubTitle(file), author: file.meta?.author, ...book, cover_url: book?.cover_url || file.cover || file.meta?.cover })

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

// A tile for the books on this phone and for each shelf; nothing for an empty one.
function Shelves({ session, books, activity }) {
  const files = usePhoneFiles()
  const onPhone = useRemembered('crosspoint-library-phone', files ? files.length > 0 : undefined)
  const shelves = [
    ...(isApp && onPhone ? [{ ...PHONE, books: files?.map((f) => fileBook(f, libraryBook(books, f))) }] : []),
    ...SHELVES.map((s) => ({ ...s, books: sortForTab(books.filter((b) => b.status === s.id), s.id, activity) })).filter((s) => s.books.length > 0),
  ]
  return shelves.length > 0 && (
    <nav aria-label="Shelves" className="mt-7 will-change-transform">
      <h2 className={h2}>Shelves</h2>
      {/* Three fit on a phone, and the edge of a fourth shows that the row scrolls. */}
      <ul className="-mx-4 mt-2 flex snap-x scroll-px-4 gap-3 overflow-x-auto px-4 py-1 [scrollbar-width:none] md:-mx-8 md:scroll-px-8 md:gap-6 md:px-8 lg:-mx-12 lg:scroll-px-12 lg:px-12">
        {shelves.map((s) => {
          const count = s.books && `${s.books.length} ${s.books.length === 1 ? 'book' : 'books'}`
          return (
            <li key={s.id} className="w-[29%] shrink-0 snap-start md:w-44">
              <a href={`#/library/${s.id}`} aria-label={count ? `${s.label}, ${count}` : s.label} className="group block rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
                <ShelfCovers session={session} books={s.books ?? []} />
                <span aria-hidden="true" className="mt-2 block truncate text-sm font-semibold text-stone-900">{s.label}</span>
                <span aria-hidden="true" className="block text-xs text-stone-500 tabular-nums">{count ?? '\u00a0'}</span>
              </a>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}

// The On This Phone page.
function PhoneBooks({ session, books, onRead }) {
  const files = usePhoneFiles()
  return (
    <>
      {files?.length > 0 && (
        <Card className="mt-3 py-1.5">
          {files.map((file) => {
            const book = libraryBook(books, file)
            // With several copies, the book's page can't tell which to read: open the file itself.
            const only = book && files.filter((f) => libraryBook(books, f) === book).length === 1
            const cover = fileBook(file, book)
            const row = 'flex w-full items-center gap-3.5 px-5 py-2.5 text-left active:bg-stone-100'
            const inside = <>
              <Cover session={session} book={cover} small className="w-10" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-base text-stone-900">{cover.title}</span>
                <span className="block truncate text-sm text-stone-500">{cover.author}</span>
              </span>
            </>
            // A book your account knows has a page of its own; any other file opens in the reader.
            return only
              ? <a key={file.id ?? file.name} href={`#/book/${book.document}`} className={row}>{inside}</a>
              : <button key={file.id ?? file.name} type="button" aria-label={`Read ${cover.title}`} onClick={() => onRead(book ? { ...file, document: book.document } : file)} className={row}>{inside}</button>
          })}
        </Card>
      )}
      {files?.length === 0 && <p className="mt-2 text-sm/6 text-stone-500">Books you download or open here show up in this list.</p>}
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
            <span className="flex-1">Today, feeds and past editions</span><ChevronRight className="size-4 text-stone-400" />
          </a>
        </Card>
      </>}

      <h2 className={`mt-8 ${h2}`}>Remote Catalogs</h2>
      <Card className="mt-3 divide-y divide-stone-100">
        {catalogs.map((c) => (
          <a key={c.id} href={`#/browse/${c.id}`} className="flex min-h-13 items-center gap-3 px-5 py-3 text-base text-stone-900 active:bg-stone-100">
            <span className="min-w-0 flex-1 truncate">{c.name}</span><ChevronRight className="size-4 text-stone-400" />
          </a>
        ))}
        <a href="#/browse/manage" className="flex min-h-13 items-center gap-3 px-5 py-3 text-base text-brand-600 active:bg-stone-100">
          <span className="flex-1">{catalogs.length ? 'Add or edit catalogs' : 'Add a catalog'}</span><Plus className="size-4" />
        </a>
      </Card>
    </>
  )
}

// tab: a status, for the page listing its books, or none for the Library itself.
export default function Library({ session, books, summary, activity, tab, onChange }) {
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
    <div className="mt-4 divide-y divide-stone-200 md:mt-8 md:grid md:grid-cols-4 md:gap-x-6 md:gap-y-8 md:divide-y-0 lg:grid-cols-5 xl:grid-cols-6">
      {shown.map((b) => <Row key={b.document} session={session} book={b} onChange={onChange} />)}
    </div>
  ))

  return (
    <div className="px-4 pt-4 pb-4 md:px-8 md:pt-6 lg:px-12">
      {reading && <ReaderSheet session={session} file={reading} onClose={() => setReading(null)} />}
      {shelf && !searching && <BackBar back="#/" label="Library" />}
      <h1 className={h1}>{!shelf || searching ? 'Library' : tab === 'reading' ? 'Currently Reading' : shelf.label}</h1>
      <SearchToggle open={searching} onToggle={toggleSearch} className={shelf ? 'right-3' : 'right-14'} />
      {searching && <SearchField value={query} onChange={setQuery} label="Search books" placeholder="Search title or author" />}
      {q ? (
        <>
          <p role="status" className="mt-2 text-sm text-stone-500">{shown.length} book{shown.length === 1 ? '' : 's'} found</p>
          {rows || <EmptyState compact icon={Search} title="No books match">Try another title or author.</EmptyState>}
          {isApp && (
            <Card className="mt-5"><a href={catalogSearchHref(query.trim())} className="flex min-h-13 items-center gap-3 px-5 py-3 text-base text-stone-900 active:bg-stone-100">
              <span className="min-w-0 flex-1 truncate">Search remote catalogs for “{query.trim()}”</span><ChevronRight className="size-4 text-stone-400" />
            </a></Card>
          )}
        </>
      ) : tab === 'phone' ? <PhoneBooks session={session} books={books} onRead={setReading} /> : shelf ? (rows || <div className="mt-4"><LibraryEmpty tab={tab} hasBooks={books.length > 0} /></div>) : (
        <>
          {dupe && (
            <a href={`#/book/${dupe.document}`} className="mt-4 flex items-center gap-2 rounded-xl bg-brand-50 px-4 py-3 text-sm text-brand-800 active:bg-brand-100">
              <Merge className="size-4 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="font-semibold">{dupe.title}</span> appears more than once. Merge the copies to keep progress together.
              </span>
              <ChevronRight className="size-4 shrink-0" />
            </a>
          )}
          {shown.length > 0 ? (
            <section className="mt-5">
              <h2 className={h2}>
                {/* Its parts are hidden, so a screen reader stops here once. */}
                <a href="#/library/reading" aria-label={`Currently Reading, ${shown.length}`} className="flex min-h-11 items-center gap-1">
                  <span aria-hidden="true" className="flex-1">Currently Reading</span>
                  <span aria-hidden="true" className="font-sans text-sm font-normal text-stone-500 tabular-nums">{shown.length}</span><ChevronRight aria-hidden="true" className="size-4 text-stone-400" />
                </a>
              </h2>
              <ReadingCarousel session={session} books={shown} findEpub={findEpub && ((b) => findEpub(b, books))} onRead={setReading} />
            </section>
          ) : <div className="mt-5"><LibraryEmpty tab="reading" hasBooks={books.length > 0} /></div>}
          {(hasReadingTime(summary) || activity) && <Week summary={summary} activity={activity} />}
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
    note: 'Your shelf is waiting',
    title: 'Nothing in progress',
    body: 'Open a book on your CrossPoint and it shows up here as it syncs.',
  },
  paused: {
    note: 'Taking a breather?',
    title: 'No paused books',
    body: 'Set a book aside from its page and it waits here until you pick it back up.',
  },
  finished: {
    note: 'The best part is ahead',
    title: 'No finished books yet',
    body: 'Books you finish land here, along with how long each one took.',
    action: ['#/stats', 'See your stats'],
  },
  dnf: {
    note: 'Life is too short',
    title: 'Nothing abandoned',
    body: 'Books you stop reading go here, guilt-free. Not every book is for everyone.',
  },
}

function LibraryEmpty({ tab, hasBooks }) {
  if (!hasBooks) {
    return (
      <EmptyState
        icon={BookOpen}
        note="Let's get reading"
        title="No books synced yet"
        action={isApp ? <EmptyAction href="#/send">Send a book to your reader</EmptyAction> : null}
      >
        Turn on CrossPoint Sync in your reader&apos;s settings and your books appear here as you read.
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
