// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'

const loads = vi.hoisted(() => ({ clippings: [] }))
vi.mock('./api.js', () => ({ isApp: false, api: { allClippings: vi.fn() }, cached: { clippings: () => [] } }))
vi.mock('./crossPaperCounts.js', () => ({ includeInFinishedBooks: (b) => !b.excluded, useIncludeCrossPaperInFinishedBooks: () => true }))
vi.mock('./ui.jsx', async (original) => ({
  ...(await original()),
  useLoad: () => [loads.clippings],
  Cover: ({ book }) => <span data-testid="cover">{book.title}</span>,
}))
const renderYearCard = vi.hoisted(() => vi.fn(() => new Promise(() => {})))
vi.mock('./shareCard.js', async (original) => ({ ...(await original()), renderYearCard }))
import YearInBooks from './YearInBooks.jsx'

afterEach(() => { cleanup(); vi.useRealTimers(); loads.clippings = [] })

// The screen opens on the current year and leaves out days to come, so every test runs at the end of one.
const Y = 2026
beforeEach(() => { vi.useFakeTimers({ now: new Date(Y, 11, 31, 12) }) })
const at = (md) => new Date(`${Y}-${md}T12:00`).getTime() / 1000
const book = (id, extra) => ({ document: id, title: `Book ${id}`, page_count: 200, ...extra })
const finished = (id, md, extra) => ({ document: id, finished_at: at(md), days_to_finish: 5, ...extra })
const show = ({ books = [], acts = [], days = [], reading = [] } = {}) =>
  render(<YearInBooks session={{}} books={books} activity={{ books: acts, days, reading_days: reading }} summary={{ daily: [] }} />)
const text = () => document.body.textContent

it('shows only the title and the closing line for an empty year', () => {
  show()
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(`${Y} Your year in books`)
  expect(text()).toContain('Nothing finished yet this year.')
  expect(text()).toContain(`On to ${Y + 1}.`)
  for (const absent of ['reading day', 'longest', 'You read on', 'underlined', 'kept you company']) expect(text()).not.toContain(absent)
})

it('does not call a single book the longest', () => {
  show({ books: [book('a')], acts: [finished('a', '03-01')] })
  expect(screen.getByRole('img', { name: '1 book and 200 pages.' })).toBeTruthy()
  expect(text()).not.toContain('longest')
})

it('shows longest and shortest with page counts, and skips books without one', () => {
  show({
    books: [book('a', { page_count: 900 }), book('b', { page_count: 90 }), book('c', { page_count: null })],
    acts: [finished('a', '03-01'), finished('b', '04-01'), finished('c', '05-01')],
  })
  expect(text()).toContain('The longest book you finished was Book a. The shortest was Book b.')
  expect(text()).toContain('900 pages')
  expect(text()).toContain('90 pages')
})

it('names the fastest book only when it beat the average', () => {
  const books = [book('a'), book('b')]
  show({ books, acts: [finished('a', '03-01', { days_to_finish: 20 }), finished('b', '04-01', { days_to_finish: 2 })], days: [{ day: `${Y}-03-02`, pages: 10 }] })
  expect(text()).toContain('A book usually took you about 11 days. Book b took just 2 days.')
  cleanup()
  show({ books, acts: [finished('a', '03-01', { days_to_finish: 4 }), finished('b', '04-01', { days_to_finish: 4 })], days: [{ day: `${Y}-03-02`, pages: 10 }] })
  expect(text()).toContain('A book usually took you about 4 days.')
  expect(text()).not.toContain('took just')
})

it('leaves out the streak for a single reading day', () => {
  show({ reading: [`${Y}-02-03`] })
  expect(text()).toContain('You read on 1 day.')
  expect(text()).not.toContain('in a row')
})

it('describes the longest run of consecutive days', () => {
  show({ reading: [`${Y}-02-03`, `${Y}-02-04`, `${Y}-02-05`, `${Y}-03-01`] })
  expect(text()).toContain('Once, you kept going for 3 days in a row.')
})

it('words a single highlight on its own', () => {
  loads.clippings = [{ document: 'a', text: 'A single line long enough to show on its own.', created_at: at('03-02') }]
  show({ books: [book('a')], acts: [finished('a', '03-01')] })
  expect(text()).toContain('From Book a, the one passage you underlined.')
  expect(screen.queryByRole('button', { name: 'Show another passage' })).toBeNull()
})

