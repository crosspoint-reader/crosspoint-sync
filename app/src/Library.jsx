import { hasReadingTime, localDay } from './readingHistory.js'
import { useEffect, useMemo, useState } from 'react'
import { BookOpen, ChevronRight, Cloud, Merge, Plus, Search, Smartphone, Star } from 'lucide-react'
import { OpenEpub, ReadBook, ReaderSheet, catalogSearchHref, epubFiles, epubTitle, libraryBook, libraryMatchKey, localEpubs } from './ReadBook.jsx'
import { isApp } from './api.js'
import { loadCatalogs, pullCatalogs } from './catalogs.js'
import { useShowCrossPaper } from './CrossPaper.jsx'
import { StarRating, firstDuplicate, norm } from './Book.jsx'
import { SHADES } from './WeekGrid.jsx'
import { BackBar, Card, SHELVES, STATUS, Sheet, Cover, EmptyAction, EmptyState, ProgressBar, SearchField, SearchToggle, ago, duration, pct } from './ui.jsx'

const h1 = 'pr-24 font-display text-[2.125rem]/11 font-semibold text-title'
const h2 = 'font-display text-xl font-semibold text-stone-900'

// Whether the book's file is on this phone, or only its progress is synced.
function Where({ here }) {
  const Icon = here ? Smartphone : Cloud
  return <Icon role="img" aria-label={here ? 'On this phone' : 'Synced stats only'} className={`size-4 shrink-0 ${here ? 'text-brand-600' : 'text-stone-500'}`} strokeWidth={1.75} />
}

