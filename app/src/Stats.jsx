import { Fragment, useEffect, useRef, useState } from 'react'
import { BookOpen, CalendarDays, ChevronLeft, ChevronRight, CircleCheck } from 'lucide-react'
import ShareSheet from './ShareSheet.jsx'
import { ReadingGoalCard } from './ReadingGoals.jsx'
import { renderCalendarCard, renderStatsCard } from './shareCard.js'
import { Card, Cover, EmptyState, ProgressBar, ShareIcon, Tabs, ViaHardcover, duration, pct } from './ui.jsx'
import { isPace, moodEmoji } from './moods.js'
import { countFinishedBooks, includeInFinishedBooks, useIncludeCrossPaperInFinishedBooks } from './crossPaperCounts.js'
import { decodeHistory, hasReadingTime, localDay, longestReadingStreak, readingStreak, shadeLevels } from './readingHistory.js'

export { decodeHistory } from './readingHistory.js'

// Shades for the reading calendar, light to dark; levels 1-4 are relative to your median day.
const SHADES = ['bg-stone-100', 'bg-brand-200', 'bg-brand-300', 'bg-brand-400', 'bg-brand-500']
const FALLBACK_SECONDS = 30 * 60 // median assumed until there is enough history
const FALLBACK_PAGES = 20
// A day the reader marked read but recorded no amount for: outlined, not shaded.
const UNKNOWN_SHADE = 'bg-stone-100 ring-1 ring-inset ring-brand-400'
const UNMEASURED = 'read, no time recorded'

function ShadeLegend({ unknown }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[0.65rem] text-stone-400">
      <div className="flex items-center gap-1">
        Less
        {SHADES.map((c) => (
          <span key={c} aria-hidden="true" className={`size-2.5 rounded-[2px] ${c}`} />
        ))}
        More
      </div>
      {unknown && (
        <div className="flex items-center gap-1">
          <span aria-hidden="true" className={`size-2.5 rounded-[2px] ${UNKNOWN_SHADE}`} />
          {unknown}
        </div>
      )}
    </div>
  )
}

// A tooltip for grid cells carrying data-tip: follows the mouse on hover, and on
// touch shows while a finger is held down (sliding across cells updates it).
function useCellTip() {
  const box = useRef(null)
  const [tip, setTip] = useState(null)
  const show = (el) => {
    const cell = el?.closest?.('[data-tip]')
    if (!cell || !box.current?.contains(cell)) return setTip(null)
    const outer = box.current.getBoundingClientRect()
    const r = cell.getBoundingClientRect()
    const x = r.left + r.width / 2 - outer.left
    // Keep the bubble inside the card near the edges.
    setTip({ text: cell.dataset.tip, x: Math.min(Math.max(x, 128), outer.width - 128), y: r.top - outer.top })
  }
  const hide = () => setTip(null)
  const handlers = {
    'data-no-swipe': '', // a finger dragged across the grid reads days, it doesn't change tabs
    onPointerOver: (e) => e.pointerType === 'mouse' && show(e.target),
    onPointerLeave: (e) => e.pointerType === 'mouse' && hide(),
    onPointerDown: (e) => e.pointerType !== 'mouse' && show(e.target),
    onPointerMove: (e) => e.pointerType !== 'mouse' && tip && show(document.elementFromPoint(e.clientX, e.clientY)),
    onPointerUp: (e) => e.pointerType !== 'mouse' && hide(),
    onPointerCancel: hide,
    onContextMenu: (e) => e.nativeEvent.pointerType === 'touch' && e.preventDefault(),
  }
  const bubble = tip && (
    <div
      role="tooltip"
      className="pointer-events-none absolute z-20 -translate-x-1/2 -translate-y-full rounded-md bg-stone-900 px-2 py-1 text-center w-max max-w-64 font-mono text-[0.7rem] whitespace-normal text-stone-50 shadow-md"
      style={{ left: tip.x, top: tip.y - 6 }}
    >
      {tip.text}
    </div>
  )
  return { box, handlers, bubble }
}

// Cells are pressed and held for their tooltip: no long-press text selection or callout.
const NO_CALLOUT = { WebkitTouchCallout: 'none' }

