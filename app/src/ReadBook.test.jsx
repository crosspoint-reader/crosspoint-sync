// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('./catalogs.js', async (original) => ({ ...await original(), downloads: vi.fn(), keepBook: vi.fn() }))
vi.mock('./importQueue.js', async (original) => ({ ...await original(), listImports: vi.fn() }))
import { downloads, keepBook } from './catalogs.js'
import { listImports } from './importQueue.js'
vi.mock('./tabbar.js', () => ({ useNativeButton: vi.fn() }))
import { useNativeButton } from './tabbar.js'
import { OpdsSearch, ReadBook, TopRead, useLocalEpub } from './ReadBook.jsx'

// The book page's use: Read in the top bar with an EPUB, Search in OPDS without one.
function BookPage({ book }) {
  const epub = useLocalEpub(book)
  return <>{epub && <TopRead session={{}} file={epub} />}{epub === null && <OpdsSearch book={book} />}</>
}

const book = { document: 'book-id', title: 'Middlemarch', author: 'George Eliot' }
afterEach(() => { cleanup(); vi.clearAllMocks() })

it('offers an OPDS title search when the library book has no local EPUB', async () => {
  downloads.mockResolvedValue([])
  listImports.mockResolvedValue([])
  render(<BookPage book={book} />)
  const link = await screen.findByRole('link', { name: 'Search in OPDS' })
  expect(link.getAttribute('href')).toBe('#/browse/search/Middlemarch')
  expect(screen.queryByRole('button', { name: /^Read / })).toBeNull()
})

it('puts Read in the top bar when the library book has a local EPUB', async () => {
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  listImports.mockResolvedValue([])
  render(<BookPage book={book} />)
  expect(await screen.findByRole('button', { name: 'Read Middlemarch.epub' })).toBeTruthy()
  expect(screen.queryByRole('link', { name: 'Search in OPDS' })).toBeNull()
  expect(useNativeButton).toHaveBeenCalledWith('read', expect.objectContaining({ anchor: 'topTrailing', label: 'Read' }), expect.any(Function))
})

it('keeps a copy of an EPUB opened from the Library card', () => {
  keepBook.mockResolvedValue('Middlemarch.epub')
  render(<ReadBook session={{}} card />)
  expect(screen.getByRole('button', { name: /Open an EPUB/ })).toBeTruthy()
  const file = new File(['epub'], 'Middlemarch.epub')
  fireEvent.change(screen.getByLabelText('Choose an EPUB'), { target: { files: [file] } })
  expect(keepBook).toHaveBeenCalledWith(file)
})

it('keeps nothing when the picked file is not an EPUB', () => {
  render(<ReadBook session={{}} card />)
  fireEvent.change(screen.getByLabelText('Choose an EPUB'), { target: { files: [new File(['x'], 'notes.pdf')] } })
  expect(keepBook).not.toHaveBeenCalled()
})