// epub: the book's copy on this phone, if there is one.
function ReadingCard({ session, book, epub, onRead }) {
  return (
    // The title link covers the whole card, cover included; the footer sits above it so Read stays
    // tappable. The texture sits behind the content, so the text column needs no positioning.
    <div className="relative isolate mt-5 rounded-xl bg-surface ring-1 ring-stone-950/5">
      <div aria-hidden="true" className="paper-grain pointer-events-none absolute inset-0 -z-10 rounded-xl opacity-[0.04]" />
      <div aria-hidden="true" className="dot-field-sm pointer-events-none absolute inset-y-0 right-0 -z-10 w-1/2 rounded-r-xl text-stone-200 [mask-image:linear-gradient(to_left,black,transparent)]" />
      <div className="flex items-start gap-4 p-3.5 md:gap-8 md:p-6">
        <Cover session={session} book={book} className="w-24 sm:w-32 md:w-40" />
        <div className="flex min-w-0 flex-1 flex-col self-stretch">
          <p className="text-xs font-medium text-brand-600">{book.history_only ? 'Reading history' : book.status === 'paused' ? 'Paused' : 'Continue reading'}</p>
          <h2 className="mt-1 line-clamp-2 font-display text-lg/snug font-semibold text-stone-900 md:text-2xl/snug">
            <a href={`#/book/${book.document}`} className="outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:underline">{book.title || book.filename || 'Untitled book'}</a>
          </h2>
          <p className="truncate text-sm text-stone-500 md:text-base">{book.author}</p>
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

// A book you are also reading, under the large card.
// here: true / false once the files on this phone are known, else undefined.
function ShelfBook({ session, book, here }) {
  return (
    <a href={`#/book/${book.document}`} className="block w-28 shrink-0 snap-start rounded-md outline-none focus-visible:ring-2 focus-visible:ring-brand-500/60 md:w-32">
      <Cover session={session} book={book} className="w-full" />
      <span className="mt-2 block truncate text-sm font-medium text-stone-900">{book.title || book.filename || 'Untitled book'}</span>
      <span className="block truncate text-xs text-stone-500">{book.author}</span>
      <span className="mt-0.5 flex items-center justify-between gap-2 text-xs text-stone-600">
        <span className="flex flex-wrap gap-x-2 tabular-nums">
          <span>{book.history_only ? 'Reading history' : pct(book.percentage)}</span>
          {book.timestamp && <span className="text-stone-500">{ago(book.timestamp)}</span>}
        </span>
        {here !== undefined && <Where here={here} />}
      </span>
    </a>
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
        {book.status === 'paused' && book.timestamp && <p className="text-xs text-stone-500">{ago(book.timestamp)}</p>}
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

// The foot of the Library in the app: books on this phone, CrossPaper, then the catalogs to find more in.
function PhoneBooks({ session, books, onRead }) {
  const paper = useShowCrossPaper()
  const [files, setFiles] = useState(null)
  const [catalogs, setCatalogs] = useState(loadCatalogs)
  useEffect(() => {
    let live = true
    const list = () => epubFiles().then((found) => live && setFiles(found))
    list()
    // A book opened from Files is kept while this page stays mounted.
    window.addEventListener('crosspoint-downloads-changed', list)
    // The account's catalogs, as in Browse.
    pullCatalogs(session).then((pulled) => live && pulled && setCatalogs(pulled), () => {})
    return () => { live = false; window.removeEventListener('crosspoint-downloads-changed', list) }
  }, [session])
  return (
    <>
      <div className="mt-7 flex items-baseline justify-between gap-3">
        <h2 className={h2}>On This Phone</h2>
        {files?.length > 0 && <span className="text-sm text-stone-500 tabular-nums">{files.length}</span>}
      </div>
      {files?.length > 0 && (
        <Card className="mt-3 py-1.5">
          {files.map((file) => {
            const book = libraryBook(books, file)
            // With several copies, the book's page can't tell which to read: open the file itself.
            const only = book && files.filter((f) => libraryBook(books, f) === book).length === 1
            const cover = { document: file.name, title: epubTitle(file), author: file.meta?.author, cover_url: file.meta?.cover, ...book }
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
              : <button key={file.id ?? file.name} type="button" aria-label={`Read ${cover.title}`} onClick={() => onRead(file)} className={row}>{inside}</button>
          })}
        </Card>
      )}
      {files?.length === 0 && <p className="mt-2 text-sm/6 text-stone-500">Books you download or open here show up in this list.</p>}
      <OpenEpub session={session} />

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

// tab: one of SHELVES, or none for the Library itself.
export default function Library({ session, books, summary, activity, tab, onChange }) {
  const [reading, setReading] = useState(null)
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const toggleSearch = () => {
    setQuery('')
    setSearching(!searching)
  }
  const q = norm(query)
  const shelf = SHELVES.find((s) => s.id === tab)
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
    if (!isApp || tab) return
    let live = true
    const list = () => localEpubs().then((find) => live && setFindEpub(() => find))
    list()
    // A book opened from Files is kept while this page stays mounted.
    window.addEventListener('crosspoint-downloads-changed', list)
    return () => { live = false; window.removeEventListener('crosspoint-downloads-changed', list) }
  }, [tab, bookIds, reading])

  const rows = shown.length > 0 && (
    <div className="mt-4 divide-y divide-stone-200 md:mt-8 md:grid md:grid-cols-4 md:gap-x-6 md:gap-y-8 md:divide-y-0 lg:grid-cols-5 xl:grid-cols-6">
      {shown.map((b) => <Row key={b.document} session={session} book={b} onChange={onChange} />)}
    </div>
  )

  return (
    <div className="px-4 pt-4 pb-4 md:px-8 md:pt-6 lg:px-12">
      {reading && <ReaderSheet session={session} file={reading} onClose={() => setReading(null)} />}
      {shelf && !searching && <BackBar back="#/stats" label="Stats" />}
      <h1 className={h1}>{shelf && !searching ? shelf.label : 'Library'}</h1>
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
      ) : shelf ? (rows || <div className="mt-4"><LibraryEmpty tab={tab} hasBooks={books.length > 0} /></div>) : (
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
            <ReadingCard session={session} book={shown[0]} epub={findEpub?.(shown[0], books)} onRead={setReading} />
          ) : <div className="mt-5"><LibraryEmpty tab="reading" hasBooks={books.length > 0} /></div>}
          {shown.length > 1 && (
            <section aria-label="Also reading" className="-mx-4 mt-5 flex snap-x scroll-px-4 gap-3.5 overflow-x-auto px-4 pt-0.5 pb-1 [scrollbar-width:none] md:mx-0 md:flex-wrap md:gap-6 md:overflow-visible md:px-0">
              {shown.slice(1).map((book) => <ShelfBook key={book.document} session={session} book={book} here={findEpub ? !!findEpub(book, books) : undefined} />)}
            </section>
          )}
          {(hasReadingTime(summary) || activity) && <Week summary={summary} activity={activity} />}
          {isApp && <PhoneBooks session={session} books={books} onRead={setReading} />}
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
