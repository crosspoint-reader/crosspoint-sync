import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowLeft, ChevronLeft, ChevronRight, Shuffle } from 'lucide-react'
import { Trans } from 'react-i18next'
import { api, cached } from './api.js'
import { includeInFinishedBooks, useIncludeCrossPaperInFinishedBooks } from './crossPaperCounts.js'
import { localDay, longestRun, readDates, shadeLevels } from './readingHistory.js'
import { renderYearCard } from './shareCard.js'
import ShareSheet from './ShareSheet.jsx'
import { Card, Cover, FadeIn, OfflineNote, ShareIcon, arrowButton, useLoad } from './ui.jsx'
import { useNativeBack, useNativeButton } from './tabbar.js'
import { language, locale, t } from './i18n.js'
import WeekGrid, { FALLBACK_PAGES, SHADES, ShadeLegend, WEEKDAYS, dayLabel } from './WeekGrid.jsx'

const dayOf = (unix) => localDay(new Date(unix * 1000))

/** Finished books that count: shown in the library, and CrossPaper editions only when the setting includes them. */
export const countedFinishes = (activity, info, includeCrossPaper) =>
  (activity?.books ?? []).filter((b) => b.finished_at && info.has(b.document) && includeInFinishedBooks(info.get(b.document), includeCrossPaper))

/** One year of reading, from data the app already has. */
export function yearInBooks({ year, books, activity, clippings = [], summary, includeCrossPaper }) {
  const info = new Map(books.map((b) => [b.document, b]))
  const inYear = (day) => day?.startsWith(`${year}-`)
  const counted = countedFinishes(activity, info, includeCrossPaper)
  const finished = counted
    .filter((b) => inYear(dayOf(b.finished_at)))
    .map((b) => ({ ...info.get(b.document), ...b, page_count: b.page_count ?? info.get(b.document).page_count }))
    .sort((a, b) => a.finished_at - b.finished_at)

  const daily = (summary?.daily ?? []).filter((d) => inYear(d.date))
  // The same days as the calendar on Stats.
  const readingDays = [...new Set([...readDates(summary, activity).filter(inYear), ...daily.filter((d) => d.seconds > 0 && d.date <= localDay(new Date())).map((d) => d.date)])].sort()
  // Pages per day from the books the library shows: hidden metadata-less books don't count, as on Stats.
  // Day and book pages are rounded separately, so add up the shown books instead of subtracting the hidden ones.
  const shownPages = (d) => {
    const shown = d.books?.filter((b) => info.has(b.document))
    return !shown || shown.length === d.books.length ? d.pages : shown.reduce((n, b) => n + b.pages, 0)
  }
  const yearDays = (activity?.days ?? []).filter((d) => inYear(d.day)).map((d) => ({ day: d.day, pages: shownPages(d) }))
  const seconds = daily.reduce((n, d) => n + d.seconds, 0)

  const paged = finished.filter((b) => b.page_count)
  // Each page counts once over the years: a finished book adds its length in the year it was finished, less
  // the pages synced in earlier years. Any other book adds the pages synced this year.
  const finishYear = new Map(counted.map((b) => [b.document, Number(dayOf(b.finished_at).slice(0, 4))]))
  const earlier = new Map()
  let pages = 0
  for (const d of activity?.days ?? []) {
    for (const b of d.books ?? []) {
      if (!info.has(b.document)) continue
      if (d.day < `${year}-`) earlier.set(b.document, (earlier.get(b.document) ?? 0) + b.pages)
      else if (inYear(d.day) && !(finishYear.get(b.document) <= year)) pages += b.pages
    }
  }
  for (const b of paged) pages += Math.max(0, b.page_count - (earlier.get(b.document) ?? 0))
  const byPages = [...paged].sort((a, b) => b.page_count - a.page_count)
  const fastest = finished.filter((b) => b.days_to_finish > 0).sort((a, b) => a.days_to_finish - b.days_to_finish)[0]
  const kept = clippings.filter((c) => c.created_at && inYear(dayOf(c.created_at)) && info.has(c.document))
  const perBook = new Map()
  for (const c of kept) perBook.set(c.document, (perBook.get(c.document) ?? 0) + 1)

  // A line from the best-loved book with highlights: short enough to read at a glance.
  const fits = kept.filter((c) => c.text && c.text.length >= 30 && c.text.length <= 220)
  const love = (c) => info.get(c.document)?.user_rating ?? 0
  // The best few, so the reader can step to another one.
  const lines = [...fits].sort((a, b) => love(b) - love(a) || (perBook.get(b.document) ?? 0) - (perBook.get(a.document) ?? 0) || a.created_at - b.created_at).slice(0, 20)

  // Authors: the most-read one, and how many were new to you this year.
  const authorOf = (b) => (b.author || '').trim()
  const byAuthor = new Map()
  for (const b of finished) if (authorOf(b)) byAuthor.set(authorOf(b), (byAuthor.get(authorOf(b)) ?? 0) + 1)
  const [topName, topCount] = [...byAuthor].sort((a, b) => b[1] - a[1])[0] ?? []
  const before = new Set(counted.filter((b) => dayOf(b.finished_at) < `${year}-`).map((b) => authorOf(info.get(b.document))))
  const newAuthors = [...byAuthor.keys()].filter((a) => !before.has(a)).length

  // Pages by weekday, Monday first.
  const weekdays = [0, 0, 0, 0, 0, 0, 0]
  for (const d of yearDays) weekdays[(new Date(`${d.day}T12:00`).getDay() + 6) % 7] += d.pages
  const bestWeekday = weekdays.some(Boolean) ? weekdays.indexOf(Math.max(...weekdays)) : null

  const timed = finished.filter((b) => b.days_to_finish > 0)

  return {
    year,
    finished,
    topAuthor: topCount > 1 ? { name: topName, books: topCount } : null,
    newAuthors,
    bestWeekday,
    weekdays,
    averageDays: timed.length ? Math.round(timed.reduce((n, b) => n + b.days_to_finish, 0) / timed.length) : null,
    highlights: kept.length,
    pages,
    allPaged: paged.length === finished.length,
    seconds,
    readingDays,
    dayPages: new Map(yearDays.filter((d) => d.pages > 0).map((d) => [d.day, d.pages])),
    streak: longestRun(readingDays),
    records: {
      longest: byPages[0],
      shortest: byPages.length > 1 ? byPages.at(-1) : undefined,
      fastest,
    },
    lines: lines.map((c) => ({ ...c, book: info.get(c.document) })),
  }
}

