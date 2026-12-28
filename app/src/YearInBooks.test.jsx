// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { coverWall, yearInBooks } from './YearInBooks.jsx'

const at = (day) => new Date(`${day}T12:00`).getTime() / 1000
const books = [
  { document: 'a', title: 'Middlemarch', page_count: 880, user_rating: 5, cover_url: '/a.jpg' },
  { document: 'b', title: 'Kindred', page_count: 260, user_rating: 4 },
  { document: 'c', title: 'Last year', page_count: 300 },
  { document: 'd', title: 'Reading', page_count: 400 },
]
const activity = {
  books: [
    { document: 'a', finished_at: at('2026-03-10'), days_to_finish: 30 },
    { document: 'b', finished_at: at('2026-07-02'), days_to_finish: 3 },
    { document: 'c', finished_at: at('2025-12-30'), days_to_finish: 2 },
    { document: 'd' },
  ],
  reading_days: ['2025-12-31', '2026-01-01', '2026-01-02', '2026-01-03', '2026-01-05'],
  days: [{ day: '2025-12-31', pages: 50 }, { day: '2026-01-01', pages: 20 }, { day: '2026-01-02', pages: 30 }],
}
const clippings = [
  { document: 'b', text: 'A line that is long enough to keep.', created_at: at('2026-07-01') },
  { document: 'a', text: 'The growing good of the world is partly dependent on unhistoric acts.', created_at: at('2026-03-01') },
  { document: 'a', text: 'Too short', created_at: at('2026-03-02') },
  { document: 'a', text: 'A line from the year before, long enough.', created_at: at('2025-03-02') },
]

it('counts only the chosen year', () => {
  const y = yearInBooks({ year: 2026, books, activity, clippings, summary: { daily: [{ date: '2026-01-01', seconds: 7200 }, { date: '2025-01-01', seconds: 3600 }] }, includeCrossPaper: true })
  expect(y.finished.map((b) => b.document)).toEqual(['a', 'b'])
  expect([y.pages, y.seconds, y.readingDays.length, y.streak.length]).toEqual([1140, 7200, 4, 3])
})

it('leaves out pages from books the library hides', () => {
  const days = [
    { day: '2026-01-05', pages: 70, books: [{ document: 'a', pages: 30 }, { document: 'hidden', pages: 40 }] },
    { day: '2026-01-06', pages: 40, books: [{ document: 'hidden', pages: 40 }] },
  ]
  const y = yearInBooks({ year: 2026, books, activity: { ...activity, days }, includeCrossPaper: true })
  expect(y.pages).toBe(1140) // the finished books only
  expect([...y.dayPages]).toEqual([['2026-01-05', 30]])
  expect(y.weekdays[0]).toBe(30) // Monday
  expect(y.weekdays[1]).toBe(0)
})

it('is not thrown off by rounding when a day has hidden books', () => {
  // Days as the server rounds them: two books of 0.4 pages, two of 0.6, and a day with nothing hidden.
  const days = [
    { day: '2026-01-05', pages: 1, books: [{ document: 'h1', pages: 0 }, { document: 'h2', pages: 0 }] },
    { day: '2026-01-06', pages: 1, books: [{ document: 'h1', pages: 1 }, { document: 'h2', pages: 1 }] },
    { day: '2026-01-07', pages: 1, books: [{ document: 'a', pages: 0 }, { document: 'b', pages: 0 }] },
  ]
  const y = yearInBooks({ year: 2026, books, activity: { ...activity, days }, includeCrossPaper: true })
  expect(y.weekdays.slice(0, 3)).toEqual([0, 0, 1])
})

it('counts each page once over the years', () => {
  const day = (day, document, pages) => ({ day, pages, books: [{ document, pages }] })
  const days = [
    day('2025-12-20', 'a', 100), // finished in 2026
    day('2026-01-05', 'a', 200),
    day('2026-01-06', 'c', 40), // finished in 2025, so its whole length counts there
    day('2026-01-07', 'd', 60), // not finished
  ]
  const pages = (year) => yearInBooks({ year, books, activity: { ...activity, days }, includeCrossPaper: true }).pages
  expect(pages(2025)).toBe(300 + 100)
  expect(pages(2026)).toBe(880 - 100 + 260 + 60)
  // Also when no book was finished in the earlier year: the Stats share card can show that year.
  const alone = { ...activity, books: activity.books.filter((b) => b.document !== 'c'), days: days.slice(0, 2) }
  expect([2025, 2026].map((year) => yearInBooks({ year, books, activity: alone, includeCrossPaper: true }).pages)).toEqual([100, 880 - 100 + 260])
})

it('counts the days the reader recorded itself, as Stats does', () => {
  // Bits 0 and 1 of the history: 10 and 9 January 2026.
  const summary = {
    history_b64: btoa(String.fromCharCode(3)), anchor_day: (Date.UTC(2026, 0, 10) - Date.UTC(2000, 0, 1)) / 86400000,
    daily: [{ date: '2026-01-02', seconds: 60 }, { date: '2026-01-12', seconds: 60 }, { date: '2026-01-13', seconds: 0 },
      { date: '2026-12-31', seconds: 60 }], // from a reader with a wrong clock
  }
  vi.useFakeTimers({ now: new Date('2026-06-01T12:00') })
  const y = yearInBooks({ year: 2026, books, activity, summary, includeCrossPaper: true })
  vi.useRealTimers()
  expect(y.readingDays).toEqual(['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-05', '2026-01-09', '2026-01-10', '2026-01-12'])
})

