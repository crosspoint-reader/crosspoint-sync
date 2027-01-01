// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

vi.mock('./api.js', () => ({ isApp: true, api: { cover: vi.fn(() => new Promise(() => {})), setRating: vi.fn(), opdsSources: vi.fn() } }))
vi.mock('./catalogs.js', async (original) => ({ ...await original(), downloads: vi.fn(), epubCover: vi.fn(async () => null), keepBook: vi.fn() }))
vi.mock('./importQueue.js', async (original) => ({ ...await original(), listImports: vi.fn() }))
vi.mock('./epub/Reader.jsx', () => ({ default: ({ file }) => <div role="dialog" aria-label="EPUB reader">Reading {file.name} as {file.document}</div> }))
vi.hoisted(() => {
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
import { api } from './api.js'
import { downloads, epubCover } from './catalogs.js'
import { listImports } from './importQueue.js'
import { fileDocument } from './epub/position.js'
import Library from './Library.jsx'

const here = { document: 'here', title: 'Middlemarch', author: 'George Eliot', status: 'reading', percentage: 0.6 }
const away = { document: 'away', title: 'Kokoro', author: 'Natsume Soseki', status: 'reading', percentage: 0.3 }
beforeEach(() => {
  history.replaceState(null, '', '#/')
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  listImports.mockResolvedValue([])
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

it('shows every reading book in the carousel, the one read last in the middle, and lists them on their own page', async () => {
  const session = {}
  const books = [{ ...here, timestamp: 100 }, { ...away, timestamp: 200 }]
  const view = render(<Library session={session} books={books} activity={{ books: [] }} />)
  expect(screen.getByRole('link', { name: 'Kokoro by Natsume Soseki, 30% read' }).getAttribute('href')).toBe('#/book/away')
  expect(screen.getByRole('link', { name: 'Middlemarch by George Eliot, 60% read' }).getAttribute('href')).toBe('#/book/here')
  expect(screen.getByText('30% read')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Currently Reading, 2' }).getAttribute('href')).toBe('#/library/reading')
  await act(async () => {})
  const listed = downloads.mock.calls.length
  // A saved position replaces a book object; the EPUBs on this phone are not listed again.
  view.rerender(<Library session={session} books={[books[0], { ...books[1], percentage: 0.7 }]} activity={{ books: [] }} />)
  await screen.findByText('70% read')
  expect(downloads).toHaveBeenCalledTimes(listed)
  view.unmount()

  render(<Library session={session} books={books} activity={{ books: [] }} tab="reading" />)
  expect(screen.getByRole('link', { name: 'Library' }).getAttribute('href')).toBe('#/')
  expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Kokoro', 'Middlemarch'])
  await act(async () => {})
})

it('moves through the carousel with the keyboard, starting at the middle cover', async () => {
  Element.prototype.scrollIntoView = vi.fn()
  render(<Library session={{}} books={[{ ...here, timestamp: 100 }, { ...away, timestamp: 200 }]} activity={{ books: [] }} />)
  const first = screen.getByRole('link', { name: /^Kokoro by/ })
  const second = screen.getByRole('link', { name: /^Middlemarch by/ })
  // Tab lands on the middle cover; from there every cover is a stop.
  expect([first.tabIndex, second.tabIndex]).toEqual([0, -1])
  act(() => first.focus())
  expect([first.tabIndex, second.tabIndex]).toEqual([0, 0])
  fireEvent.keyDown(first, { key: 'ArrowRight' })
  expect(document.activeElement).toBe(second)
  fireEvent.keyDown(second, { key: 'Home' })
  expect(document.activeElement).toBe(first)
  act(() => first.blur())
  expect([first.tabIndex, second.tabIndex].sort()).toEqual([-1, 0])
  await act(async () => {})
})

it('leaves the arrows out with only one book in progress', () => {
  render(<Library session={{}} books={[here]} activity={{ books: [] }} />)
  expect(screen.getByRole('link', { name: /^Middlemarch by/ })).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Next book/ })).toBeNull()
})

it('gives a screen reader every cover in turn, with Read right after the middle one', async () => {
  Element.prototype.scrollIntoView = vi.fn()
  render(<Library session={{}} books={[{ ...here, timestamp: 200 }, { ...away, timestamp: 100 }]} activity={{ books: [] }} />)
  await screen.findByRole('button', { name: 'Read Middlemarch.epub' })
  const list = within(screen.getByRole('link', { name: /^Middlemarch by/ }).closest('ul'))
  expect([...list.getAllByRole('listitem')].map((li) => [...li.querySelectorAll('a, button')].map((el) => el.getAttribute('aria-label')))).toEqual([
    ['Middlemarch by George Eliot, 60% read', 'Read Middlemarch.epub'],
    ['Kokoro by Natsume Soseki, 30% read'],
  ])
  // Moving to a cover brings it to the middle.
  const next = list.getByRole('link', { name: /^Kokoro by/ })
  next.focus()
  await waitFor(() => expect(Element.prototype.scrollIntoView.mock.contexts).toEqual([next.closest('li')]))
})

it('lists the files on this phone on their own page, and the online catalogs in the Library', async () => {
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }, { name: 'Loose.epub' }])
  render(<Library session={{}} books={[here, away]} activity={{ books: [] }} tab="phone" />)
  // A file no synced book matches opens its page too, under the document it gets once read.
  expect((await screen.findByRole('link', { name: 'Loose' })).getAttribute('href')).toBe(`#/book/${fileDocument('Loose.epub')}`)
  expect(screen.getByRole('link', { name: 'Middlemarch' }).getAttribute('href')).toBe('#/book/here')
  expect(screen.getByText('60%')).toBeTruthy()
  expect(screen.queryByText('Kokoro')).toBeNull()
  cleanup()

  render(<Library session={{}} books={[here, away]} activity={{ books: [] }} />)
  expect((await screen.findByRole('link', { name: 'On This Phone, 2 books' })).getAttribute('href')).toBe('#/library/phone')
  expect(screen.getByRole('link', { name: 'Project Gutenberg' })).toBeTruthy()
  expect(api.opdsSources).not.toHaveBeenCalled()
  expect(screen.getByRole('link', { name: 'Add or edit catalogs' }).getAttribute('href')).toBe('#/browse/manage')
})