// Columns of slightly different widths, so covers next to each other never line up in rows.
const WALL = { narrow: { widths: [0.55, 0.45], gap: 0.036 }, wide: { widths: [0.27, 0.23, 0.265, 0.235], gap: 0.02 } }

/**
 * Places books, in order, on a staggered wall of covers. Of every five books the best rated (then
 * longest) gets a whole column width, the others share one in pairs. All sizes are fractions of
 * the wall's width, so the wall scales without measuring anything.
 */
export function coverWall(books, { widths, gap } = WALL.narrow) {
  const room = 1 - gap * (widths.length - 1)
  const columns = widths.map((share, i) => ({ x: widths.slice(0, i).reduce((n, w) => n + w * room + gap, 0), w: share * room }))
  // Puts each block (one or two covers side by side) in the column that ends highest.
  const lay = (blocks, start) => {
    const ends = [...start]
    const items = blocks.flatMap((block) => {
      const c = ends.reduce((best, y, i) => (y < ends[best] - 1e-9 ? i : best), 0)
      const w = (columns[c].w - gap * (block.length - 1)) / block.length
      const y = ends[c]
      ends[c] += w * 1.5 + gap
      return block.map((book, i) => ({ book, x: columns[c].x + i * (w + gap), y, w }))
    })
    return { items, ends }
  }
  const spread = (ends) => Math.max(...ends) - Math.min(...ends)

  const ranked = (group) => [...group].sort((a, b) => (b.user_rating ?? 0) - (a.user_rating ?? 0) || (b.page_count ?? 0) - (a.page_count ?? 0))
  // The `big` best books alone, the rest in pairs.
  const blocksOf = (group, big) => {
    const alone = ranked(group).slice(0, big)
    const rest = group.filter((b) => !alone.includes(b))
    const pairs = rest.flatMap((b, i) => (i % 2 ? [] : [rest.slice(i, i + 2)]))
    return [...alone.map((b) => [b]), ...pairs]
  }

  const groups = []
  for (let i = 0; i < books.length; i += 5) groups.push(books.slice(i, i + 5))
  let wall = { items: [], ends: columns.map(() => 0) }
  const add = (at, blocks) => {
    const next = lay(blocks, at.ends)
    return { items: [...at.items, ...next.items], ends: next.ends }
  }
  const tail = groups.splice(-2)
  groups.forEach((group, i) => {
    // Every other group starts with its small covers, so big ones don't pile up in one column.
    const blocks = blocksOf(group, 1)
    wall = add(wall, i % 2 ? blocks.reverse() : blocks)
  })
  // The last two groups go wherever the columns end closest together, so no hole is left at the bottom.
  // Only splits that leave an even number for the pairs.
  const options = (group) => [1, 2, 3, 0].filter((big) => big <= group.length && (group.length - big) % 2 === 0).flatMap((big) => [blocksOf(group, big), blocksOf(group, big).reverse()])
  const ways = tail.reduce((walls, group) => walls.flatMap((w) => options(group).map((blocks) => add(w, blocks))), [wall])
  wall = ways.reduce((a, b) => (spread(b.ends) < spread(a.ends) - 1e-9 ? b : a))

  // Back in the order of the books, for screen readers.
  const order = new Map(books.map((b, i) => [b, i]))
  return { items: wall.items.sort((a, b) => order.get(a.book) - order.get(b.book)), height: Math.max(...wall.ends) - gap }
}

