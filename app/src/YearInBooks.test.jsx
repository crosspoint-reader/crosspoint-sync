// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { yearInBooks } from './YearInBooks.jsx'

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
  const y = yearInBooks({ year: 2026, books, activity, clippings, daily: [{ date: '2026-01-01', seconds: 7200 }, { date: '2025-01-01', seconds: 3600 }], includeCrossPaper: true })
  expect(y.finished.map((b) => b.document)).toEqual(['a', 'b'])
  expect([y.pages, y.seconds, y.readingDays.length, y.streak.length]).toEqual([50, 7200, 4, 3])
})

it('leaves out pages from books the library hides', () => {
  const days = [
    { day: '2026-01-05', pages: 70, books: [{ document: 'a', pages: 30 }, { document: 'hidden', pages: 40 }] },
    { day: '2026-01-06', pages: 40, books: [{ document: 'hidden', pages: 40 }] },
  ]
  const y = yearInBooks({ year: 2026, books, activity: { ...activity, days }, includeCrossPaper: true })
  expect(y.pages).toBe(30)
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
  expect(y.pages).toBe(1)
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