it('finds the records and a line to show', () => {
  const y = yearInBooks({ year: 2026, books, activity, clippings, includeCrossPaper: true })
  expect(y.records.longest.title).toBe('Middlemarch')
  expect(y.records.shortest.title).toBe('Kindred')
  expect(y.records.fastest.title).toBe('Kindred')
  // From the best-rated book, and not a highlight too short to stand alone.
  expect(y.lines[0].text).toMatch(/^The growing good/)
})

it('has nothing to show for an empty year', () => {
  const y = yearInBooks({ year: 2024, books, activity, includeCrossPaper: true })
  expect([y.finished.length, y.pages, y.lines.length, y.records.longest]).toEqual([0, 0, 0, undefined])
})

it('finds the favourite author, new authors, weekday and pace', () => {
  const withAuthors = [
    { document: 'a', title: 'Middlemarch', author: 'George Eliot', page_count: 880 },
    { document: 'b', title: 'Silas Marner', author: 'George Eliot', page_count: 200 },
    { document: 'c', title: 'Last year', author: 'Octavia Butler', page_count: 300 },
    { document: 'e', title: 'Kindred', author: 'Octavia Butler', page_count: 260 },
  ]
  const acts = {
    books: [
      { document: 'a', finished_at: at('2026-03-10'), days_to_finish: 30 },
      { document: 'b', finished_at: at('2026-04-10'), days_to_finish: 10 },
      { document: 'c', finished_at: at('2025-12-30'), days_to_finish: 2 },
      { document: 'e', finished_at: at('2026-05-01'), days_to_finish: 5 },
    ],
    reading_days: [],
    days: [{ day: '2026-01-04', pages: 90 }, { day: '2026-01-05', pages: 20 }], // a Sunday, then a Monday
  }
  const y = yearInBooks({ year: 2026, books: withAuthors, activity: acts, includeCrossPaper: true })
  expect(y.topAuthor).toEqual({ name: 'George Eliot', books: 2 })
  expect(y.newAuthors).toBe(1) // Octavia Butler was read in 2025
  expect(y.bestWeekday).toBe(6) // Sunday, counting from Monday
  expect(y.averageDays).toBe(15)
})

it('does not count an excluded edition as having read its author before', () => {
  const edition = { document: 'old', title: 'CrossPaper May 1 2025', author: 'New Voice', page_count: 10 }
  const now = { document: 'now', title: 'Novel', author: 'New Voice', page_count: 300 }
  const acts = { books: [{ document: 'old', finished_at: at('2025-05-01') }, { document: 'now', finished_at: at('2026-05-01') }] }
  expect(yearInBooks({ year: 2026, books: [edition, now], activity: acts, includeCrossPaper: false }).newAuthors).toBe(1)
  expect(yearInBooks({ year: 2026, books: [edition, now], activity: acts, includeCrossPaper: true }).newAuthors).toBe(0)
})

it('places every book on the wall of covers, in order, without overlaps', () => {
  const wide = { widths: [0.27, 0.23, 0.265, 0.235], gap: 0.02 }
  for (const layout of [undefined, wide]) {
    for (let n = 1; n <= 60; n++) {
      const books = Array.from({ length: n }, (_, i) => ({ document: `b${i}` }))
      const { items, height } = coverWall(books, layout)
      expect(items.map((i) => i.book)).toEqual(books)
      for (const a of items) {
        expect(a.x + a.w).toBeLessThan(1.0001)
        expect(a.y + a.w * 1.5).toBeLessThan(height + 0.0001)
        for (const b of items) {
          const apart = a === b || a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.w * 1.5 <= b.y || b.y + b.w * 1.5 <= a.y
          expect(apart).toBe(true)
        }
      }
    }
  }
})

it('ends the columns of the wall close together', () => {
  for (let n = 5; n <= 150; n++) {
    const { items, height } = coverWall(Array.from({ length: n }, (_, i) => ({ document: `b${i}` })))
    const end = (column) => Math.max(...items.filter((i) => (i.x < 0.5) === column).map((i) => i.y + i.w * 1.5))
    expect(height - Math.min(end(true), end(false)), `${n} books`).toBeLessThan(0.3)
  }
})

it('gives the best rated of five books the big cover, then the longest', () => {
  const books = [{ document: 'a', page_count: 100 }, { document: 'b', page_count: 900 }, { document: 'c', page_count: 200 }]
  const biggest = (list) => coverWall(list).items.reduce((a, b) => (b.w > a.w ? b : a)).book.document
  expect(biggest(books)).toBe('b')
  expect(biggest([books[0], books[1], { ...books[2], user_rating: 5 }])).toBe('c')
  // For any count, no small cover outranks every big one in its group.
  for (let n = 5; n <= 40; n++) {
    const rated = Array.from({ length: n }, (_, i) => ({ document: `b${i}`, user_rating: i % 5 }))
    const { items } = coverWall(rated)
    for (let i = 0; i < n; i += 5) {
      const group = items.slice(i, i + 5)
      const best = group.reduce((a, b) => (b.book.user_rating > a.book.user_rating ? b : a))
      if (group.some((g) => g.w > 0.4)) expect(best.w, `${n} books`).toBeGreaterThan(0.4)
    }
  }
})