const title = (b) => b?.title || b?.filename || t('common.untitledBook')
const list = (items) => new Intl.ListFormat(language).format(items)
const longDate = (day) => new Date(`${day}T12:00`).toLocaleDateString(language, { month: 'long', day: 'numeric' })

// The year in the same week grid and shades as Reading days on Stats.
// Each picture on this page is one VoiceOver item (role="img") with a sentence that says what it shows,
// so the focus ring outlines the picture.
function Calendar({ year, days, pages, streak }) {
  const read = new Set(days)
  const { level } = shadeLevels(pages, { fallback: FALLBACK_PAGES })
  const jan1 = new Date(year, 0, 1, 12)
  const weeks = []
  for (let m = new Date(year, 0, 1 - ((jan1.getDay() + 6) % 7), 12); m.getFullYear() <= year; m = new Date(m.getFullYear(), m.getMonth(), m.getDate() + 7, 12)) weeks.push(m)
  const cell = (d, round, style) => {
    const day = localDay(d)
    if (d.getFullYear() !== year) return <div key={day} className="aspect-square" style={style} />
    // As on Stats: a read day with no synced pages gets the middle shade.
    const shade = pages.has(day) ? SHADES[level(pages.get(day))] : read.has(day) ? SHADES[2] : SHADES[0]
    return <div key={day} style={style} className={`aspect-square ${round} ${shade}`} />
  }
  return (
    <div className="-mt-3">
      <div role="img" aria-label={streak.length > 1
        ? t('year.calendarStreak', { count: days.length, year, from: longDate(streak[0]), to: longDate(streak.at(-1)) })
        : t('year.calendar', { count: days.length, year })}>
        <WeekGrid weeks={weeks} cell={cell} year locale={language} />
        {pages.size > 0 && <div className="mt-3"><ShadeLegend /></div>}
      </div>
    </div>
  )
}