it('steps through other passages and wraps around', () => {
  loads.clippings = [
    { document: 'a', text: 'The first passage, long enough to show here.', created_at: at('03-02') },
    { document: 'a', text: 'The second passage, also long enough to show.', created_at: at('03-03') },
  ]
  show({ books: [book('a')], acts: [finished('a', '03-01')] })
  const another = screen.getByRole('button', { name: 'Show another passage' })
  expect(text()).toContain('The first passage')
  fireEvent.click(another)
  expect(text()).toContain('The second passage')
  fireEvent.click(another)
  expect(text()).toContain('The first passage')
})

it('has links only for the way back and the wall of covers', () => {
  show({ books: [book('a', { page_count: 900 }), book('b', { page_count: 90 })], acts: [finished('a', '03-01'), finished('b', '04-01')] })
  expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['#/stats', '#/book/a', '#/book/b'])
})

it('uses the file name for a book without a title, and lets long names wrap', () => {
  const name = 'Johann Wolfgang von Goethe und seine Freunde aus Weimar'
  show({
    books: [book('a', { title: '', filename: 'faust.epub', author: name, page_count: 500 }), book('b', { author: name, page_count: 100 })],
    acts: [finished('a', '03-01'), finished('b', '04-01')],
  })
  expect(text()).toContain('The longest book you finished was faust.epub.')
  expect(screen.getByText(name).className).not.toContain('whitespace-nowrap')
})

it('fans covers only when there are more than three with art', () => {
  const books = [1, 2, 3].map((i) => book(`b${i}`, { cover_url: `/${i}.jpg` }))
  const fan = () => within(document.querySelector('header')).queryAllByTestId('cover')
  show({ books, acts: books.map((b, i) => finished(b.document, `0${i + 1}-01`)) })
  expect(fan()).toHaveLength(0)
  cleanup()
  const more = [1, 2, 3, 4, 5, 6, 7].map((i) => book(`b${i}`, { cover_url: `/${i}.jpg` }))
  show({ books: more, acts: more.map((b, i) => finished(b.document, `0${i + 1}-01`)) })
  expect(fan()).toHaveLength(5)
})

it('uses the books’ lengths when nothing was synced, and never says 0 pages', () => {
  show({ books: [book('a'), book('b', { page_count: 150 })], acts: [finished('a', '03-01'), finished('b', '04-01')] })
  expect(screen.getByRole('img', { name: '2 books and 350 pages.' })).toBeTruthy()
  cleanup()
  // One length unknown: the total is only a part.
  show({ books: [book('a'), book('b', { page_count: null })], acts: [finished('a', '03-01'), finished('b', '04-01')] })
  expect(screen.getByRole('img', { name: '2 books and 200+ pages.' })).toBeTruthy()
  cleanup()
  show({ books: [book('c', { page_count: null })], acts: [finished('c', '03-01')] })
  expect(screen.getByRole('img', { name: '1 book.' })).toBeTruthy()
  expect(text()).not.toMatch(/\b0 pages/)
})

it('waits for activity instead of calling the year empty', () => {
  render(<YearInBooks session={{}} books={[book('a')]} activity={undefined} summary={{ daily: [] }} />)
  expect(text()).toContain('Loading…')
  expect(text()).not.toContain('Nothing finished')
  cleanup()
  render(<YearInBooks session={{}} books={[book('a')]} activity={undefined} summary={{ daily: [] }} notice={<p>Reading activity is unavailable.</p>} />)
  expect(text()).toContain('Reading activity is unavailable.')
  expect(text()).not.toContain('Loading…')
  expect(text()).not.toContain('Nothing finished')
})

it('keeps showing a passage when a refresh brings fewer of them', () => {
  const long = (n) => `Passage number ${n}, long enough to stand on its own as a line.`
  loads.clippings = [1, 2].map((n) => ({ document: 'a', text: long(n), created_at: at('03-0' + n) }))
  const props = { session: {}, books: [book('a')], activity: { books: [finished('a', '03-05')], days: [], reading_days: [] }, summary: { daily: [] } }
  const { rerender } = render(<YearInBooks {...props} />)
  fireEvent.click(screen.getByRole('button', { name: 'Show another passage' }))
  loads.clippings = [loads.clippings[0]]
  rerender(<YearInBooks {...props} books={[...props.books]} />)
  expect(text()).toContain(long(1))
})

it('offers only years with a finish that counts', () => {
  const then = { finished_at: at('03-01') - 366 * 86400 }
  const previous = () => screen.getByRole('button', { name: 'Previous year' }).disabled
  // One book the library hides, one left out of the finished count.
  show({ books: [book('paper', { excluded: true })], acts: [finished('hidden', '03-01', then), finished('paper', '03-01', then)] })
  expect(previous()).toBe(true)
  cleanup()
  show({ books: [book('a')], acts: [finished('a', '03-01', then)] })
  expect(previous()).toBe(false)
})

