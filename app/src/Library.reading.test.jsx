// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'

vi.mock('./api.js', () => ({ isApp: true, api: { cover: vi.fn(() => new Promise(() => {})), setRating: vi.fn(), opdsSources: vi.fn() } }))
vi.mock('./catalogs.js', async (original) => ({ ...await original(), downloads: vi.fn(), keepBook: vi.fn() }))
vi.mock('./importQueue.js', async (original) => ({ ...await original(), listImports: vi.fn() }))
vi.mock('./epub/Reader.jsx', () => ({ default: ({ file }) => <div role="dialog" aria-label="EPUB reader">Reading {file.name} as {file.document}</div> }))
vi.hoisted(() => {
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
import { api } from './api.js'
import { downloads } from './catalogs.js'
import { listImports } from './importQueue.js'
import Library from './Library.jsx'

const here = { document: 'here', title: 'Middlemarch', author: 'George Eliot', status: 'reading', percentage: 0.6 }
const away = { document: 'away', title: 'Kokoro', author: 'Natsume Soseki', status: 'reading', percentage: 0.3 }
beforeEach(() => {
  history.replaceState(null, '', '#/')
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  listImports.mockResolvedValue([])
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

it('shows the book read last as the large card, and a stack that opens every reading book', async () => {
  const session = {}
  const books = [{ ...here, timestamp: 100 }, { ...away, timestamp: 200 }]
  const view = render(<Library session={session} books={books} activity={{ books: [] }} />)
  expect(screen.getByRole('heading', { level: 2, name: 'Kokoro' })).toBeTruthy()
  expect(screen.queryByRole('link', { name: 'Middlemarch' })).toBeNull()
  expect(screen.getByRole('link', { name: /Currently reading.*2 total books/ }).getAttribute('href')).toBe('#/library/reading')
  await act(async () => {})
  const listed = downloads.mock.calls.length
  // A saved position replaces a book object; the EPUBs on this phone are not listed again.
  view.rerender(<Library session={session} books={[books[0], { ...books[1], percentage: 0.7 }]} activity={{ books: [] }} />)
  await screen.findByText('70%')
  expect(downloads).toHaveBeenCalledTimes(listed)
  view.unmount()

  render(<Library session={session} books={books} activity={{ books: [] }} tab="reading" />)
  expect(screen.getByRole('link', { name: 'Library' }).getAttribute('href')).toBe('#/')
  const row = (name) => within(screen.getByRole('link', { name }).parentElement.parentElement)
  await screen.findByRole('img', { name: 'On this phone' })
  expect(row('Middlemarch').getByRole('img', { name: 'On this phone' })).toBeTruthy()
  expect(row('Kokoro').getByRole('img', { name: 'Synced stats only' })).toBeTruthy()
})

it('leaves the stack out with only one book in progress', () => {
  render(<Library session={{}} books={[here]} activity={{ books: [] }} />)
  expect(screen.queryByText('Currently reading')).toBeNull()
})

it('lists the files on this phone and the remote catalogs under the reading shelf', async () => {
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }, { name: 'Loose.epub' }])
  render(<Library session={{}} books={[here, away]} activity={{ books: [] }} />)
  // A synced book opens its page; a file no synced book matches opens in the reader.
  const loose = await screen.findByRole('button', { name: 'Read Loose' })
  expect(within(loose.parentElement).getByRole('link', { name: /Middlemarch/ }).getAttribute('href')).toBe('#/book/here')
  expect(within(loose.parentElement).queryByText('Kokoro')).toBeNull()
  expect(screen.getByRole('link', { name: 'Project Gutenberg' })).toBeTruthy()
  expect(api.opdsSources).not.toHaveBeenCalled()
  expect(screen.getByRole('link', { name: 'Add or edit catalogs' }).getAttribute('href')).toBe('#/browse/manage')
  fireEvent.click(loose)
  expect(await screen.findByRole('dialog', { name: 'EPUB reader' })).toBeTruthy()
})

it('offers Read on the card once a book opened from Files is kept for it', async () => {
  downloads.mockResolvedValue([])
  render(<Library session={{}} books={[here]} activity={{ books: [] }} />)
  await act(async () => {})
  expect(screen.queryByText('On this phone')).toBe(null)
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  act(() => { window.dispatchEvent(new Event('crosspoint-downloads-changed')) })
  expect(await screen.findByText('On this phone')).toBeTruthy()
})

it('drops a queued file from the list once it is sent', async () => {
  downloads.mockResolvedValue([])
  listImports.mockResolvedValue([{ id: 'q', name: 'Loose.epub', size: 1 }])
  render(<Library session={{}} books={[here]} activity={{ books: [] }} />)
  await screen.findByRole('button', { name: 'Read Loose' })
  listImports.mockResolvedValue([])
  await act(async () => { window.dispatchEvent(new Event('crosspoint-imports-changed')) })
  expect(screen.queryByRole('button', { name: 'Read Loose' })).toBeNull()
})

it('keeps the EPUB reader and opener when the synced books change', async () => {
  downloads.mockResolvedValue([{ name: 'Loose.epub' }])
  const session = {}
  const view = render(<Library session={session} books={[]} activity={{ books: [] }} />)
  const input = screen.getByLabelText('Choose an EPUB')
  fireEvent.click(await screen.findByRole('button', { name: 'Read Loose' }))
  expect(await screen.findByRole('dialog', { name: 'EPUB reader' })).toBeTruthy()
  view.rerender(<Library session={session} books={[here]} activity={{ books: [] }} />)
  await act(async () => {})
  expect(screen.getByRole('dialog', { name: 'EPUB reader' })).toBeTruthy()
  expect(screen.getByLabelText('Choose an EPUB')).toBe(input)
})

it('a search also offers the remote catalogs', () => {
  render(<Library session={{}} books={[here]} activity={{ books: [] }} />)
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search books' }), { target: { value: 'Emma' } })
  expect(screen.getByRole('link', { name: /Search remote catalogs/ }).getAttribute('href')).toBe('#/browse/search/Emma')
})

it('opens each copy itself when a book has more than one on this phone', async () => {
  const meta = { title: 'Middlemarch', author: 'George Eliot' }
  downloads.mockResolvedValue([{ name: 'a.epub', meta }, { name: 'b.epub', meta }])
  render(<Library session={{}} books={[here]} activity={{ books: [] }} />)
  const copies = await screen.findAllByRole('button', { name: 'Read Middlemarch' })
  expect(copies).toHaveLength(2)
  fireEvent.click(copies[1])
  expect(await screen.findByText(/^Reading .* as here$/)).toBeTruthy()
})

it('shows the author and when a book was last read, on Reading and Paused', () => {
  const book = { ...here, author: 'George Eliot', cover_url: 'cover.jpg', timestamp: Math.floor(Date.now() / 1000) - 3 * 3600 }
  const view = render(<Library session={{}} books={[book]} activity={{ books: [] }} />)
  expect(screen.getByText('George Eliot')).toBeTruthy()
  expect(screen.getByText(/3h ago/)).toBeTruthy()
  view.unmount()
  render(<Library session={{}} books={[{ ...book, status: 'paused' }]} activity={{ books: [] }} tab="paused" />)
  expect(screen.getByText('George Eliot')).toBeTruthy()
  expect(screen.getByText(/3h ago/)).toBeTruthy()
})
