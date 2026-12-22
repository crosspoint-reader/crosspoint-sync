// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import Library from './Library.jsx'
import { setIncludeCrossPaperInFinishedBooks } from './crossPaperCounts.js'
import { localDay } from './readingHistory.js'

vi.mock('./api.js', () => ({ isApp: false, api: { cover: vi.fn(), setRating: vi.fn() } }))
import { api } from './api.js'
vi.hoisted(() => {
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})

const session = {}
const finished = { document: 'finished', title: 'Finished on CrossInk', status: 'finished', percentage: 0.6, cover_url: '/finished.jpg' }
const reading = { document: 'reading', title: 'Still reading', status: 'reading', percentage: 0.3, cover_url: '/reading.jpg' }

afterEach(() => { cleanup(); localStorage.clear() })

describe('Library completion updates', () => {
  it('excludes CrossPaper editions from the finished header while keeping them on the shelf', () => {
    const paper = { ...finished, document: 'paper', title: 'CrossPaper Nov 16 2026' }
    const { getByText, getByRole, rerender } = render(<Library session={session} books={[finished, paper]} activity={{ books: [] }} />)
    expect(getByText('finished').previousElementSibling.textContent).toBe('1')
    fireEvent.click(getByRole('button', { name: /Finished 2/ }))
    expect(getByText('CrossPaper Nov 16 2026')).toBeTruthy()
    act(() => setIncludeCrossPaperInFinishedBooks(true, session))
    rerender(<Library session={session} books={[finished, paper]} activity={{ books: [] }} />)
    expect(getByText('finished').previousElementSibling.textContent).toBe('2')
  })
  it('shows the grid-derived streak and uses the device total until dated history loads', () => {
    const summary = { devices: [{ device: 'CrossInk' }], current_streak: 8, seconds: 3600, completed: 0 }
    const { getByText, rerender } = render(<Library session={session} books={[]} summary={summary} />)
    expect(getByText('day streak').previousElementSibling.textContent).toBe('8')
    const activity = { books: [], reading_days: [localDay(new Date())] }
    rerender(<Library session={session} books={[]} summary={summary} activity={activity} />)
    expect(getByText('day streak').previousElementSibling.textContent).toBe('1')
  })

  it('a few seconds of device stats keep the pages and finished header, not "0m read"', () => {
    const summary = { devices: [{ device: 'KOReader' }], current_streak: 1, seconds: 7, completed: 0 }
    const activity = { books: [{ document: 'finished', pages_read: 120, finished_at: 1 }] }
    const { getByText, queryByText } = render(<Library session={session} books={[finished, reading]} summary={summary} activity={activity} />)
    expect(queryByText('read')).toBeNull()
    expect(getByText('pages read').previousElementSibling.textContent).toBe('120')
    expect(getByText('finished').previousElementSibling.textContent).toBe('1')
  })

  it('counts finished books from the library, not a device counter that missed them', () => {
    const summary = { devices: [{ device: 'CrossInk' }], current_streak: 0, seconds: 3600, completed: 0 }
    const { getByText } = render(<Library session={session} books={[finished, reading]} summary={summary} />)
    expect(getByText('finished').previousElementSibling.textContent).toBe('1')
  })

  it('shows every in-progress book as a reading card and removes completed books', () => {
    const { container, getByRole, getByText, getAllByText, rerender } = render(
      <Library session={session} books={[{ ...finished, status: 'reading' }, reading]} />,
    )
    expect(getAllByText('Continue reading')).toHaveLength(2)
    expect(getByRole('link', { name: 'Finished on CrossInk' }).getAttribute('href')).toBe('#/book/finished')
    expect(getByRole('link', { name: 'Still reading' }).getAttribute('href')).toBe('#/book/reading')

    rerender(<Library session={session} books={[finished, reading]} />)
    expect(getAllByText('Continue reading')).toHaveLength(1)
    expect(getByRole('link', { name: 'Still reading' }).getAttribute('href')).toBe('#/book/reading')
    expect(container.querySelector('a[href="#/book/finished"]')).toBeNull()

    fireEvent.click(getByRole('button', { name: /Finished 1/ }))
    expect(container.querySelector('a[href="#/book/finished"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Continue reading')
  })

  it('shows the empty Reading shelf when every book is finished', () => {
    const { getByText, queryByText } = render(<Library session={session} books={[finished]} />)
    expect(getByText('Nothing in progress')).toBeTruthy()
    expect(queryByText('Continue reading')).toBeNull()
  })
})

it('filters all library shelves by title or author as the search text changes', () => {
  const books = [
    { ...reading, title: 'Dune', author: 'Frank Herbert' },
    { ...finished, title: 'Between Starfalls', author: 'Mara Vale' },
  ]
  const { getByRole, getByText, queryByText } = render(<Library session={session} books={books} />)
  const search = getByRole('searchbox', { name: 'Search books' })
  fireEvent.change(search, { target: { value: 'star' } })
  expect(getByText('Between Starfalls')).toBeTruthy()
  expect(queryByText('Dune')).toBeNull()
  expect(getByRole('status').textContent).toBe('1 book found')
  fireEvent.change(search, { target: { value: 'MARA' } })
  expect(getByText('Between Starfalls')).toBeTruthy()
  fireEvent.change(search, { target: { value: 'missing' } })
  expect(getByText('No books match')).toBeTruthy()
  expect(getByRole('status').textContent).toBe('0 books found')
  fireEvent.change(search, { target: { value: '' } })
  expect(getByText('Dune')).toBeTruthy()
  expect(queryByText('Between Starfalls')).toBeNull()
})

it('keeps the selected shelf when a search result is swiped', () => {
  history.replaceState(null, '', '#/')
  const { getByRole, getByText } = render(<Library session={session} books={[reading, finished]} />)
  fireEvent.change(getByRole('searchbox', { name: 'Search books' }), { target: { value: 'Finished' } })
  const result = getByText('Finished on CrossInk')
  fireEvent.touchStart(result, { touches: [{ clientX: 300, clientY: 100 }] })
  fireEvent.touchEnd(result, { changedTouches: [{ clientX: 100, clientY: 100 }] })
  fireEvent.change(getByRole('searchbox', { name: 'Search books' }), { target: { value: '' } })
  expect(getByRole('button', { name: /Reading 1/ }).getAttribute('aria-pressed')).toBe('true')
  expect(location.hash).toBe('#/')
})

describe('duplicate notice', () => {
  const book = (document, title) => ({ document, title, author: 'Unknown Author', status: 'finished', percentage: 1 })

  it('tells different Japanese titles apart', () => {
    const books = [
      book('grammar', '小学1年生 言葉と文法にぐーんと強くなる (くもんの国語集中学習)'),
      book('kanji', '小学1年生 漢字にぐーんと強くなる (くもんの国語集中学習)'),
    ]
    const { container } = render(<Library session={session} books={books} />)
    expect(container.textContent).not.toContain('appears more than once')
  })

  it('tells Thai titles apart that differ only in a tone mark', () => {
    const books = [book('forest', 'ป่า'), book('aunt', 'ป้า')]
    const { container } = render(<Library session={session} books={books} />)
    expect(container.textContent).not.toContain('appears more than once')
  })

  it('finds one duplicate among thousands of books quickly', () => {
    const books = Array.from({ length: 5000 }, (_, i) => book(`d${i}`, `Some Book ${i}`))
    // Same title, other author: not a copy. The only real copy is the last book.
    books.push({ ...book('x', 'Some Book 4998'), author: 'Another Author' }, book('y', 'some book 4999'))
    const t = performance.now()
    const { container } = render(<Library session={session} books={books} />)
    expect(container.textContent).toContain('appears more than once')
    expect(performance.now() - t).toBeLessThan(3000)
  })

  it('still finds a Japanese title synced twice, full-width forms included', () => {
    const books = [book('a', '変な家２　～11の間取り図～'), book('b', '変な家2 ~11の間取り図~')]
    const { container } = render(<Library session={session} books={books} />)
    expect(container.textContent).toContain('appears more than once')
  })
})

describe('long lists', () => {
  // A stand-in IntersectionObserver the test can bring elements into view with.
  let observers = []
  beforeEach(() => {
    observers = []
    api.cover.mockReset()
    api.cover.mockResolvedValue({ url: null })
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb) { this.cb = cb; this.targets = []; observers.push(this) }
      observe(el) { this.targets.push(el) }
      disconnect() { this.targets = [] }
    })
  })
  afterEach(() => vi.unstubAllGlobals())
  const comeNear = (n) => act(() => observers.filter((o) => o.targets.length).slice(0, n).forEach((o) => o.cb([{ isIntersecting: true }])))

  const many = (n) => Array.from({ length: n }, (_, i) => ({ document: `d${i}`, title: `Book ${i}`, status: 'finished', percentage: 1, timestamp: n - i }))

  it('lists every book at once, so the scrollbar shows the whole tab', () => {
    const { container, getByRole } = render(<Library session={session} books={many(150)} />)
    fireEvent.click(getByRole('button', { name: /Finished 150/ }))
    expect(container.querySelectorAll('a[href^="#/book/"]')).toHaveLength(150)
  })

  it('looks up a missing cover only when it comes near the screen', () => {
    const { getByRole } = render(<Library session={session} books={many(150)} />)
    fireEvent.click(getByRole('button', { name: /Finished 150/ }))
    expect(api.cover).not.toHaveBeenCalled()
    comeNear(12)
    expect(api.cover).toHaveBeenCalledTimes(12)
  })
})