const shareButton = () => screen.queryByRole('button', { name: 'Share your year' })

it('shares the numbers the page shows', () => {
  show({
    books: [book('a', { author: 'Ann', cover_url: '/a.jpg' }), book('b', { author: 'Ann', page_count: null })],
    acts: [finished('a', '03-01'), finished('b', '04-01')],
    reading: [`${Y}-02-03`, `${Y}-02-04`, `${Y}-03-01`],
  })
  fireEvent.click(shareButton())
  expect(screen.getByRole('heading', { name: 'Share your year' })).toBeTruthy()
  // One book has no page count, so the total is a minimum.
  expect(renderYearCard).toHaveBeenLastCalledWith({
    year: Y,
    tiles: [['books', 2], ['pages', '200+'], ['reading days', 3]],
    books: [{ title: 'Book a', cover_url: '/a.jpg' }],
    author: 'Ann',
  })
})

it('shares title cards when no book has a cover, and leaves out numbers it does not have', () => {
  show({ books: [book('a', { page_count: null })], acts: [finished('a', '03-01')] })
  fireEvent.click(shareButton())
  expect(renderYearCard).toHaveBeenLastCalledWith({
    year: Y, tiles: [['book', 1]], books: [{ title: 'Book a', cover_url: undefined }], author: undefined,
  })
})

it('has nothing to share without a finished book', () => {
  show({ reading: [`${Y}-02-03`] })
  expect(shareButton()).toBeNull()
})

it('links every cover to its book, named for screen readers', () => {
  show({ books: [book('a', { author: 'Ann' }), book('b')], acts: [finished('a', '03-01'), finished('b', '04-01')] })
  const links = within(screen.getByRole('list')).getAllByRole('link')
  expect(links.map((a) => [a.getAttribute('aria-label'), a.getAttribute('href')])).toEqual([['Book a, Ann', '#/book/a'], ['Book b', '#/book/b']])
})

it('comes back from a book to the same year and place, once', () => {
  const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  const then = { finished_at: at('03-01') - 366 * 86400 }
  const data = { books: [book('a')], acts: [finished('a', '03-01', then)] }
  const shownYear = () => screen.getByRole('heading', { level: 1 }).textContent
  show(data)
  fireEvent.click(screen.getByRole('button', { name: 'Previous year' }))
  vi.stubGlobal('scrollY', 900)
  fireEvent.click(screen.getByRole('link', { name: 'Book a' }))
  cleanup()
  show(data)
  expect(shownYear()).toContain(String(Y - 1))
  expect(scroll).toHaveBeenLastCalledWith({ top: 900 })
  cleanup()
  show(data)
  expect(shownYear()).toContain(String(Y))
  expect(scroll).toHaveBeenLastCalledWith({ top: 0 })
  vi.unstubAllGlobals()
  scroll.mockRestore()
})

it('shuffles the next covers of the year into the fan, and shares the ones shown', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
  show({ books: ids.map((id) => book(id, { cover_url: `https://covers.test/${id}` })), acts: ids.map((id, i) => finished(id, `0${i + 1}-01`)) })
  const settle = () => { for (let i = 0; i < 4; i++) act(() => vi.advanceTimersByTime(400)) }
  const fan = () => screen.getByRole('img', { name: /^Covers of Book \w, / })
  const shared = () => {
    fireEvent.click(shareButton())
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    return renderYearCard.mock.lastCall[0].books.map((b) => b.title)
  }
  settle()
  expect(within(fan()).getAllByTestId('cover').map((c) => c.textContent)).toEqual(['Book a', 'Book c', 'Book d', 'Book f', 'Book g'])
  expect(shared()).toEqual(['Book a', 'Book c', 'Book d', 'Book f', 'Book g'])
  expect(screen.getByRole('status').textContent).toBe('')
  fireEvent.click(screen.getByRole('button', { name: 'Show other covers' }))
  // The old fan is still on screen while it closes.
  expect(shared()).toEqual(['Book a', 'Book c', 'Book d', 'Book f', 'Book g'])
  settle()
  expect(screen.getByRole('status').textContent).toBe('Covers of Book b, Book e, Book a, Book c, and Book d.')
  // The two that were not shown come first.
  expect(within(fan()).getAllByTestId('cover').map((c) => c.textContent)).toEqual(['Book b', 'Book e', 'Book a', 'Book c', 'Book d'])
  expect(shared()).toEqual(['Book b', 'Book e', 'Book a', 'Book c', 'Book d'])
  vi.unstubAllGlobals()
})