// Readers that sent stats, with repeats grouped: "2 CrossInk readers, KOReader".
// Device names come from the firmware, so every CrossInk reader is "CrossInk".
const deviceList = (devices) => {
  const counts = new Map()
  for (const d of devices) {
    const name = d.device || d.device_id
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return [...counts].map(([name, n]) => (n > 1 ? `${n} ${name} readers` : name)).join(', ')
}

function Bars({ title, labels, values }) {
  const max = Math.max(...values, 1)
  return (
    <Card className="mt-4 p-4">
      <h2 className="font-display text-lg font-semibold text-stone-900">{title}</h2>
      {/* One grid for all rows, so the value column fits the widest duration and the bars share what's left. */}
      <div className="mt-3 grid grid-cols-[4rem_1fr_auto] items-center gap-x-3 gap-y-2 text-xs">
        {labels.map((l, i) => (
          <Fragment key={l}>
            <span className="text-stone-500">{l}</span>
            <div className="h-2.5 overflow-hidden rounded-full bg-stone-100">
              <div className="h-full rounded-full bg-brand-500" style={{ width: `${(values[i] / max) * 100}%` }} />
            </div>
            <span className="text-right font-mono whitespace-nowrap text-stone-500">{duration(values[i])}</span>
          </Fragment>
        ))}
      </div>
    </Card>
  )
}

// Moods and genres across your books (from Hardcover's catalog, via the server).
// Counts each book once per tag; DNF books are left out of your taste profile.
function tagCounts(books, field) {
  const counts = new Map()
  for (const b of books) for (const t of b[field] ?? []) counts.set(t, (counts.get(t) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}

// Top moods across the given documents (most common first), for share cards.
function topMoods(books, documents, n = 3) {
  const byDoc = new Map(books.map((b) => [b.document, b]))
  const picked = [...new Set(documents)].map((d) => byDoc.get(d)).filter((b) => b && b.status !== 'dnf')
  return tagCounts(picked, 'moods').filter(([m]) => !isPace(m)).slice(0, n).map(([m]) => m)
}

// Moods as outlined stickers, with how many of your books carry each.
function MoodStickers({ rows }) {
  return (
    <div className="mt-3 flex flex-wrap gap-x-3 gap-y-4 pt-1">
      {rows.map(([mood, n]) => (
        <span
          key={mood}
          className="relative inline-flex items-center gap-1.5 rounded-full border-2 border-stone-900 bg-surface px-3.5 py-1.5 text-base font-semibold text-stone-900 shadow-[3px_3px_0_var(--color-stone-900)]"
        >
          <span aria-hidden="true">{moodEmoji(mood)}</span>
          {mood}
          <span className="absolute -top-2.5 -right-2 grid size-5 place-items-center rounded-full bg-brand-500 font-mono text-[0.6rem] text-white ring-2 ring-surface">
            {n}
          </span>
        </span>
      ))}
    </div>
  )
}

// Genres as book spines on a shelf: taller spine, more books.
const SPINES = [
  'bg-brand-500 text-white',
  'bg-brand-300 text-stone-900',
  'bg-stone-300 text-stone-900',
  'bg-brand-200 text-stone-900',
  'bg-brand-400 text-white',
]
const SPINE_WIDTHS = ['w-14', 'w-12', 'w-16', 'w-11', 'w-13']
function GenreShelf({ rows }) {
  const max = Math.max(...rows.map(([, n]) => n), 1)
  return (
    <div>
      <div className="flex h-48 items-end justify-center gap-1.5 px-2">
        {rows.map(([genre, n], i) => (
          <div
            key={genre}
            title={`${genre}: ${n} book${n === 1 ? '' : 's'}`}
            style={{ height: `${45 + (n / max) * 55}%` }}
            className={`relative flex shrink-0 flex-col items-center justify-between rounded-t-md pt-2 pb-1.5 ${SPINES[i % SPINES.length]} ${SPINE_WIDTHS[i % SPINE_WIDTHS.length]}`}
          >
            {/* Two thin bands near the top, like a printed spine */}
            <span className="absolute inset-x-1.5 top-1.5 h-px bg-current opacity-30" />
            <span className="absolute inset-x-1.5 top-2.5 h-px bg-current opacity-30" />
            <span
              className={`mt-2 min-h-0 flex-1 overflow-hidden font-display font-semibold text-ellipsis whitespace-nowrap [writing-mode:vertical-rl] rotate-180 ${
                genre.length > 14 ? 'text-xs' : 'text-sm'
              }`}
            >
              {genre}
            </span>
            <span className="mt-1 font-mono text-[0.65rem] opacity-80">{n}</span>
          </div>
        ))}
      </div>
      <div className="h-2 rounded-sm bg-stone-300 shadow-[0_2px_0_var(--color-stone-400)]" />
    </div>
  )
}

function WhatYouRead({ books }) {
  const read = books.filter((b) => b.status !== 'dnf')
  const all = tagCounts(read, 'moods')
  const moods = all.filter(([m]) => !isPace(m)).slice(0, 5)
  const pace = all.find(([m]) => isPace(m))?.[0]
  const genres = tagCounts(read, 'genres').slice(0, 5)
  if (!moods.length && !genres.length) return null
  return (
    <section>
      <div className="mt-10 flex items-baseline justify-between gap-3">
        <h2 className="font-display text-xl font-semibold text-stone-900">What you read</h2>
        <ViaHardcover inline />
      </div>
      <div className="md:grid md:grid-cols-2 md:gap-4">
        {moods.length > 0 && (
          <Card className="mt-4 p-4">
            <h3 className="font-display text-lg font-semibold text-stone-900">Your moods</h3>
            <MoodStickers rows={moods} />
            {pace && (
              <p className="mt-3 text-xs text-stone-500">
                Mostly {pace.toLowerCase()} {moodEmoji(pace)}
              </p>
            )}
          </Card>
        )}
        {genres.length > 0 && (
          <Card className="mt-4 p-4">
            <h3 className="mb-3 font-display text-lg font-semibold text-stone-900">Your genres</h3>
            <GenreShelf rows={genres} />
          </Card>
        )}
      </div>
    </section>
  )
}

function Tiles({ tiles }) {
  // Four columns keep eight tiles from leaving an empty cell.
  const cols = tiles.length % 4 === 0 ? 'md:grid-cols-4' : 'md:grid-cols-3'
  return (
    <Card className={`mt-4 grid grid-cols-2 gap-px overflow-hidden bg-stone-100 ${cols}`}>
      {tiles.map(([l, v]) => (
        <div key={l} className="bg-surface px-4 py-3">
          <p className="text-xs text-stone-500">{l}</p>
          <p className="mt-0.5 font-display text-xl font-semibold text-stone-900 md:text-2xl">{v}</p>
        </div>
      ))}
    </Card>
  )
}

const DAY_MS = 86400000

// Once daily history exists, days without reading count as zero in the 7-day average.
function dailyReading(daily) {
  const byDay = new Map(daily.map((d) => [d.date, d.seconds]))
  const now = new Date()
  now.setHours(12, 0, 0, 0)
  let total = 0
  for (let i = 0; i < 7; i++) total += byDay.get(localDay(new Date(now.getTime() - i * DAY_MS))) ?? 0
  return { today: byDay.get(localDay(now)) ?? 0, average: total / 7 }
}

// Print pages per week (Monday start), newest week last.
function weeklyPages(days, weeks = 12) {
  const byDay = new Map(days.map((d) => [d.day, d.pages]))
  const monday = new Date()
  monday.setHours(12, 0, 0, 0)
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7))
  return Array.from({ length: weeks }, (_, i) => {
    const start = new Date(monday.getTime() - (weeks - 1 - i) * 7 * DAY_MS)
    let pages = 0
    for (let d = 0; d < 7; d++) pages += byDay.get(localDay(new Date(start.getTime() + d * DAY_MS))) ?? 0
    return { start, pages }
  })
}

function WeeklyPages({ days, weeks = 12 }) {
  const cols = weeklyPages(days, weeks)
  const max = Math.max(...cols.map((c) => c.pages), 1)
  return (
    <Card className="mt-4 p-4">
      <div className="flex items-baseline justify-between">
        <h2 className="font-display text-lg font-semibold text-stone-900">Pages per week</h2>
        <p className="font-mono text-xs text-stone-500">print pages</p>
      </div>
      <div className="mt-4 flex h-32 items-end gap-1.5">
        {cols.map((c) => (
          <div key={c.start.getTime()} className="flex h-full flex-1 flex-col justify-end" title={`${c.pages} pages`}>
            <p className="mb-1 text-center font-mono text-[0.6rem] text-stone-500">{c.pages || ''}</p>
            <div className="rounded-t-[3px] bg-brand-500" style={{ height: `${(c.pages / max) * 100}%`, minHeight: c.pages ? 2 : 0 }} />
            <div className="h-px bg-stone-200" />
          </div>
        ))}
      </div>
      <div className="mt-1.5 flex gap-1.5">
        {cols.map((c, i) => (
          <p key={i} className="flex-1 text-center font-mono text-[0.6rem] text-stone-400">
            {c.start.getDate() <= 7 || i === 0 ? c.start.toLocaleDateString(undefined, { month: 'short' }) : ''}
          </p>
        ))}
      </div>
    </Card>
  )
}

// Calendar of reading days: one square per day, shaded by pages or reading time
// against your median day. Weekday rows (Monday first), weeks run left to right.
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const SCALES = [
  ['month', 'Month'],
  ['quarter', '3 months'],
  ['year', 'Year'],
]
const mondayOf = (d) => new Date(d.getTime() - ((d.getDay() + 6) % 7) * DAY_MS)
const fmt = (d, o) => d.toLocaleDateString(undefined, o)
// Earlier / later arrows for the timeline and the share sheet's period.
const arrow = 'grid size-9 place-items-center rounded-full text-stone-600 active:bg-stone-100 md:hover:bg-stone-100 disabled:opacity-30'

// Weeks (Monday dates) shown for a scale, `back` periods before now, plus the visible day range.
function calendarRange(scale, back, today) {
  if (scale === 'month') {
    const first = new Date(today.getFullYear(), today.getMonth() - back, 1, 12)
    const last = new Date(first.getFullYear(), first.getMonth() + 1, 0, 12)
    const weeks = []
    for (let m = mondayOf(first); m <= last; m = new Date(m.getTime() + 7 * DAY_MS)) weeks.push(m)
    return { weeks, first, last, label: fmt(first, { month: 'long', year: 'numeric' }) }
  }
  const count = scale === 'quarter' ? 13 : 52
  const end = new Date(mondayOf(today).getTime() - back * count * 7 * DAY_MS)
  const weeks = Array.from({ length: count }, (_, i) => new Date(end.getTime() - (count - 1 - i) * 7 * DAY_MS))
  const first = weeks[0]
  const last = new Date(end.getTime() + 6 * DAY_MS)
  const opts = { month: 'short', year: first.getFullYear() === last.getFullYear() ? undefined : 'numeric' }
  return { weeks, first, last, label: `${fmt(first, opts)} to ${fmt(last > today ? today : last, { month: 'short', year: 'numeric' })}` }
}

const HISTORY_DAYS = 730

// Read days from sync history: any sync marks a day, mapped to pages read (chosen dates count as 0).
function pagesByDay(days, readingDays = []) {
  const byDay = new Map(days.filter((d) => d.syncs > 0 || d.pages > 0).map((d) => [d.day, d.pages]))
  for (const day of readingDays) if (!byDay.has(day)) byDay.set(day, 0)
  return byDay
}

// Read days from device history and chosen dates, mapped to recorded seconds (undefined when unknown).
function timeByDay(summary, activity) {
  const { read, anchor } = decodeHistory(summary.history_b64, summary.anchor_day, activity?.reading_days)
  const seconds = new Map((summary.daily ?? []).map((d) => [d.date, d.seconds]))
  const byDay = new Map()
  for (let n = 0; n < HISTORY_DAYS; n++) {
    if (!read(n)) continue
    const key = new Date(anchor.getTime() - n * DAY_MS).toISOString().slice(0, 10)
    byDay.set(key, seconds.get(key))
  }
  for (const [key, s] of seconds) if (s > 0 && !byDay.has(key)) byDay.set(key, s)
  return byDay
}

const PAGES_VIEW = {
  source: 'Print pages estimated from synced progress',
  tip: (pages) => (pages ? `${Math.round(pages)} pages` : 'read'),
}
const TIME_VIEW = {
  source: 'Reading time recorded by your reader',
  tip: (seconds) => (seconds === undefined ? 'read' : `${duration(seconds)} reading time`),
}
// Keep each measure separate: page estimates and measured seconds cannot be added together.
function ReadingCalendar({ summary, activity, books = [] }) {
  const [scale, setScale] = useState('year')
  const [back, setBack] = useState(0)
  const [sharing, setSharing] = useState(false)
  const scroller = useRef(null)
  const pages = pagesByDay(activity?.days ?? [], activity?.reading_days)
  const time = timeByDay(summary ?? {}, activity)
  const byDay = new Set([...pages.keys(), ...time.keys()])
  const hasPages = [...pages.values()].some((n) => n > 0)
  const hasDaily = !!summary?.daily?.length
  const pageLevel = shadeLevels(pages, { fallback: FALLBACK_PAGES }).level
  const timeLevel = shadeLevels(time, { fallback: FALLBACK_SECONDS }).level
  const level = (day) => {
    if (!byDay.has(day)) return 0
    if (pages.get(day) > 0) return pageLevel(pages.get(day))
    if (time.get(day) !== undefined) return timeLevel(time.get(day))
    return 2
  }
  // Read, but with neither recorded time nor synced pages: nothing to measure it by (#63).
  const unmeasured = (day) => hasDaily && byDay.has(day) && !(pages.get(day) > 0) && time.get(day) === undefined
  const tipFor = (day) => {
    if (unmeasured(day)) return UNMEASURED
    const labels = [
      pages.get(day) > 0 ? PAGES_VIEW.tip(pages.get(day)) : null,
      time.get(day) !== undefined ? TIME_VIEW.tip(time.get(day)) : null,
    ]
    return labels.filter(Boolean).join(' · ') || 'read'
  }
  const today = new Date()
  today.setHours(12, 0, 0, 0)
  const { weeks, first, last, label } = calendarRange(scale, back, today)
  const shown = (d) => d >= first && d <= last && d <= today
  let count = 0
  let anyUnmeasured = false
  for (let d = first; d <= last && d <= today; d = new Date(d.getTime() + DAY_MS)) {
    if (byDay.has(localDay(d))) count++
    if (unmeasured(localDay(d))) anyUnmeasured = true
  }
  const month = scale === 'month'
  const year = scale === 'year'
  // The newest weeks sit on the right; start the (phone-scrollable) year there.
  useEffect(() => {
    if (scroller.current) scroller.current.scrollLeft = scroller.current.scrollWidth
  }, [scale, back])
  const pick = (v) => {
    setScale(v)
    setBack(0)
  }
  const cell = (d, round, style) => {
    if (!shown(d)) return <div key={d.getTime()} className="aspect-square" style={style} />
    const key = localDay(d)
    const tip = `${fmt(d, { weekday: 'short', month: 'short', day: 'numeric' })}: ${byDay.has(key) ? tipFor(key) : 'no reading'}`
    return <div key={d.getTime()} data-tip={tip} aria-label={tip} style={style} className={`aspect-square ${round} ${unmeasured(key) ? UNKNOWN_SHADE : SHADES[level(key)]}`} />
  }
  // Share the visible period, reading days, available page/time totals and longest streak.
  const share = () => {
    let pageTotal = 0, secondsTotal = 0, streak = 0, run = 0
    for (let d = first; d <= last && d <= today; d = new Date(d.getTime() + DAY_MS)) {
      const key = localDay(d)
      pageTotal += pages.get(key) ?? 0
      secondsTotal += time.get(key) ?? 0
      run = byDay.has(key) ? run + 1 : 0
      streak = Math.max(streak, run)
    }
    const lv = (d) => (!shown(d) ? null : unmeasured(localDay(d)) ? 'unknown' : level(localDay(d)))
    const day = (monday, r) => new Date(monday.getTime() + r * DAY_MS)
    const strip = (ws) => ({
      grid: WEEKDAYS.map((_, r) => ws.map((m) => lv(day(m, r)))),
      left: WEEKDAYS.map((w, r) => (r % 2 === 0 ? w : '')),
      bottom: ws.map((m, i) => (m.getDate() <= 7 || i === 0 ? fmt(m, { month: 'short' }) : '')),
    })
    // A year is two stacked half-year strips so the squares stay a readable size.
    const blocks = month
      ? [{ grid: weeks.map((m) => WEEKDAYS.map((_, r) => lv(day(m, r)))), top: WEEKDAYS }]
      : year
        ? [strip(weeks.slice(0, 26)), strip(weeks.slice(26))]
        : [strip(weeks)]
    const eyebrow = {
      month: back ? `My ${fmt(first, { month: 'long' })}` : 'My month',
      quarter: back ? 'My 3 months' : 'My last 3 months',
      year: back ? 'My year' : 'My past year',
    }[scale]
    // Moods of the books read in this period.
    const inPeriod = (activity?.days ?? []).filter((d) => {
      const at = dayDate(d.day)
      return at >= first && at <= last
    })
    const moods = topMoods(books, inPeriod.flatMap((d) => (d.books ?? []).map((b) => b.document)))
    return renderCalendarCard({
      eyebrow,
      moods,
      heading: 'Reading days',
      subtitle: label,
      tiles: [
        ['reading days', count],
        ...(hasPages ? [['pages read', Math.round(pageTotal).toLocaleString()]] : []),
        ...(hasDaily ? [['time read', duration(secondsTotal)]] : []),
        ['day streak', streak],
      ],
      blocks,
    })
  }
  const { box, handlers, bubble } = useCellTip()
  return (
    <Card className="mt-4 p-4">
      {sharing && (
        <ShareSheet
          heading="Share your reading days"
          meta={{
            title: `Reading days: ${label}`,
            postTitle: `My reading days, ${label}`,
            fileName: `Reading days ${label}.png`,
            text: `${count} reading ${count === 1 ? 'day' : 'days'}, ${label}. Tracked with CrossPoint Sync.`,
          }}
          renderKey={`${scale}-${back}-${count}-${JSON.stringify([...pages])}-${JSON.stringify([...time])}`}
          onClose={() => setSharing(false)}
          render={share}
        />
      )}
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="mr-auto font-display text-lg font-semibold text-stone-900">Reading days</h2>
        <button
          type="button"
          onClick={() => setSharing(true)}
          aria-label="Share your reading days"
          className="-my-2 -mr-2 grid size-10 place-items-center rounded-full text-brand-600 active:bg-stone-100 sm:order-last md:hover:bg-stone-100"
        >
          <ShareIcon className="size-5" strokeWidth={1.75} />
        </button>
        <div className="grid w-full grid-cols-3 gap-1 rounded-xl bg-stone-200/60 p-1 sm:w-auto">
          {SCALES.map(([v, l]) => (
            <button
              key={v}
              type="button"
              onClick={() => pick(v)}
              className={`h-8 rounded-lg px-3 text-xs font-semibold whitespace-nowrap transition ${
                scale === v ? 'bg-raised text-stone-900 shadow-sm' : 'text-stone-500 active:bg-stone-200'
              }`}
            >
              {l}
            </button>
          ))}
        </div>
      </div>
      {(hasPages || hasDaily) && <p className="mt-3 text-xs text-stone-500">
        {[hasPages && PAGES_VIEW.source, hasDaily && TIME_VIEW.source].filter(Boolean).join(' · ')}
      </p>}
      <div className="mt-3 flex items-center justify-between">
        <button type="button" className={arrow} onClick={() => setBack(back + 1)} aria-label="Earlier">
          <ChevronLeft className="size-5" strokeWidth={1.75} />
        </button>
        <div className="text-center">
          <p className="text-sm font-semibold text-stone-800">{label}</p>
          <p className="font-mono text-xs text-stone-500">
            {count} reading {count === 1 ? 'day' : 'days'}
          </p>
        </div>
        <button type="button" className={arrow} onClick={() => setBack(back - 1)} disabled={back === 0} aria-label="Later">
          <ChevronRight className="size-5" strokeWidth={1.75} />
        </button>
      </div>
      <div ref={box} {...handlers} style={NO_CALLOUT} className="relative select-none">
        {bubble}
        {month ? (
          // Month: a regular calendar, weekdays across the top and one row per week.
          <div className="mx-auto mt-3 grid max-w-sm grid-cols-7 gap-1.5">
            {WEEKDAYS.map((w) => (
              <p key={w} className="text-center font-mono text-[0.6rem] text-stone-400">
                {w}
              </p>
            ))}
            {weeks.map((monday) => WEEKDAYS.map((w, r) => cell(new Date(monday.getTime() + r * DAY_MS), 'rounded-md')))}
          </div>
        ) : (
          <div ref={scroller} className="mt-3 overflow-x-auto">
            <div
              // Phones scroll a year at 11px squares; wider screens fit it to the card.
              className={`grid ${year ? 'w-max min-w-full [--cell-min:11px] md:w-full md:[--cell-min:0px]' : 'w-full'}`}
              style={{
                gridAutoFlow: 'column',
                gridTemplateRows: 'repeat(7, auto) auto',
                gridTemplateColumns: `auto repeat(${weeks.length}, minmax(${year ? 'var(--cell-min)' : '0'}, ${year ? '1fr' : '2.25rem'}))`,
                gap: 3,
                justifyContent: year ? undefined : 'center',
              }}
            >
              {WEEKDAYS.map((w, r) => (
                <p key={w} style={{ gridRow: r + 1, gridColumn: 1 }} className="sticky left-0 z-10 flex min-w-6 items-center self-stretch bg-surface pr-1.5 font-mono text-[0.6rem] leading-none text-stone-400 shadow-[4px_0_0_white]">
                  {!year || r % 2 === 0 ? w[0] : ''}
                </p>
              ))}
              {/* Explicit cells: month labels leave gaps in row 8 that auto-placement would fill with days. */}
              {weeks.map((monday, i) => (
                <Fragment key={monday.getTime()}>
                  {WEEKDAYS.map((w, r) => cell(new Date(monday.getTime() + r * DAY_MS), 'rounded-[2px]', { gridRow: r + 1, gridColumn: i + 2 }))}
                </Fragment>
              ))}
              {/* Labels span weeks so their text fits; keep the last month inside the grid. */}
              {weeks.map((monday, i) => (monday.getDate() <= 7 || i === 0) && (
                <p
                  key={monday.getTime()}
                  className="w-max pt-1 font-mono text-[0.6rem] whitespace-nowrap text-stone-400"
                  style={{
                    gridRow: 8,
                    gridColumn: `${i + 2} / span ${Math.min(4, weeks.length - i)}`,
                    justifySelf: i > weeks.length - 4 ? 'end' : 'start',
                  }}
                >
                  {fmt(monday, { month: 'short' })}
                </p>
              ))}
            </div>
          </div>
        )}
      </div>
      {(hasPages || hasDaily) && <div className="mt-3"><ShadeLegend unknown={anyUnmeasured ? UNMEASURED : null} /></div>}
    </Card>
  )
}

const FINISHED_PER_PAGE = 5

function Finished({ list, titles }) {
  const [shown, setShown] = useState(FINISHED_PER_PAGE)
  if (!list.length) return null
  return (
    <Card className="mt-4 divide-y divide-stone-100 px-4">
      <h2 className="py-3 font-display text-lg font-semibold text-stone-900">Finished</h2>
      {list.slice(0, shown).map((b) => (
        <a key={b.document} href={`#/book/${b.document}`} className="flex items-baseline justify-between gap-3 py-2.5">
          <span className="truncate text-sm font-medium text-stone-800">{titles.get(b.document) ?? b.document}</span>
          <span className="shrink-0 font-mono text-xs text-stone-500">
            {b.finished_at ? new Date(b.finished_at * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : 'Date unknown'}
          </span>
        </a>
      ))}
      {list.length > shown && (
        <button
          type="button"
          onClick={() => setShown(shown + FINISHED_PER_PAGE)}
          className="w-full py-3 text-sm font-semibold text-brand-600"
        >
          Show more ({list.length - shown})
        </button>
      )}
    </Card>
  )
}

function PagesAndBooks({ activity: all, books, includeCrossPaper }) {
  const titles = new Map(books.map((b) => [b.document, b.title || b.filename || 'Untitled book']))
  const counted = new Set(books.filter((b) => includeInFinishedBooks(b, includeCrossPaper)).map((b) => b.document))
  // Only books the library shows (metadata-less ones are hidden everywhere unless Settings shows them).
  const shown = all.books.filter((b) => titles.has(b.document))
  const activity = { ...all, books: shown, pages_total: shown.reduce((n, b) => n + (b.pages_read ?? 0), 0) }
  const finished = activity.books.filter((b) => counted.has(b.document) && (b.completed || b.finished_at)).sort((a, b) => (b.finished_at ?? 0) - (a.finished_at ?? 0))
  const spans = finished.map((b) => b.days_to_finish).filter(Boolean)
  const known = activity.books.filter((b) => b.page_count).length
  const tiles = [
    ['Pages read', activity.pages_total.toLocaleString()],
    ['Books finished', finished.length],
    ['Reading now', books.filter((b) => b.status === 'reading').length],
    ['Finished this year', finished.filter((b) => b.finished_at && new Date(b.finished_at * 1000).getFullYear() === new Date().getFullYear()).length],
    ['Pages per book', known ? Math.round(activity.books.reduce((n, b) => n + (b.page_count ?? 0), 0) / known) : '-'],
    ['Days per book', spans.length ? Math.round(spans.reduce((a, b) => a + b, 0) / spans.length) : '-'],
  ]
  return (
    <section>
      <Tiles tiles={tiles} />
      {all.page_counts_pending > 0 && (
        <p role="status" className="mt-2 text-xs/5 text-stone-500">
          Looking up page counts for {all.page_counts_pending} new {all.page_counts_pending === 1 ? 'book' : 'books'}. Pages read goes up as they are found.
        </p>
      )}
      <WeeklyPages days={activity.days} />
      <Finished list={finished} titles={titles} />
      <p className="mt-3 text-xs/5 text-stone-500">
        Pages are print-edition pages (your progress x the book&apos;s page count from Open Library), so they don&apos;t
        depend on font size.{' '}
        {known < activity.books.length && `${activity.books.length - known} book(s) have no known page count yet. `}
        Weekly pages start from the first sync after history began.
      </p>
    </section>
  )
}

// The stats share card for this week, month or year: headline numbers, covers, pages over time.
const PERIODS = [
  ['week', 'Week'],
  ['month', 'Month'],
  ['year', 'Year'],
]

// A period as local days, with chart bars: days for a week or month, months for a year.
// back = 0 is the period so far; back = 1 the whole previous one, and so on.
export function sharePeriod(period, now = new Date(), back = 0) {
  const today = new Date(now)
  today.setHours(12, 0, 0, 0)
  const start = new Date(today)
  if (period === 'week') start.setDate(start.getDate() - ((start.getDay() + 6) % 7) - 7 * back)
  else if (period === 'month') start.setMonth(start.getMonth() - back, 1)
  else start.setFullYear(start.getFullYear() - back, 0, 1)
  const end = new Date(start)
  if (period === 'week') end.setDate(end.getDate() + 6)
  else if (period === 'month') end.setMonth(end.getMonth() + 1, 0)
  else end.setMonth(11, 31)
  const to = back ? end : today
  const year = start.getFullYear()
  const name = {
    week: back === 0 ? 'This week' : back === 1 ? 'Last week' : `Week of ${fmt(start, { month: 'short', day: 'numeric', ...(year !== today.getFullYear() && { year: 'numeric' }) })}`,
    month: fmt(start, { month: 'long', ...(year !== today.getFullYear() && { year: 'numeric' }) }),
    year: String(year),
  }[period]
  const current = (key) => back === 0 && key === (period === 'year' ? localDay(today).slice(0, 7) : localDay(today))
  const slots =
    period === 'year'
      ? Array.from({ length: 12 }, (_, m) => {
          const key = `${year}-${String(m + 1).padStart(2, '0')}`
          return { key, current: current(key) }
        })
      : Array.from({ length: period === 'week' ? 7 : end.getDate() }, (_, i) => {
          const key = localDay(new Date(start.getTime() + i * DAY_MS))
          return { key, current: current(key) }
        })
  return {
    from: localDay(start),
    to: localDay(to),
    name,
    chartLabel: period === 'year' ? 'PAGES PER MONTH' : 'PAGES PER DAY',
    // A day key falls in a month slot by its YYYY-MM prefix.
    slotOf: (day) => (period === 'year' ? day.slice(0, 7) : day),
    slots,
  }
}

// Longest run of consecutive reading days among sorted YYYY-MM-DD days.
export function longestRun(days) {
  let longest = 0, run = 0, previous
  for (const day of days) {
    const time = Date.parse(`${day}T00:00:00Z`)
    run = time - previous === DAY_MS ? run + 1 : 1
    longest = Math.max(longest, run)
    previous = time
  }
  return longest
}

function StatsShare({ summary, activity, books, onClose, includeCrossPaper }) {
  const [period, setPeriod] = useState('year')
  const [back, setBack] = useState(0) // periods before the current one
  const p = sharePeriod(period, new Date(), back)
  // Stop paging back once a period ends before the first recorded reading.
  const first = activity.days.reduce((min, d) => (d.day < min ? d.day : min), localDay(new Date()))
  const earlier = sharePeriod(period, new Date(), back + 1)
  const inPeriod = (day) => day >= p.from && day <= p.to
  const shown = new Map(books.map((b) => [b.document, b]))
  const finished = activity.books
    .filter((b) => b.finished_at && shown.has(b.document) && includeInFinishedBooks(shown.get(b.document), includeCrossPaper) && inPeriod(localDay(new Date(b.finished_at * 1000))))
    .sort((a, b) => b.finished_at - a.finished_at)
  const days = activity.days.filter((d) => inPeriod(d.day))
  const pages = Math.round(days.reduce((n, d) => n + d.pages, 0))
  // Books read in the period, newest first, for covers and moods when nothing was finished.
  const read = [...new Set(days.slice().reverse().flatMap((d) => (d.books ?? []).map((b) => b.document)))].filter((d) => shown.has(d))
  const daily = summary?.daily ?? []
  const seconds = daily.filter((d) => inPeriod(d.date)).reduce((n, d) => n + d.seconds, 0)
  const tiles = [
    [period === 'week' ? `finished ${back ? (back === 1 ? 'last week' : 'that week') : 'this week'}` : `finished in ${p.name}`, finished.length],
    ['pages read', pages.toLocaleString()],
    ...(daily.length
      ? [
          ['hours read', Math.round(seconds / 3600).toLocaleString()],
          back ? ['longest streak', longestRun(days.filter((d) => d.pages > 0).map((d) => d.day).sort())] : ['day streak', readingStreak(summary, activity)],
        ]
      : [['days read', days.filter((d) => d.pages > 0).length]]),
  ]
  const coverDocs = [...new Set([...finished.map((b) => b.document), ...read])]
  const covers = coverDocs.map((d) => shown.get(d).cover_url).filter(Boolean)
  const moods = topMoods(books, finished.length ? finished.map((b) => b.document) : read)
  const totals = new Map()
  for (const d of days) totals.set(p.slotOf(d.day), (totals.get(p.slotOf(d.day)) ?? 0) + d.pages)
  const chart = { label: p.chartLabel, bars: p.slots.map((s) => ({ pages: totals.get(s.key) ?? 0, current: s.current })) }
  const heading = `${p.name} in books`
  const mine = period === 'week' ? (back ? `My ${p.name.toLowerCase()} in books` : 'My week in books') : `My ${p.name} in books`
  const meta = {
    title: heading,
    postTitle: mine,
    fileName: `${heading}.png`,
    text: `${mine}: ${finished.length} finished, ${pages.toLocaleString()} pages read. Tracked with CrossPoint Sync.`,
  }
  return (
    <ShareSheet
      heading="Share your stats"
      meta={meta}
      renderKey={`${period}-${back}-${p.to}-${pages}-${finished.length}-${seconds}-${readingStreak(summary, activity)}-${moods.join()}`}
      onClose={onClose}
      render={() => renderStatsCard({ heading, tiles, covers, chart, moods })}
    >
      <div className="mt-4 grid grid-cols-3 gap-1 rounded-xl bg-stone-200/60 p-1" role="radiogroup" aria-label="Period">
        {PERIODS.map(([v, label]) => (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={period === v}
            onClick={() => {
              setPeriod(v)
              setBack(0)
            }}
            className={`h-9 rounded-lg text-sm font-semibold transition ${period === v ? 'bg-raised text-stone-900 shadow-sm' : 'text-stone-500 active:bg-stone-200'}`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="mt-2 flex items-center justify-between">
        <button type="button" className={arrow} onClick={() => setBack(back + 1)} disabled={earlier.to < first} aria-label="Earlier">
          <ChevronLeft className="size-5" strokeWidth={1.75} />
        </button>
        <p className="text-sm font-semibold text-stone-800" aria-live="polite">{p.name}</p>
        <button type="button" className={arrow} onClick={() => setBack(back - 1)} disabled={back === 0} aria-label="Later">
          <ChevronRight className="size-5" strokeWidth={1.75} />
        </button>
      </div>
    </ShareSheet>
  )
}

const TABS = [
  ['', 'Overview'],
  ['timeline', 'Timeline'],
]

const dayDate = (day) => new Date(`${day}T12:00`)
const shortDate = (d) =>
  d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) })

// What happened to one book on one day, in words.
function dayEvent(entry, act, day) {
  const on = (unix) => unix && localDay(new Date(unix * 1000)) === day
  const finished = on(act?.finished_at)
  const started = entry.started || (on(act?.started_at) && entry.from <= 0.02)
  const span = entry.to > entry.from ? `${pct(entry.from)} to ${pct(entry.to)}` : `at ${pct(entry.to)}`
  const progress = entry.pages > 0
    ? `Read ${entry.pages} page${entry.pages === 1 ? '' : 's'} · ${span}`
    : entry.to > entry.from ? `Read ${span}` : `Opened ${span}`
  // Milestones and measured movement can share a day. The first uploaded
  // position remains the baseline, even when a chosen start date is earlier.
  if (started || finished) return {
    icon: finished ? CircleCheck : BookOpen,
    text: [started && 'Started reading', finished && 'Finished'].filter(Boolean).join(' · '),
    detail: entry.pages > 0 || entry.to > entry.from ? progress : null,
    finished,
  }
  return { icon: BookOpen, text: progress }
}

// A finished book that only got opened again (no pages, no movement): a reader
// re-syncing its last position, not reading. Leave it off the timeline.
const idleAfterFinish = (entry, act, day) =>
  entry.pages <= 0 && entry.to <= entry.from && act?.finished_at && localDay(new Date(act.finished_at * 1000)) < day

const DAYS_PER_PAGE = 21

function Timeline({ session, activity, books }) {
  const [shown, setShown] = useState(DAYS_PER_PAGE)
  const byDoc = new Map(books.map((b) => [b.document, b]))
  const acts = new Map(activity.books.map((b) => [b.document, b]))
  const reading = books.filter((b) => b.status === 'reading').sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))
  // The first uploaded position is only a baseline. A chosen start date supplies
  // its timeline event; keep later opens and any actual movement on their days.
  const firstSyncDays = new Map()
  for (const d of activity.days) {
    for (const b of d.books ?? []) {
      if (b.syncs > 0 && (!firstSyncDays.has(b.document) || d.day < firstSyncDays.get(b.document))) {
        firstSyncDays.set(b.document, d.day)
      }
    }
  }
  const startDays = new Map(activity.days.flatMap((d) => (d.books ?? []).filter((b) => b.started).map((b) => [b.document, d.day])))
  const days = activity.days
    .map((d) => ({ ...d, books: (d.books ?? []).filter((b) => {
      const act = acts.get(b.document)
      const initialUpload = startDays.has(b.document) && firstSyncDays.get(b.document) === d.day &&
        startDays.get(b.document) !== d.day && b.pages <= 0 && b.to <= b.from &&
        localDay(new Date((act?.finished_at ?? 0) * 1000)) !== d.day
      return byDoc.has(b.document) && !initialUpload && !idleAfterFinish(b, act, d.day)
    }) }))
    .filter((d) => d.books.length)
    .reverse()

  return (
    <div className="max-w-2xl md:mx-auto">
      {reading.length > 0 && (
        <Card className="mt-6 divide-y divide-stone-100 px-4">
          <h2 className="flex items-center gap-2 py-3 font-display text-lg font-semibold text-stone-900">
            <BookOpen className="size-5 text-brand-600" strokeWidth={1.75} />
            {reading.length} reading
          </h2>
          {reading.map((b) => (
            <a key={b.document} href={`#/book/${b.document}`} className="flex items-center gap-4 py-3">
              <Cover session={session} book={b} tiny className="w-14" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-display text-base font-semibold text-stone-900">{b.title || b.filename || 'Untitled book'}</p>
                {b.timestamp && <p className="mt-0.5 text-xs text-stone-500">Last read {shortDate(new Date(b.timestamp * 1000))}</p>}
                <div className="mt-2 flex items-center gap-3">
                  <ProgressBar value={b.percentage} className="flex-1" />
                  <span className="w-9 text-right font-mono text-xs text-brand-600">{pct(b.percentage)}</span>
                </div>
              </div>
              <ChevronRight className="size-5 shrink-0 text-stone-400" />
            </a>
          ))}
        </Card>
      )}

      {!days.length ? (
        <div className="mt-6">
          <EmptyState icon={CalendarDays} note="Every day counts" title="Your timeline starts soon">
            Each day you read shows up here, book by book, as your reader syncs.
          </EmptyState>
        </div>
      ) : (
        <ol className="mt-8">
          {days.slice(0, shown).map((d) => {
            const date = dayDate(d.day)
            return (
              <li key={d.day} className="relative pb-6 pl-7">
                {/* Dot and connecting line */}
                <span className="absolute top-1.5 left-0 size-3 rounded-full bg-brand-500 ring-4 ring-stone-50" />
                <span className="absolute top-6 bottom-0 left-[5px] border-l-2 border-dashed border-stone-200" />
                <p className="flex items-baseline gap-2">
                  <span className="font-display text-base font-semibold text-stone-900">
                    {date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}
                  </span>
                  {date.getFullYear() !== new Date().getFullYear() && <span className="font-mono text-xs text-stone-500">{date.getFullYear()}</span>}
                </p>
                <div className="mt-3 space-y-2">
                  {d.books.map((entry) => {
                    const b = byDoc.get(entry.document)
                    const ev = dayEvent(entry, acts.get(entry.document), d.day)
                    return (
                      <a key={entry.document} href={`#/book/${entry.document}`} className="flex items-center gap-3 rounded-xl bg-surface p-3 ring-1 ring-stone-950/5 transition active:scale-[0.99] md:hover:bg-stone-50">
                        <Cover session={session} book={b} tiny className="w-11" />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-semibold text-stone-900">{b.title || b.filename || 'Untitled book'}</p>
                          <p className={`mt-1 flex items-center gap-1.5 text-xs ${ev.finished ? 'font-medium text-brand-600' : 'text-stone-500'}`}>
                            <ev.icon className="size-3.5 shrink-0" strokeWidth={2} />
                            <span>{ev.text}</span>
                          </p>
                          {ev.detail && <p className="mt-1 text-xs text-stone-500">{ev.detail}</p>}
                        </div>
                        <ChevronRight className="size-4 shrink-0 text-stone-400" />
                      </a>
                    )
                  })}
                </div>
              </li>
            )
          })}
        </ol>
      )}
      {days.length > shown && (
        <button
          type="button"
          onClick={() => setShown(shown + DAYS_PER_PAGE)}
          className="mx-auto mb-4 flex h-11 w-full max-w-xs items-center justify-center rounded-xl bg-surface px-6 text-sm font-semibold text-stone-800 ring-1 ring-stone-950/10 active:bg-stone-50 md:hover:bg-stone-50"
        >
          Show earlier days
        </button>
      )}
    </div>
  )
}

export default function Stats({ session, tab = '', summary, activity, books, goals, activityError, activityLoading, activityUpdatedAt, onRetryActivity }) {
  const includeCrossPaper = useIncludeCrossPaperInFinishedBooks(session)
  const hasTime = hasReadingTime(summary)
  // Reveal daily tiles and calendar time labels together after any history, even a zero counter.
  const daily = summary?.daily?.length ? dailyReading(summary.daily) : null
  const [sharing, setSharing] = useState(false)
  const header = (
    <>
      <h1 className="mt-1 font-display text-3xl font-semibold tracking-tight text-stone-900 md:mt-0 md:flex md:h-11 md:items-center md:text-4xl">How you read</h1>
      <Tabs route="stats" tabs={TABS} tab={tab} />
      {activityError && (
        <div role={activity ? 'status' : 'alert'} className="mt-4 flex items-center gap-3 rounded-lg bg-surface px-3 py-1 text-xs text-stone-500 ring-1 ring-stone-950/10">
          <p className="min-w-0 flex-1">{activity
            ? activityUpdatedAt
              ? <>Showing data from <time dateTime={new Date(activityUpdatedAt).toISOString()}>{new Date(activityUpdatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>.</>
              : 'Showing saved activity.'
            : 'Reading activity is unavailable.'}</p>
          <button type="button" onClick={onRetryActivity} disabled={activityLoading}
            className="min-h-11 shrink-0 rounded-md px-2 font-semibold text-brand-600 disabled:opacity-50">
            {activityLoading ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      )}
    </>
  )
  if (tab === 'timeline') {
    return (
      <div className="px-4 pt-6 pb-4 md:px-8 md:pt-6 lg:px-12">
        {header}
        {activity ? <Timeline session={session} activity={activity} books={books} /> : !activityError && <p className="py-6 text-sm text-stone-500">Loading…</p>}
      </div>
    )
  }
  return (
    <div className="px-4 pt-6 pb-4 md:px-8 md:pt-6 lg:px-12">
      {header}
      {sharing && <StatsShare summary={summary} activity={activity} books={books} includeCrossPaper={includeCrossPaper} onClose={() => setSharing(false)} />}
      <ReadingGoalCard goals={goals} />

      {/* Share sits right of the title, as on Reading days. */}
      <div className="mt-8 flex items-center">
        <h2 className="mr-auto font-display text-xl font-semibold text-stone-900">Pages &amp; books</h2>
        {activity && (
          <button
            type="button"
            onClick={() => setSharing(true)}
            aria-label="Share your stats"
            className="-my-2 -mr-2 grid size-10 place-items-center rounded-full text-brand-600 active:bg-stone-100 md:hover:bg-stone-100"
          >
            <ShareIcon className="size-5" strokeWidth={1.75} />
          </button>
        )}
      </div>
      {activity ? <PagesAndBooks activity={activity} books={books} includeCrossPaper={includeCrossPaper} /> : !activityError && <p className="py-6 text-sm text-stone-500">Loading…</p>}
      <WhatYouRead books={books} />

      {summary?.bookorbit?.excluded_sessions > 0 && (
        <p className="mt-4 text-sm text-stone-500">
          Duplicate BookOrbit session records are counted once. Reading from your other devices is included.
        </p>
      )}
      {hasTime ? (
        <>
          <h2 className="mt-10 font-display text-xl font-semibold text-stone-900">Reading time</h2>
          <Tiles
            tiles={[
              ['Current streak', `${readingStreak(summary, activity)} days`],
              ['Longest streak', `${longestReadingStreak(summary, activity)} days`],
              ...(daily
                ? [
                    ['Today', duration(daily.today)],
                    ['7-day average', duration(daily.average)],
                  ]
                : []),
              ['Time read', duration(summary.seconds)],
              ...(summary.pages ? [['Pages turned', summary.pages.toLocaleString()]] : []),
              ['Sessions', summary.sessions.toLocaleString()],
              ['Books finished', countFinishedBooks(books, includeCrossPaper)],
            ]}
          />
        </>
      ) : null}
      {(summary || activity) && <ReadingCalendar summary={summary} activity={activity} books={books} />}
      {hasTime && (
        <>
          <div className="md:grid md:grid-cols-2 md:gap-4">
            <Bars title="Time of day" labels={['Morning', 'Afternoon', 'Evening', 'Night']} values={summary.tod} />
            <Bars title="Day of week" labels={['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']} values={summary.dow} />
          </div>
          <p className="mt-6 text-center font-mono text-[0.65rem] text-stone-400">
            Combined from {deviceList(summary.devices)}
          </p>
        </>
      )}
    </div>
  )
}