// A cover with a glowing placeholder in its place until it has loaded. The placeholder goes once
// the cover has faded in: left behind it, it would show around the cover's round corners.
const Art = ({ className = '', ...cover }) => (
  <span className={`relative block rounded-md transition-[background-color,box-shadow] delay-300 duration-0 has-[.shimmer]:bg-stone-200 has-[.shimmer]:ring-1 has-[.shimmer]:ring-stone-300 has-[.shimmer]:ring-inset ${className}`}>
    <FadeIn books={[cover.book]} className="size-full"><Cover {...cover} className="size-full" /></FadeIn>
  </span>
)

// How long each step takes, and the step after it.
const STEPS = { closed: [60, 'fan'], close: [260, 'swap'], swap: [140, 'fan'] }

// Covers of the year, dealt out from a stack into a fan when the page opens. On a tap the fan
// slides back into the stack, and the next covers roll out of it to both sides.
// shown: a ref that holds the books in the fan, for the share image.
function Ribbon({ session, books, shown }) {
  const [{ step, first, last }, set] = useState({ step: 'closed', first: 0, last: 0 })
  // Keyed by year by the caller, so a new year mounts closed and deals again.
  useEffect(() => {
    if (!STEPS[step]) return
    const [ms, then] = STEPS[step]
    const t = setTimeout(() => set((s) => ({ ...s, step: then })), ms)
    return () => clearTimeout(t)
  }, [step])
  const size = Math.min(5, books.length)
  const from = (start) => Array.from({ length: size }, (_, i) => books[(start + i) % books.length])
  const hand = from(first)
  const old = from(last)
  useEffect(() => {
    shown.current = step === 'close' ? old : hand // the next covers are still hidden while the fan closes
    return () => { shown.current = [] }
  })
  const next = (first + Math.min(5, books.length - 1)) % books.length
  // Loaded ahead, so a tap does not bring out empty covers.
  useEffect(() => { for (const b of from(next)) new Image().src = b.cover_url }, [next, books])
  // With five books or fewer the same ones come back in another order.
  const shuffle = () => step === 'fan' && set({
    step: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'fan' : 'close',
    first: next,
    last: first,
  })
  const busy = step === 'close' || step === 'swap'
  const cards = busy ? [...new Set([...old, ...hand])] : hand
  const mid = (size - 1) / 2
  const label = t('year.coversOf', { books: list(hand.map(title)) })
  return (
    // relative: overflow-hidden only clips absolute children of a positioned box.
    // On phones under 380px the fan is drawn smaller so the outer covers stay on screen.
    <div className="relative -mx-6 h-60 overflow-hidden">
      <div role="img" aria-label={label} className="flex h-full items-center justify-center max-[380px]:scale-[0.85]">
        {cards.map((b, i) => {
          const d = (hand.includes(b) ? hand.indexOf(b) : i) - mid
          const transform = step === 'fan'
            ? `translateX(${d * 58}px) translateY(${d * d * 5 - 14}px) rotate(${d * 6}deg)`
            : `translateY(${busy ? -6 : 16}px) rotate(${d * 1.5}deg) scale(${busy ? 0.98 : 0.94})`
          const hidden = step === 'closed' || (step === 'close' && !old.includes(b))
          return (
            <div
              key={b.document}
              className={`absolute w-24 ${COVER} transition-[transform,opacity] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${busy ? 'duration-300' : 'duration-[900ms]'}`}
              style={{ transform, opacity: hidden ? 0 : 1, transitionDelay: `${busy ? 0 : Math.abs(d) * 70}ms`, zIndex: (hand.includes(b) ? 20 : 10) - Math.round(Math.abs(d)) }}
            >
              <Art session={session} book={b} small className="aspect-[2/3]" />
            </div>
          )
        })}
      </div>
      {/* Empty until the first shuffle, so opening the page announces nothing. */}
      <p role="status" className="sr-only">{first !== last && label}</p>
      <button type="button" aria-label={t('year.otherCovers')} onClick={shuffle} className="absolute inset-0 z-30" />
    </div>
  )
}

// Every cover casts the same shadow.
const COVER = 'shadow-[0_8px_16px_-8px_rgba(0,0,0,0.45)]'
// The weekday bars: your day and the others differ in lightness, not only hue, for colour-blind readers.
const TONE = { high: 'bg-brand-600', on: 'bg-brand-300' }

