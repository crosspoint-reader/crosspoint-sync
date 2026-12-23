// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('./api.js', () => ({ isApp: true, api: { cover: vi.fn(() => new Promise(() => {})), setRating: vi.fn() } }))
vi.mock('./catalogs.js', async (original) => ({ ...await original(), downloads: vi.fn(), keepBook: vi.fn() }))
vi.mock('./importQueue.js', async (original) => ({ ...await original(), listImports: vi.fn() }))
vi.mock('./epub/Reader.jsx', () => ({ default: ({ file }) => <div role="dialog" aria-label="EPUB reader">Reading {file.name}</div> }))
vi.hoisted(() => {
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
import { downloads } from './catalogs.js'
import { listImports } from './importQueue.js'
import Library from './Library.jsx'

const here = { document: 'here', title: 'Middlemarch', author: 'George Eliot', status: 'reading', percentage: 0.6 }
const away = { document: 'away', title: 'Kokoro', author: 'Natsume Soseki', status: 'reading', percentage: 0.3 }
beforeEach(() => {
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  listImports.mockResolvedValue([])
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

it('reading cards offer Read only for a book with an EPUB on this phone', async () => {
  const view = render(<Library session={{}} books={[here, away]} activity={{ books: [] }} />)
  expect(await screen.findByRole('button', { name: 'Read Middlemarch.epub' })).toBeTruthy()
  expect(screen.getAllByText('On this phone')).toHaveLength(1)
  expect(screen.getAllByRole('button', { name: /^Read / })).toHaveLength(1)
  expect(screen.getByRole('link', { name: 'Kokoro' }).getAttribute('href')).toBe('#/book/away')
  // A saved position replaces a book object; the EPUBs on this phone are not listed again.
  view.rerender(<Library session={{}} books={[{ ...here, percentage: 0.7 }, away]} activity={{ books: [] }} />)
  await screen.findByRole('button', { name: 'Read Middlemarch.epub' })
  expect(downloads).toHaveBeenCalledTimes(1)
})

it('shows Paused books as the same cards, with Read for an EPUB on this phone', async () => {
  render(<Library session={{}} books={[{ ...here, status: 'paused' }]} activity={{ books: [] }} tab="paused" />)
  expect(await screen.findByRole('button', { name: 'Read Middlemarch.epub' })).toBeTruthy()
  expect(screen.getByText('Paused', { selector: 'p' })).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Middlemarch' }).getAttribute('href')).toBe('#/book/here')
})

it('keeps the EPUB reader open when a paused book resumes reading', async () => {
  const paused = { ...here, status: 'paused' }
  const session = {}
  const view = render(<Library session={session} books={[paused]} activity={{ books: [] }} tab="paused" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Read Middlemarch.epub' }))
  expect(await screen.findByRole('dialog', { name: 'EPUB reader' })).toBeTruthy()
  view.rerender(<Library session={session} books={[{ ...paused, status: 'reading', percentage: 0.61 }]} activity={{ books: [] }} tab="paused" />)
  expect(screen.getByRole('dialog', { name: 'EPUB reader' })).toBeTruthy()
})

it('shows On this phone once a book opened from Files is kept for it', async () => {
  downloads.mockResolvedValue([])
  render(<Library session={{}} books={[here]} activity={{ books: [] }} />)
  await act(async () => {})
  expect(screen.queryByText('On this phone')).toBe(null)
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  act(() => { window.dispatchEvent(new Event('crosspoint-downloads-changed')) })
  expect(await screen.findByText('On this phone')).toBeTruthy()
})
