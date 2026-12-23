import { hasReadingTime, readingStreak } from './readingHistory.js'
import { useEffect, useMemo, useState } from 'react'
import { BookOpen, ChevronRight, Merge, Search, Smartphone, Star } from 'lucide-react'
import { ReadBook, ReaderSheet, libraryMatchKey, localEpubs } from './ReadBook.jsx'
import { isApp } from './api.js'
import { countFinishedBooks, useIncludeCrossPaperInFinishedBooks } from './crossPaperCounts.js'
import { StarRating, firstDuplicate, norm } from './Book.jsx'
import { STATUS, Sheet, Cover, EmptyAction, EmptyState, ProgressBar, ago, duration, pct, useSwipeTabs } from './ui.jsx'

function greeting() {
  const now = new Date()
  const h = now.getHours() + now.getMinutes() / 60
  // 5am-noon morning, noon-4:30pm afternoon, 4:30-10pm evening; the small hours get their own.
  if (h >= 5 && h < 12) return 'Good morning'
  if (h >= 12 && h < 16.5) return 'Good afternoon'
  if (h >= 16.5 && h < 22) return 'Good evening'
  return 'Hello, night owl'
}

// Reading and Paused books show as cards; the other shelves as rows.
const CARD_TABS = ['reading', 'paused']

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
        <a href={`#/book/${book.document}`} className="block truncate font-display md:text-sm text-[0.95rem] font-semibold text-stone-900 outline-none after:absolute after:inset-0 focus-visible:underline">{book.title || book.filename || 'Untitled book'}</a>
        <p className="truncate text-xs text-stone-500">{book.author}</p>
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