// Type scale for this page: three roles, nothing in between.

const T = {
  lead: 'font-serif text-[1.375rem]/[1.4] text-pretty text-stone-900',
  body: 'text-[0.9375rem]/6 text-stone-600',
  meta: 'text-xs text-stone-500',
}

// One chapter is one Card. Its sentence is the heading: the page reads top to
// bottom as one story, so there are no numbers or topic labels to scan by.
function Chapter({ lead, children, note }) {
  return (
    <Card className="mt-4 p-5">
      {/* h2 so VoiceOver's rotor can jump between chapters. */}
      <h2 className={T.lead}>{lead}</h2>
      {children && <div className="mt-5">{children}</div>}
      {note && <p className={`mt-4 text-pretty ${T.body}`}>{note}</p>}
    </Card>
  )
}
// Round opening quote marks (a ball with a curved tail), drawn on the same 24px grid as the icons.
const QuoteMark = ({ className }) => (
  <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
    <circle cx="6.5" cy="15" r="3.5" />
    <circle cx="16.5" cy="15" r="3.5" />
    <path d="M3.2 15.6C2.6 11 4.7 7.4 9 5.8M13.2 15.6C12.6 11 14.7 7.4 19 5.8" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
  </svg>
)
const Em = ({ children, wrap }) => <span className={`${wrap ? '' : 'whitespace-nowrap '}text-brand-700 italic`}>{children}</span>
// For a name from the library inside <Trans>, which would read a "<" in it as a tag.
const EmName = ({ name }) => <Em wrap>{name}</Em>

// "+" when some finished books have no known length.
export const pagesOf = (y) => (y.pages > 0 ? `${y.pages.toLocaleString(locale)}${y.allPaged ? '' : '+'}` : null)

// Up to three [label, value] pairs, the same on the page and on the share image.
const headline = (y) => [
  [t('year.books', { count: y.finished.length }), y.finished.length],
  ...(pagesOf(y) ? [[t('year.pages'), pagesOf(y)]] : []),
  ...(y.readingDays.length ? [[t('year.readingDays', { count: y.readingDays.length }), y.readingDays.length]] : []),
]

// The year as an image: covers, three numbers and the most-read author.
function YearShare({ y, covers, onClose }) {
  const n = y.finished.length
  const pages = pagesOf(y)
  const books = (covers.length ? covers : y.finished.slice(0, 5)).map((b) => ({ title: title(b), cover_url: b.cover_url }))
  const card = { year: y.year, tiles: headline(y), books, author: y.topAuthor?.name }
  const mine = t('year.mine', { year: y.year })
  return (
    <ShareSheet
      heading={t('year.share')}
      meta={{
        title: t('year.shareTitle', { year: y.year }),
        postTitle: mine,
        fileName: t('year.fileName', { year: y.year }),
        text: t(pages ? 'shareCard.finishedPagesText' : 'shareCard.finishedText', { title: mine, count: n, pages }),
      }}
      renderKey={JSON.stringify(card)}
      render={() => renderYearCard(card)}
      onClose={onClose}
    />
  )
}

const wideScreen = window.matchMedia?.('(min-width: 48rem)')
const useWide = () => useSyncExternalStore(
  (changed) => {
    wideScreen?.addEventListener('change', changed)
    return () => wideScreen?.removeEventListener('change', changed)
  },
  () => Boolean(wideScreen?.matches)
)

// Every finished book, as a wall of covers in different sizes. Each one opens its book.
function Wall({ session, books, onPick }) {
  const wide = useWide()
  const { items, height } = useMemo(() => coverWall(books, wide ? WALL.wide : WALL.narrow), [books, wide])
  const pct = (n) => `${n * 100}%`
  return (
    // role: Safari drops list semantics from lists without bullets.
    <ul role="list" className="relative" style={{ aspectRatio: `1 / ${height}` }}>
      {items.map(({ book: b, x, y, w }) => (
        <li key={b.document} className="absolute aspect-[2/3]" style={{ left: pct(x), top: pct(y / height), width: pct(w) }}>
          <a href={`#/book/${b.document}`} onClick={onPick} aria-label={`${title(b)}${b.author ? `, ${b.author}` : ''}`} className="block size-full active:opacity-80">
            <Art session={session} book={b} small={w < 0.3} className="size-full" />
          </a>
        </li>
      ))}
    </ul>
  )
}