it('shows On This Phone at the start of the row when it comes in late', async () => {
  const page = <Library session={{}} books={[{ ...here, status: 'paused' }]} activity={{ books: [] }} />
  // No files on this phone at first.
  downloads.mockResolvedValue([])
  render(page)
  await waitFor(() => expect(localStorage.getItem('crosspoint-library-phone')).toBe('false'))
  cleanup()
  let list
  downloads.mockReturnValue(new Promise((resolve) => { list = resolve }))
  render(page)
  const row = screen.getByRole('link', { name: 'Paused, 1 book' }).closest('ul')
  row.scrollLeft = 120 // where Safari leaves a row that snaps to its tiles
  list([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  await screen.findByRole('link', { name: 'On This Phone, 1 book' })
  expect(row.scrollLeft).toBe(0)
})

it('hides an empty shelf, and the Shelves section when all are empty', async () => {
  const names = () => screen.queryAllByRole('link', { name: /, \d+ books?$/ }).map((a) => a.getAttribute('aria-label'))
  downloads.mockResolvedValue([])
  const { rerender } = render(<Library session={{}} books={[here]} activity={{ books: [] }} />)
  await act(async () => {})
  expect(screen.queryByRole('heading', { name: 'Shelves' })).toBeNull()
  rerender(<Library session={{}} books={[here, { ...away, status: 'paused' }]} activity={{ books: [] }} />)
  expect(names()).toEqual(['Paused, 1 book'])
  downloads.mockResolvedValue([{ name: 'Loose.epub' }])
  act(() => { window.dispatchEvent(new Event('crosspoint-downloads-changed')) })
  await screen.findByRole('link', { name: 'On This Phone, 1 book' })
  expect(names()).toEqual(['On This Phone, 1 book', 'Paused, 1 book'])
})

it('holds the place of the phone tile while the files are listed, when there were some last time', async () => {
  localStorage.setItem('crosspoint-library-phone', 'true')
  vi.resetModules() // A fresh start of the app: nothing is listed yet.
  const { default: Fresh } = await import('./Library.jsx')
  let list
  downloads.mockReturnValue(new Promise((done) => { list = done }))
  const mocked = await import('./catalogs.js')
  mocked.downloads.mockReturnValue(downloads())
  mocked.epubCover.mockResolvedValue(null)
  ;(await import('./importQueue.js')).listImports.mockResolvedValue([])
  render(<Fresh session={{}} books={[here]} activity={{ books: [] }} />)
  expect(screen.getByRole('link', { name: 'On This Phone' })).toBeTruthy()
  await act(async () => list([]))
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Shelves' })).toBeNull())
  expect(localStorage.getItem('crosspoint-library-phone')).toBe('false')
})

it('shows the cover inside a file, unless the account has one', async () => {
  downloads.mockResolvedValue([
    { name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }, { name: 'Loose.epub' },
    { name: 'Kokoro.epub', meta: { title: 'Kokoro', author: 'Natsume Soseki', cover: '/catalog.jpg' } },
  ])
  epubCover.mockImplementation(async (file) => (file.name === 'Kokoro.epub' ? null : `blob:${file.name}`))
  const books = [{ ...here, cover_url: '/account.jpg' }, { ...away, cover_url: null }]
  const { container } = render(<Library session={{}} books={books} activity={{ books: [] }} tab="phone" />)
  await screen.findByRole('link', { name: 'Loose' })
  expect([...container.querySelectorAll('img')].map((i) => i.getAttribute('src'))).toEqual(['/account.jpg', 'blob:Loose.epub', '/catalog.jpg'])
})

it('offers Read in the carousel once a book opened from Files is kept for it', async () => {
  downloads.mockResolvedValue([])
  render(<Library session={{}} books={[here]} activity={{ books: [] }} />)
  await act(async () => {})
  expect(screen.queryByRole('button', { name: 'Read Middlemarch.epub' })).toBe(null)
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  act(() => { window.dispatchEvent(new Event('crosspoint-downloads-changed')) })
  expect(await screen.findByRole('button', { name: 'Read Middlemarch.epub' })).toBeTruthy()
})

it('drops a queued file from the list once it is sent', async () => {
  downloads.mockResolvedValue([])
  listImports.mockResolvedValue([{ id: 'q', name: 'Loose.epub', size: 1 }])
  render(<Library session={{}} books={[here]} activity={{ books: [] }} tab="phone" />)
  await screen.findByRole('link', { name: 'Loose' })
  listImports.mockResolvedValue([])
  await act(async () => { window.dispatchEvent(new Event('crosspoint-imports-changed')) })
  expect(screen.queryByRole('link', { name: 'Loose' })).toBeNull()
})

it('keeps the EPUB reader and opener when the synced books change', async () => {
  downloads.mockResolvedValue([{ name: 'Loose.epub' }])
  const session = {}
  const view = render(<Library session={session} books={[]} activity={{ books: [] }} tab="phone" />)
  const input = screen.getByLabelText('Choose an EPUB')
  fireEvent.change(input, { target: { files: [new File(['epub'], 'New.epub')] } })
  expect(await screen.findByRole('dialog', { name: 'EPUB reader' })).toBeTruthy()
  view.rerender(<Library session={session} books={[here]} activity={{ books: [] }} tab="phone" />)
  await act(async () => {})
  expect(screen.getByRole('dialog', { name: 'EPUB reader' })).toBeTruthy()
  expect(screen.getByLabelText('Choose an EPUB')).toBe(input)
})

it('a search also offers the online catalogs', () => {
  render(<Library session={{}} books={[here]} activity={{ books: [] }} />)
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search books' }), { target: { value: 'Emma' } })
  expect(screen.getByRole('link', { name: /Search online catalogs/ }).getAttribute('href')).toBe('#/browse/search/Emma')
})

it('lists every copy of a book on this phone, each opening the book page', async () => {
  const meta = { title: 'Middlemarch', author: 'George Eliot' }
  downloads.mockResolvedValue([{ name: 'a.epub', meta }, { name: 'b.epub', meta }])
  render(<Library session={{}} books={[here]} activity={{ books: [] }} tab="phone" />)
  const copies = await screen.findAllByRole('link', { name: 'Middlemarch' })
  expect(copies.map((a) => a.getAttribute('href'))).toEqual(['#/book/here', '#/book/here'])
})

it('shows the author and when a book was last read, on Reading and Paused', () => {
  const book = { ...here, author: 'George Eliot', cover_url: 'cover.jpg', timestamp: Math.floor(Date.now() / 1000) - 3 * 3600 }
  const view = render(<Library session={{}} books={[book]} activity={{ books: [] }} tab="reading" />)
  expect(screen.getByText('George Eliot')).toBeTruthy()
  expect(screen.getByText(/3h ago/)).toBeTruthy()
  view.unmount()
  render(<Library session={{}} books={[{ ...book, status: 'paused' }]} activity={{ books: [] }} tab="paused" />)
  expect(screen.getByText('George Eliot')).toBeTruthy()
  expect(screen.getByText(/3h ago/)).toBeTruthy()
})

describe('the preview of a shelf', () => {
  const finished = [1, 2, 3, 4, 5].map((n) => ({ document: `f${n}`, title: `Finished ${n}`, author: 'Someone', status: 'finished', user_rating: n === 1 ? 4 : 5, percentage: 1 }))
  const activity = { books: finished.map((b, i) => ({ document: b.document, finished_at: Date.now() / 1000 - i })) }
  const tile = () => screen.getByRole('link', { name: 'Finished, 5 books' })
  const card = () => screen.queryByRole('dialog', { name: 'Finished, 5 books' })
  const press = (pointerType = 'touch') => fireEvent(tile(), Object.assign(new MouseEvent('pointerdown', { bubbles: true }), { pointerType }))
  const wait = (ms) => act(async () => { vi.advanceTimersByTime(ms) })
  beforeEach(async () => {
    downloads.mockResolvedValue([])
    render(<Library session={{}} books={[here, ...finished]} activity={activity} />)
    await act(async () => {})
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())

  it('opens when a tile is held, and lifting the finger does not open the shelf', async () => {
    press()
    await wait(600)
    expect(card().textContent).toContain('5 this year · 4.8 stars on average')
    // A cover without a picture shows the title too.
    expect([...new Set(within(card()).getAllByText(/^Finished \d$/).map((e) => e.textContent))]).toEqual(['Finished 1', 'Finished 2', 'Finished 3', 'Finished 4'])
    expect(fireEvent.click(tile())).toBe(false)
    const link = within(card()).getByRole('link')
    expect(link.getAttribute('href')).toBe('#/library/finished')
    expect(document.activeElement).toBe(link)
    fireEvent.keyDown(link, { key: 'Escape' })
    await wait(200)
    expect(card()).toBeNull()
    expect(fireEvent.click(tile())).toBe(true)
  })

  it('stays away for a tap, a scroll and a mouse', async () => {
    press()
    fireEvent.pointerUp(tile())
    await wait(600)
    press()
    fireEvent.pointerCancel(tile())
    await wait(600)
    press('mouse')
    await wait(600)
    expect(card()).toBeNull()
  })
})
