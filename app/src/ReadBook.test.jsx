// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('./catalogs.js', async (original) => ({ ...await original(), downloads: vi.fn() }))
vi.mock('./importQueue.js', async (original) => ({ ...await original(), listImports: vi.fn() }))
import { downloads } from './catalogs.js'
import { listImports } from './importQueue.js'
import { LibraryReader } from './ReadBook.jsx'

const book = { document: 'book-id', title: 'Middlemarch', author: 'George Eliot' }
afterEach(() => { cleanup(); vi.clearAllMocks() })

it('offers an OPDS title search when the library book has no local EPUB', async () => {
  downloads.mockResolvedValue([])
  listImports.mockResolvedValue([])
  render(<LibraryReader session={{}} book={book} />)
  const link = await screen.findByRole('link', { name: 'Search in OPDS' })
  expect(link.getAttribute('href')).toBe('#/browse/search/Middlemarch')
  expect(screen.queryByRole('button', { name: /^Read / })).toBeNull()
})

it('keeps Read when the library book has a local EPUB', async () => {
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  listImports.mockResolvedValue([])
  render(<LibraryReader session={{}} book={book} />)
  expect(await screen.findByRole('button', { name: 'Read Middlemarch.epub' })).toBeTruthy()
  expect(screen.queryByRole('link', { name: 'Search in OPDS' })).toBeNull()
})