// Where the reader was when a cover took them to its book, so Back returns there.
let left = null

// A native button that can come and go: hooks can't be called conditionally.
function NativeButton({ id, onClick, onSelect, ...options }) {
  useNativeButton(id, options, onClick, onSelect)
  return null
}

export default function YearInBooks({ session, books, activity, summary, notice }) {
  const includeCrossPaper = useIncludeCrossPaperInFinishedBooks(session)
  const [clippings] = useLoad(() => api.allClippings(session, books), [session, books], `clippings:${session.username}`, () => cached.clippings(session), { retries: 2 })
  const years = useMemo(() => {
    const info = new Map(books.map((b) => [b.document, b]))
    const ys = new Set(countedFinishes(activity, info, includeCrossPaper).map((b) => new Date(b.finished_at * 1000).getFullYear()))
    ys.add(new Date().getFullYear())
    return [...ys].sort()
  }, [activity, books, includeCrossPaper])
  const [resume] = useState(() => left)
  const [year, setYear] = useState(() => resume?.year ?? new Date().getFullYear())
  const y = useMemo(
    () => yearInBooks({ year, books, activity, clippings: clippings ?? [], summary, includeCrossPaper }),
    [year, books, activity, clippings, summary, includeCrossPaper]
  )
  const at = years.indexOf(year)
  // iPhone: glass buttons in the navigation bar (here and below) replace the HTML row.
  useNativeBack('#/stats')
  const [pick, setPick] = useState(0)
  const fan = useRef([])
  const [sharing, setSharing] = useState(null) // the books on the share image
  // A new year starts at its title, not where the last one was scrolled to.
  const top = useRef(resume?.top ?? 0)
  useEffect(() => {
    left = null
    setPick(0)
    window.scrollTo({ top: top.current })
    top.current = 0
  }, [year])
  // A refresh can bring fewer passages than the one picked.
  const quote = y.lines[pick % (y.lines.length || 1)]
  const hours = Math.round(y.seconds / 3600)
  const n = y.finished.length
  const r = y.records
  const weekdayName = (i) => new Date(2024, 0, 1 + i).toLocaleDateString(language, { weekday: 'long' }) // 1 Jan 2024 is a Monday
  const streak = y.streak
  // Small facts, each a figure and a sentence. Only the ones the data supports are shown.
  const authorBooks = y.topAuthor ? y.finished.filter((b) => (b.author || '').trim() === y.topAuthor.name) : []
  const authorCovers = [...authorBooks.filter((b) => b.cover_url), ...authorBooks.filter((b) => !b.cover_url)].slice(0, 4)
  // A ribbon of the year's covers for the opening, spread across the months.
  const art = useMemo(() => y.finished.filter((b) => b.cover_url), [y.finished])
  const ribbon = useMemo(() => art.length <= 5 ? art : Array.from({ length: 5 }, (_, i) => art[Math.round((i * (art.length - 1)) / 4)]), [art])
  const deck = useMemo(() => [...new Set([...ribbon, ...art])], [ribbon, art])
  const share = () => setSharing(fan.current.length ? fan.current : ribbon)
  const maxWeekday = Math.max(1, ...y.weekdays)

  const day = y.bestWeekday !== null ? weekdayName(y.bestWeekday) : null

  return (
    <div className="mx-auto max-w-2xl px-6 pt-5 pb-20 md:pt-8">
      <nav className="native-hide -mx-2 flex items-center justify-between text-stone-500">
        <a href="#/stats" className="flex h-11 items-center gap-1.5 rounded-full pr-4 pl-2 text-lg font-semibold text-brand-600 transition active:bg-stone-200/70 md:hover:bg-stone-100">
          <ArrowLeft className="size-6" strokeWidth={2} /> {t('stats.title')}
        </a>
        <div className="flex">
          {n > 0 && <button type="button" aria-label={t('year.share')} onClick={share} className={arrowButton}><ShareIcon className="size-5" /></button>}
          <button type="button" aria-label={t('year.previous')} disabled={at <= 0} onClick={() => setYear(years[at - 1])} className={arrowButton}><ChevronLeft className="size-5" /></button>
          <button type="button" aria-label={t('year.next')} disabled={at >= years.length - 1} onClick={() => setYear(years[at + 1])} className={arrowButton}><ChevronRight className="size-5" /></button>
        </div>
      </nav>
      {/* Year first: the bar fills from the right edge, so Share sits to its left. */}
      <NativeButton
        id="year"
        sfSymbol="calendar"
        anchor="topTrailing"
        label={t('year.year')}
        menu={[...years].reverse().map((v) => ({ id: String(v), title: String(v), ...(v === year ? { sfSymbol: 'checkmark' } : {}) }))}
        onClick={() => setYear(years[(at - 1 + years.length) % years.length])}
        onSelect={(id) => setYear(Number(id))}
      />
      {n > 0 && <NativeButton id="share" sfSymbol="square.and.arrow.up" anchor="topTrailing" label={t('year.share')} onClick={share} />}

      {notice || <OfflineNote className="mt-4" />}
      {sharing && <YearShare y={y} covers={sharing} onClose={() => setSharing(null)} />}
      {/* Without activity there is nothing to count yet: never call that an empty year. */}
      {!activity ? (
        !notice && <p role="status" className="mt-10 text-sm text-stone-500">{t('common.loading')}</p>
      ) : (
      <>
      <header className="mt-10 mb-10 text-center">
        {/* Set like a book's title page: the year is the title, the rest a subtitle. */}
        {/* Polite: switching the year reads the new title once. */}
        <h1 aria-live="polite">
          <span className="block font-serif text-[5.5rem] leading-[0.9] font-medium tracking-[-0.02em] text-stone-900">{year}</span>{' '}
          <span className="mt-3 inline-block -rotate-1 font-hand text-3xl font-medium text-brand-600">{t('year.title')}</span>
        </h1>
        {ribbon.length > 3 && <Ribbon key={year} session={session} books={deck} shown={fan} />}
        {n ? (
          <div role="img" aria-label={`${list(headline(y).map(([label, value]) => `${value} ${label}`))}.`} className={`flex justify-center ${ribbon.length > 3 ? '' : 'mt-8'}`}>
            {headline(y).map(([label, value]) => (
              <div key={label} className="w-1/3 max-w-40">
                <p className="text-2xl font-semibold text-stone-900">{value}</p>
                <p className="mt-0.5 text-sm text-stone-500">{label}</p>
              </div>
            ))}
          </div>
        ) : <p className={`mt-8 ${T.lead}`}>{t('year.empty')}</p>}
      </header>

      {day && (
        <Chapter
          lead={<Trans i18nKey="year.weekday" components={{ em: <Em /> }} values={{ day }} />}
          note={y.averageDays && <>{t('year.averageDays', { count: y.averageDays })}{r.fastest && r.fastest.days_to_finish < y.averageDays && ` ${t('year.fastest', { count: r.fastest.days_to_finish, title: title(r.fastest) })}`}</>}
        >
          <div role="img" aria-label={t('year.pagesByWeekday', { days: list(y.weekdays.map((v, i) => `${weekdayName(i)} ${v.toLocaleString(locale)}`)) })} className="flex h-24 items-end justify-between">
            {y.weekdays.map((v, i) => (
              <div key={i} className="flex w-7 flex-col items-center gap-2">
                <div className={`w-full rounded-[3px] ${i === y.bestWeekday ? TONE.high : TONE.on}`} style={{ height: Math.max(6, (v / maxWeekday) * 72) }} />
                <span className={i === y.bestWeekday ? 'text-xs font-semibold text-brand-700' : T.meta}>{dayLabel(WEEKDAYS[i])}</span>
              </div>
            ))}
          </div>
        </Chapter>
      )}

      {y.topAuthor && (
        <Chapter
          lead={<Trans i18nKey="year.topAuthor" count={y.topAuthor.books} components={{ author: <EmName name={y.topAuthor.name} /> }} />}
          note={y.newAuthors > 0 && t('year.newAuthors', { count: y.newAuthors })}
        >
          <div role="img" aria-label={t('year.coversOf', { books: list(authorCovers.map(title)) })} className="grid grid-cols-4 gap-3">
            {authorCovers.map((b) => (
              <span key={b.document} className={COVER}><Art session={session} book={b} small className="aspect-[2/3]" /></span>
            ))}
          </div>
        </Chapter>
      )}

      {r.longest && r.shortest && (
        <Chapter
          lead={<Trans i18nKey="year.longestShortest" components={{ longest: <EmName name={title(r.longest)} />, shortest: <EmName name={title(r.shortest)} /> }} />}
        >
          {/* Big book, small book: the size difference is the point. */}
          <div role="img" aria-label={t('year.longestNextTo', { longest: title(r.longest), longestPages: t('year.pageCount', { count: r.longest.page_count }), shortest: title(r.shortest), shortestPages: t('year.pageCount', { count: r.shortest.page_count }) })} className="flex w-fit items-end gap-5">
            {[[r.longest, 'w-24'], [r.shortest, 'w-14']].map(([b, w]) => (
              <div key={b.document}>
                <span className={`block ${w} ${COVER}`}><Art session={session} book={b} small className="aspect-[2/3]" /></span>
                <span className={`mt-2 block ${T.meta}`}>{t('year.pageCount', { count: b.page_count })}</span>
              </div>
            ))}
          </div>
        </Chapter>
      )}

      {y.readingDays.length > 0 && (
        <Chapter
          lead={<>
            <Trans i18nKey={hours ? 'year.readOnHours' : 'year.readOn'} count={y.readingDays.length} components={{ em: <Em /> }} values={{ hours: t('year.hours', { count: hours }) }} />
            {streak.length > 1 && <> <Trans i18nKey="year.streak" count={streak.length} components={{ em: <Em /> }} /></>}
          </>}
        >
          <Calendar year={year} days={y.readingDays} pages={y.dayPages} streak={streak} />
        </Chapter>
      )}

      {quote && (
        <Card className="mt-4 p-5">
          {/* Polite: a new passage is read once the reader taps the button, without interrupting. */}
          <figure aria-live="polite">
            {/* The quote mark and the shuffle button share the top row. */}
            <div className="flex items-center justify-between">
              <QuoteMark className="size-6 text-brand-600" />
              {y.lines.length > 1 && (
                <button
                  type="button"
                  aria-label={t('year.anotherPassage')}
                  onClick={() => setPick((n) => ((n % y.lines.length) + 1) % y.lines.length)}
                  className="-my-2.5 -mr-2.5 grid size-11 place-items-center rounded-full text-stone-500 active:bg-stone-100 md:hover:bg-stone-100"
                >
                  <Shuffle className="size-4" strokeWidth={1.75} />
                </button>
              )}
            </div>
            <blockquote className={`mt-3 ${T.lead} italic`}>{quote.text}</blockquote>
            <figcaption className={`mt-4 text-pretty ${T.body}`}>
              {t('year.quoteFrom', { count: y.highlights, title: title(quote.book) })}
            </figcaption>
          </figure>
        </Card>
      )}

      {n > 0 && (
        <Chapter lead={<Trans i18nKey="year.yourBooks" components={{ em: <Em /> }} values={{ year }} />}>
          <Wall session={session} books={y.finished} onPick={() => { left = { year, top: window.scrollY } }} />
        </Chapter>
      )}

      <footer className="mt-6">
        <p className={`${T.lead} italic`}>{t('year.onTo', { year: year + 1 })}</p>
      </footer>
      </>
      )}
    </div>
  )
}