describe('Library tab in the URL', () => {
  it('keeps the tab in the URL so back from a book returns to it', () => {
    history.replaceState(null, '', '#/')
    const { getByRole, getByText } = render(<Library session={session} books={[finished, reading]} activity={{ books: [] }} />)
    fireEvent.click(getByRole('button', { name: /Finished 1/ }))
    expect(location.hash).toBe('#/library/finished')
    expect(getByText('Finished on CrossInk')).toBeTruthy()
    fireEvent.click(getByRole('button', { name: /Reading 1/ }))
    expect(location.hash).toBe('#/')
  })

  it('opens on the tab from the URL', () => {
    const { getByRole, getByText } = render(<Library session={session} books={[finished, reading]} activity={{ books: [] }} tab="finished" />)
    expect(getByRole('button', { name: /Finished 1/ }).getAttribute('aria-pressed')).toBe('true')
    expect(getByText('Finished on CrossInk')).toBeTruthy()
  })

  it('goes back to Reading when the Library link changes the URL to #/', () => {
    history.replaceState(null, '', '#/library/finished')
    const { getByRole } = render(<Library session={session} books={[finished, reading]} activity={{ books: [] }} tab="finished" />)
    act(() => { history.replaceState(null, '', '#/'); dispatchEvent(new HashChangeEvent('hashchange')) })
    expect(getByRole('button', { name: /Reading 1/ }).getAttribute('aria-pressed')).toBe('true')
  })

  it('falls back to Reading for an unknown tab', () => {
    const { getByRole } = render(<Library session={session} books={[finished, reading]} activity={{ books: [] }} tab="nope" />)
    expect(getByRole('button', { name: /Reading 1/ }).getAttribute('aria-pressed')).toBe('true')
  })
})