export default function Library({ session, books, summary, activity, tab: initialTab, onChange }) {
  const includeCrossPaper = useIncludeCrossPaperInFinishedBooks(session)
  const [reading, setReading] = useState(null)
  const [tab, setTabState] = useState(STATUS.some((s) => s.id === initialTab) ? initialTab : 'reading')
  const [query, setQuery] = useState('')
  // The Library nav link (#/) keeps this page mounted: follow the URL back to Reading.
  useEffect(() => {
    const on = () => {
      const m = /^#\/library\/([\w-]+)$/.exec(location.hash)
      if (m || location.hash === '#/' || location.hash === '') setTabState(STATUS.some((s) => s.id === m?.[1]) ? m[1] : 'reading')
    }
    addEventListener('hashchange', on)
    return () => removeEventListener('hashchange', on)
  }, [])
  // In the URL (#/library/<tab>), so back from a book returns here. replaceState: switching
  // tabs adds no history entries.
  const setTab = (id) => {
    setTabState(id)
    history.replaceState(history.state, '', id === 'reading' ? '#/' : `#/library/${id}`)
  }
  const q = norm(query)
  useSwipeTabs(q ? [] : STATUS.map((s) => s.id), tab, setTab)
  const counts = Object.fromEntries(STATUS.map((s) => [s.id, books.filter((b) => b.status === s.id).length]))
  const finishedCount = countFinishedBooks(books, includeCrossPaper)
  const shown = q
    ? books.filter((b) => [b.title || b.filename, b.author].some((value) => norm(value).includes(q)))
    : sortForTab(books.filter((b) => b.status === tab), tab, activity)
  // First book that looks like another synced copy of itself.
  // Only when the books change, not on every render.
  const dupe = useMemo(() => firstDuplicate(books), [books])
  // Finds each reading book's EPUB on this phone; listed again when the set of books changes,
  // not when a saved position replaces a book.
  const [findEpub, setFindEpub] = useState(null)
  const bookIds = libraryMatchKey(books)
  useEffect(() => {
    if (!isApp || !CARD_TABS.includes(tab)) return
    let live = true
    const list = () => localEpubs().then((find) => live && setFindEpub(() => find))
    list()
    // A book opened from Files is kept while this page stays mounted.
    window.addEventListener('crosspoint-downloads-changed', list)
    return () => { live = false; window.removeEventListener('crosspoint-downloads-changed', list) }
  }, [tab, bookIds])
  // Totals count only books the library shows, as Stats does: metadata-less
  // syncs are hidden everywhere (unless Settings shows them), so they mustn't add a "finished" here (#18).
  const listed = new Set(books.map((b) => b.document))
  const read = (activity?.books ?? []).filter((b) => listed.has(b.document))

  return (
    <div className="px-4 pt-6 pb-4 md:px-8 md:pt-6 lg:px-12">
      {reading && <ReaderSheet session={session} file={reading} onClose={() => setReading(null)} />}
      <p className="mb-1 inline-block -rotate-1 pr-12 font-hand text-2xl/7 text-brand-600">{greeting()}</p>
      <h1 className="pr-12 font-display text-3xl font-semibold tracking-tight text-stone-900 md:text-4xl">Your library</h1>

      {(hasReadingTime(summary) || activity) && (
        <div className="mt-4 grid grid-cols-3 divide-x divide-stone-200 rounded-xl bg-surface py-3 text-center ring-1 ring-stone-950/5">
          {(hasReadingTime(summary)
            ? [
                [readingStreak(summary, activity), 'day streak'],
                [duration(summary.seconds).split(' ')[0], 'read'],
                [finishedCount, 'finished'],
              ]
            : [
                [counts.reading, 'reading'],
                [read.reduce((n, b) => n + (b.pages_read ?? 0), 0).toLocaleString(), 'pages read'],
                [finishedCount, 'finished'],
              ]
          ).map(([v, l]) => (
            <div key={l}>
              <p className="font-display text-xl font-semibold text-stone-900">{v}</p>
              <p className="text-xs text-stone-500">{l}</p>
            </div>
          ))}
        </div>
      )}

      {dupe && (
        <a href={`#/book/${dupe.document}`} className="mt-4 flex items-center gap-2 rounded-xl bg-brand-50 px-4 py-3 text-sm text-brand-800 active:bg-brand-100">
          <Merge className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="font-semibold">{dupe.title}</span> appears more than once. Merge the copies to keep progress together.
          </span>
          <ChevronRight className="size-4 shrink-0" />
        </a>
      )}

      <div className="relative mt-6 md:max-w-md">
        <Search className="pointer-events-none absolute top-3.5 left-4 size-5 text-stone-400" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search books"
          placeholder="Search title or author"
          autoCapitalize="none"
          autoCorrect="off"
          enterKeyHint="search"
          className="h-12 w-full rounded-xl bg-surface pr-4 pl-12 text-base text-stone-900 ring-1 ring-stone-950/10 outline-none placeholder:text-stone-500 focus:ring-2 focus:ring-brand-500/60"
        />
      </div>
      {q && <p role="status" className="mt-2 text-sm text-stone-500">{shown.length} book{shown.length === 1 ? '' : 's'} found</p>}

      {!q && <div className="-mx-4 mt-5 md:mx-0 md:mt-8 md:px-0 flex gap-5 overflow-x-auto px-4 pb-1 [scrollbar-width:none]">
        {STATUS.map((s) => (
          <button
            key={s.id}
            onClick={() => setTab(s.id)}
            aria-pressed={tab === s.id}
            className={`flex min-h-11 shrink-0 items-center gap-1.5 border-b-2 py-2 text-sm font-medium transition ${
              tab === s.id ? 'border-brand-500 text-brand-700' : 'border-transparent text-stone-500'
            }`}
          >
            {s.label} <span className="ml-0.5 text-xs tabular-nums">{counts[s.id]}</span>
          </button>
        ))}
      </div>}

      {!q && CARD_TABS.includes(tab) && shown.map((book) => <ReadingCard key={book.document} session={session} book={book} epub={findEpub?.(book, books)} onRead={setReading} />)}

      <div className="mt-4">
        {(q || !CARD_TABS.includes(tab)) && shown.length > 0 && (
          <div className="divide-y divide-stone-200 md:mt-8 md:grid md:grid-cols-4 md:gap-x-6 md:gap-y-8 md:divide-y-0 lg:grid-cols-5 xl:grid-cols-6">
            {shown.map((b) => (
              <Row key={b.document} session={session} book={b} onChange={onChange} />
            ))}
          </div>
        )}
        {shown.length === 0 && (q
          ? <EmptyState compact icon={Search} title="No books match">Try another title or author.</EmptyState>
          : <LibraryEmpty tab={tab} hasBooks={books.length > 0} />)}
      </div>

    </div>
  )
}

// What each Library tab says when it's empty, and where to go instead.
const EMPTY = {
  reading: {
    note: 'Your shelf is waiting',
    title: 'Nothing in progress',
    body: 'Open a book on your CrossPoint and it shows up here as it syncs.',
    action: isApp ? ['#/browse', 'Find a book'] : null,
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
