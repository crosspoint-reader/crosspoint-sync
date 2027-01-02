import { Fragment, useEffect, useRef } from 'react'
import { language, locale as appLocale, t } from './i18n.js'

const DAY_MS = 86400000
// Monday to Sunday: 1 January 2024 was a Monday.
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7].map((d) => new Date(Date.UTC(2024, 0, d)).toLocaleDateString(language, { weekday: 'short', timeZone: 'UTC' }))
// Hungarian needs three letters to distinguish Wednesday (Sze) and Saturday (Szo).
export const dayLabel = (weekday) => language === 'hu' ? weekday : weekday.slice(0, 2)
// Shades for the reading calendar, light to dark; levels 1-4 are relative to your median day.
export const SHADES = ['bg-stone-100', 'bg-brand-200', 'bg-brand-300', 'bg-brand-400', 'bg-brand-500']
export const FALLBACK_PAGES = 20 // median assumed until there is enough history
// A day the reader marked read but recorded no amount for: outlined, not shaded.
export const UNKNOWN_SHADE = 'bg-stone-100 ring-1 ring-inset ring-brand-400'

export function ShadeLegend({ unknown }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[0.65rem] text-stone-400">
      <div className="flex items-center gap-1">
        {t('week.less')}
        {SHADES.map((c) => (
          <span key={c} aria-hidden="true" className={`size-2.5 rounded-[2px] ${c}`} />
        ))}
        {t('week.more')}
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

// Weeks as columns, Monday on top. A year scrolls on phones at 11px squares and fits the
// card on wider screens, starting at the newest weeks on the right.
// weeks: Monday dates. cell(date, roundClass, style) draws one day.
// locale: for the month labels (the app's by default).
export default function WeekGrid({ weeks, cell, year = false, locale = appLocale }) {
  const scroller = useRef(null)
  const first = weeks[0]?.getTime()
  useEffect(() => {
    if (scroller.current) scroller.current.scrollLeft = scroller.current.scrollWidth
  }, [first, weeks.length])
  return (
    <div ref={scroller} className="mt-3 overflow-x-auto">
      <div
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
            {!year || r % 2 === 0 ? dayLabel(w) : ''}
          </p>
        ))}
        {/* Explicit cells: month labels leave gaps in row 8 that auto-placement would fill with days. */}
        {weeks.map((monday, i) => (
          <Fragment key={monday.getTime()}>
            {WEEKDAYS.map((w, r) => cell(new Date(monday.getTime() + r * DAY_MS), 'rounded-[2px]', { gridRow: r + 1, gridColumn: i + 2 }))}
          </Fragment>
        ))}
        {/* Labels span weeks so their text fits; keep the last month inside the grid.
            The first week is labelled too, unless the next week already starts a month. */}
        {weeks.map((monday, i) => (monday.getDate() <= 7 || (i === 0 && !(weeks[1]?.getDate() <= 7))) && (
          <p
            key={monday.getTime()}
            className="w-max pt-1 font-mono text-[0.6rem] whitespace-nowrap text-stone-400"
            style={{
              gridRow: 8,
              gridColumn: `${i + 2} / span ${Math.min(4, weeks.length - i)}`,
              justifySelf: i > weeks.length - 4 ? 'end' : 'start',
            }}
          >
            {monday.toLocaleDateString(locale, { month: 'short' })}
          </p>
        ))}
      </div>
    </div>
  )
}