describe('ratings on the Finished shelf', () => {
  it('shows Rate for an unrated book and rates it in a sheet', async () => {
    api.setRating.mockResolvedValue({})
    const rated = { ...finished, document: 'rated', title: 'Rated', user_rating: 4 }
    const { getByRole, queryByRole } = render(<Library session={session} books={[finished, rated]} activity={{ books: [] }} />)
    fireEvent.click(getByRole('button', { name: /^Finished/ }))
    expect(getByRole('button', { name: 'Your rating for Rated: 4 of 5. Change' })).toBeTruthy()
    fireEvent.click(getByRole('button', { name: 'Rate Finished on CrossInk' }))
    fireEvent.click(getByRole('radio', { name: 'Rate 5 stars, Loved it' }))
    await waitFor(() => expect(api.setRating).toHaveBeenCalledWith(session, 'finished', 5))
    await waitFor(() => expect(queryByRole('radiogroup')).toBeNull())
    expect(getByRole('button', { name: 'Your rating for Finished on CrossInk: 5 of 5. Change' })).toBeTruthy()
  })

  it('tells the app to reload books after a rating is saved', async () => {
    api.setRating.mockResolvedValue({})
    const onChange = vi.fn()
    const { getByRole } = render(<Library session={session} books={[finished]} activity={{ books: [] }} onChange={onChange} />)
    fireEvent.click(getByRole('button', { name: /^Finished/ }))
    fireEvent.click(getByRole('button', { name: 'Rate Finished on CrossInk' }))
    fireEvent.click(getByRole('radio', { name: 'Rate 3 stars, Liked it' }))
    await waitFor(() => expect(onChange).toHaveBeenCalled())
  })

  it('keeps a rating saved after the sheet was closed', async () => {
    let finish
    api.setRating.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const onChange = vi.fn()
    const late = { ...finished, document: 'late' }
    const { getByRole } = render(<Library session={session} books={[late]} activity={{ books: [] }} onChange={onChange} />)
    fireEvent.click(getByRole('button', { name: /^Finished/ }))
    fireEvent.click(getByRole('button', { name: 'Rate Finished on CrossInk' }))
    fireEvent.click(getByRole('radio', { name: 'Rate 4 stars, Really liked it' }))
    fireEvent.click(getByRole('button', { name: 'Close' }))
    finish({})
    await waitFor(() => expect(getByRole('button', { name: 'Your rating for Finished on CrossInk: 4 of 5. Change' })).toBeTruthy())
    expect(onChange).toHaveBeenCalled()
  })

  it('keeps an older accepted rating when a newer one from a reopened sheet fails', async () => {
    let finishA, failB
    api.setRating
      .mockReturnValueOnce(new Promise((resolve) => { finishA = resolve }))
      .mockReturnValueOnce(new Promise((_, reject) => { failB = reject }))
    const reopened = { ...finished, document: 'reopened' }
    const { getByRole } = render(<Library session={session} books={[reopened]} activity={{ books: [] }} onChange={vi.fn()} />)
    fireEvent.click(getByRole('button', { name: /^Finished/ }))
    fireEvent.click(getByRole('button', { name: 'Rate Finished on CrossInk' }))
    fireEvent.click(getByRole('radio', { name: 'Rate 4 stars, Really liked it' }))
    fireEvent.click(getByRole('button', { name: 'Close' }))
    fireEvent.click(getByRole('button', { name: 'Rate Finished on CrossInk' }))
    fireEvent.click(getByRole('radio', { name: 'Rate 2 stars, It was okay' }))
    finishA({})
    await waitFor(() => expect(api.setRating).toHaveBeenLastCalledWith(session, 'reopened', 2))
    failB(new Error('offline'))
    await waitFor(() => expect(getByRole('button', { name: 'Your rating for Finished on CrossInk: 4 of 5. Change' })).toBeTruthy())
  })
})
