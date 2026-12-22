// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('./catalogs.js', async (original) => ({ ...await original(), downloads: vi.fn(), keepBook: vi.fn() }))
vi.mock('./importQueue.js', async (original) => ({ ...await original(), listImports: vi.fn() }))
import { downloads, keepBook } from './catalogs.js'
import { listImports } from './importQueue.js'
vi.mock('./epub/Reader.jsx', () => ({ default: () => null }))
vi.mock('./tabbar.js', () => ({ useNativeButton: vi.fn(), useSheet() {}, useNativeBack() {} }))
import { useNativeButton } from './tabbar.js'
import { OpenEpub, TopRead, localEpubs, useLocalEpub } from './ReadBook.jsx'

// The book page's use: the top bar book button once the lookup is done.
function BookPage({ book, books = [book], onAdded = () => {} }) {
  const epub = useLocalEpub(book, 0, books)
  return epub !== undefined && <TopRead session={{}} book={book} file={epub} onAdded={onAdded} />
}

const book = { document: 'book-id', title: 'Middlemarch', author: 'George Eliot' }
afterEach(() => { cleanup(); vi.clearAllMocks(); location.hash = '' })

it('offers a local EPUB only to the edition it matches in the full library', async () => {
  const other = { ...book, document: 'other-edition', filename: 'Other-Middlemarch.epub' }
  downloads.mockResolvedValue([{ name: other.filename, meta: { title: book.title, author: book.author } }])
  listImports.mockResolvedValue([])
  const find = await localEpubs()
  expect(find(book, [book, other])).toBeNull()
  expect(find(other, [book, other])).toMatchObject({ name: other.filename, document: other.document })
  const { rerender } = render(<BookPage book={book} books={[book, other]} />)
  expect(await screen.findByRole('button', { name: 'Get this book' })).toBeTruthy()
  rerender(<BookPage book={other} books={[book, other]} />)
  expect(await screen.findByRole('button', { name: `Read ${other.filename}` })).toBeTruthy()
})

it('offers Files and an OPDS title search when the library book has no local EPUB', async () => {
  downloads.mockResolvedValue([])
  listImports.mockResolvedValue([])
  render(<BookPage book={book} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Get this book' }))
  fireEvent.click(screen.getByRole('button', { name: 'Close book menu' }))
  expect(screen.queryByRole('menu')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Get this book' }))
  expect(screen.getByRole('menuitem', { name: 'Add from Files' })).toBeTruthy()
  fireEvent.click(screen.getByRole('menuitem', { name: 'Search in OPDS' }))
  expect(location.hash).toBe('#/browse/search/Middlemarch')
  const [, options] = useNativeButton.mock.calls.at(-1)
  expect(options).toMatchObject({ label: 'Get this book', menu: [{ id: 'files' }, { id: 'opds' }] })
})

it('keeps an EPUB added from Files and looks again', async () => {
  downloads.mockResolvedValue([])
  listImports.mockResolvedValue([])
  keepBook.mockResolvedValue('Middlemarch.epub')
  const onAdded = vi.fn()
  render(<BookPage book={book} onAdded={onAdded} />)
  await screen.findByRole('button', { name: 'Get this book' })
  const file = new File(['epub'], 'some-download.epub')
  fireEvent.change(screen.getByLabelText("Choose this book's EPUB"), { target: { files: [file] } })
  // Saved under the library book, so the next look finds it whatever its name.
  expect(keepBook).toHaveBeenCalledWith(file, { title: 'Middlemarch', author: 'George Eliot', document: 'book-id' })
  expect(file.document).toBe('book-id')
  await vi.waitFor(() => expect(onAdded).toHaveBeenCalled())
})

it('finds a book without an author again after adding it from Files', async () => {
  const untitled = { document: 'no-author', title: 'Anonymous Tales' }
  downloads.mockResolvedValue([])
  listImports.mockResolvedValue([])
  keepBook.mockImplementation(async (file, meta) => {
    downloads.mockResolvedValue([{ name: file.name, meta }])
    return file.name
  })
  function Page() {
    const [again, setAgain] = useState(0)
    const epub = useLocalEpub(untitled, again)
    return epub !== undefined && <TopRead session={{}} book={untitled} file={epub} onAdded={() => setAgain(a => a + 1)} />
  }
  render(<Page />)
  await screen.findByRole('button', { name: 'Get this book' })
  fireEvent.change(screen.getByLabelText("Choose this book's EPUB"), { target: { files: [new File(['epub'], 'tales-1923.epub')] } })
  expect(await screen.findByRole('button', { name: 'Read tales-1923.epub' })).toBeTruthy()
})

it('finds a file added from Files for one of two editions with the same title', async () => {
  const editions = [{ document: 'first', title: 'Middlemarch', author: 'George Eliot' }, { document: 'second', title: 'Middlemarch', author: 'George Eliot' }]
  downloads.mockResolvedValue([])
  listImports.mockResolvedValue([])
  keepBook.mockImplementation(async (file, meta) => {
    downloads.mockResolvedValue([{ name: file.name, meta }])
    return file.name
  })
  function Page({ book }) {
    const [again, setAgain] = useState(0)
    const epub = useLocalEpub(book, again, editions)
    return epub !== undefined && <TopRead session={{}} book={book} file={epub} onAdded={() => setAgain(a => a + 1)} />
  }
  const { rerender } = render(<Page book={editions[0]} />)
  await screen.findByRole('button', { name: 'Get this book' })
  fireEvent.change(screen.getByLabelText("Choose this book's EPUB"), { target: { files: [new File(['epub'], 'mm.epub')] } })
  expect(await screen.findByRole('button', { name: 'Read mm.epub' })).toBeTruthy()
  rerender(<Page book={editions[1]} />)
  expect(await screen.findByRole('button', { name: 'Get this book' })).toBeTruthy()
})

it('puts Read in the top bar when the library book has a local EPUB', async () => {
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  listImports.mockResolvedValue([])
  render(<BookPage book={book} />)
  expect(await screen.findByRole('button', { name: 'Read Middlemarch.epub' })).toBeTruthy()
  expect(useNativeButton).toHaveBeenCalledWith('read', expect.objectContaining({ anchor: 'topTrailing', label: 'Read', menu: [] }), expect.any(Function), expect.any(Function))
})

it('keeps the book button (and an open reader) when a saved position replaces the book', async () => {
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  listImports.mockResolvedValue([])
  const { rerender } = render(<BookPage book={book} />)
  const button = await screen.findByRole('button', { name: 'Read Middlemarch.epub' })
  rerender(<BookPage book={{ ...book, percentage: 0.4 }} />)
  expect(screen.getByRole('button', { name: 'Read Middlemarch.epub' })).toBe(button)
  expect(downloads).toHaveBeenCalledTimes(1)
})

it('keeps a copy of an EPUB opened from the Library card', () => {
  keepBook.mockResolvedValue('Middlemarch.epub')
  render(<OpenEpub session={{}} />)
  expect(screen.getByRole('button', { name: /Open an EPUB/ })).toBeTruthy()
  const file = new File(['epub'], 'Middlemarch.epub')
  fireEvent.change(screen.getByLabelText('Choose an EPUB'), { target: { files: [file] } })
  expect(keepBook).toHaveBeenCalledWith(file)
})

it('keeps nothing when the picked file is not an EPUB', () => {
  render(<OpenEpub session={{}} />)
  fireEvent.change(screen.getByLabelText('Choose an EPUB'), { target: { files: [new File(['x'], 'notes.pdf')] } })
  expect(keepBook).not.toHaveBeenCalled()
})
