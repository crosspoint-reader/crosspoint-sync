// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('./catalogs.js', async (original) => ({ ...await original(), downloads: vi.fn(), keepBook: vi.fn() }))
vi.mock('./importQueue.js', async (original) => ({ ...await original(), listImports: vi.fn() }))
import { downloads, keepBook } from './catalogs.js'
import { listImports } from './importQueue.js'
vi.mock('./epub/Reader.jsx', async () => {
  const { useEffect } = await import('react')
  // Opens as the library's Middlemarch.
  return { default: ({ file, onOpen }) => {
    if ('error' in file) throw file.error
    useEffect(() => { onOpen?.({ title: 'Middlemarch', author: 'George Eliot', document: 'book-id' }) }, [])
    return null
  } }
})
vi.mock('./tabbar.js', () => ({ useNativeButton: vi.fn(), useSheet() {}, useNativeBack() {} }))
import { useNativeButton } from './tabbar.js'
import { Toaster } from './ui.jsx'
import { OpenEpub, ReadBook, ReadButton, TopRead, localEpubs, useLocalEpub } from './ReadBook.jsx'

// The book page's use: the top bar book button once the lookup is done, looking again after a file is added.
function BookPage({ book, books = [book], onAdded = () => {} }) {
  const [again, setAgain] = useState(0)
  const epub = useLocalEpub(book, again, books)
  return epub !== undefined && <><TopRead session={{}} book={book} file={epub} onAdded={() => { setAgain(a => a + 1); onAdded() }} />{epub && <ReadButton file={epub} onRead={() => {}} />}</>
}
// keepBook that lists the kept file with the library book it was saved for.
const keepAndList = () => keepBook.mockImplementation(async (file, meta) => {
  downloads.mockResolvedValue([{ name: file.name, meta }])
  return file.name
})

const book = { document: 'book-id', title: 'Middlemarch', author: 'George Eliot' }
beforeEach(() => { downloads.mockResolvedValue([]); listImports.mockResolvedValue([]) })
afterEach(() => { cleanup(); vi.clearAllMocks(); location.hash = '' })

it('offers a local EPUB only to the edition it matches in the full library', async () => {
  const other = { ...book, document: 'other-edition', filename: 'Other-Middlemarch.epub' }
  downloads.mockResolvedValue([{ name: other.filename, meta: { title: book.title, author: book.author } }])
  const find = await localEpubs()
  expect(find(book, [book, other])).toBeNull()
  expect(find(other, [book, other])).toMatchObject({ name: other.filename, document: other.document })
  const { rerender } = render(<BookPage book={book} books={[book, other]} />)
  expect(await screen.findByRole('button', { name: 'Get this book' })).toBeTruthy()
  rerender(<BookPage book={other} books={[book, other]} />)
  expect(await screen.findByRole('button', { name: `Read ${other.filename}` })).toBeTruthy()
})

it('finds a shared EPUB after keeping its copy while the Send queue still has the original', async () => {
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', size: 12, meta: { title: 'Middlemarch', author: 'George Eliot', document: 'book-id' } }])
  listImports.mockResolvedValue([{ id: 'shared-file', name: 'Middlemarch.epub', size: 12 }])

  const sharedBook = { ...book, filename: 'Middlemarch.epub' }
  const find = await localEpubs()
  expect(find(sharedBook, [sharedBook])).toMatchObject({ name: 'Middlemarch.epub', document: 'book-id' })
})

it('offers Files and an OPDS title search when the library book has no local EPUB', async () => {
  render(<BookPage book={book} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Get this book' }))
  fireEvent.click(screen.getByRole('button', { name: 'Close menu' }))
  expect(screen.queryByRole('menu')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Get this book' }))
  expect(screen.getByRole('menuitem', { name: 'Add from Files' })).toBeTruthy()
  fireEvent.click(screen.getByRole('menuitem', { name: 'Search in OPDS' }))
  expect(location.hash).toBe('#/browse/search/Middlemarch')
  const [, options] = useNativeButton.mock.calls.at(-1)
  expect(options).toMatchObject({ label: 'Get this book', menu: [{ id: 'files' }, { id: 'opds' }] })
})

it('keeps an EPUB added from Files and looks again', async () => {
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
  keepAndList()
  render(<BookPage book={untitled} />)
  await screen.findByRole('button', { name: 'Get this book' })
  fireEvent.change(screen.getByLabelText("Choose this book's EPUB"), { target: { files: [new File(['epub'], 'tales-1923.epub')] } })
  expect(await screen.findByRole('button', { name: 'Read tales-1923.epub' })).toBeTruthy()
})

it('reads the newest copy that was added for a book, and picks none of two that only look like it', async () => {
  const meta = { title: 'Middlemarch', author: 'George Eliot' }
  const first = { name: 'Middlemarch.epub', size: 12, meta }
  const updated = { name: 'Middlemarch (1).epub', size: 14, meta: { ...meta, document: 'book-id' } }
  const older = { ...updated, name: 'eliot.epub' }
  downloads.mockResolvedValue([updated, older, first]) // newest first
  expect((await localEpubs())(book, [book])).toMatchObject({ name: updated.name, document: 'book-id' })
  downloads.mockResolvedValue([first, { ...first, name: 'other.epub' }])
  expect((await localEpubs())(book, [book])).toBeNull()
})

it('finds a file added from Files for one of two editions with the same title', async () => {
  const editions = [{ document: 'first', title: 'Middlemarch', author: 'George Eliot' }, { document: 'second', title: 'Middlemarch', author: 'George Eliot' }]
  keepAndList()
  const { rerender } = render(<BookPage book={editions[0]} books={editions} />)
  await screen.findByRole('button', { name: 'Get this book' })
  fireEvent.change(screen.getByLabelText("Choose this book's EPUB"), { target: { files: [new File(['epub'], 'mm.epub')] } })
  expect(await screen.findByRole('button', { name: 'Read mm.epub' })).toBeTruthy()
  rerender(<BookPage book={editions[1]} books={editions} />)
  expect(await screen.findByRole('button', { name: 'Get this book' })).toBeTruthy()
})

it('swaps the top bar button for Read when the library book has a local EPUB', async () => {
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  render(<BookPage book={book} />)
  expect(await screen.findByRole('button', { name: 'Read Middlemarch.epub' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Get this book' })).toBeNull()
  expect(useNativeButton).toHaveBeenCalledWith('read', expect.objectContaining({ anchor: 'topTrailing', hidden: true }), expect.any(Function), expect.any(Function))
})

it('keeps the book button (and an open reader) when a saved position replaces the book', async () => {
  downloads.mockResolvedValue([{ name: 'Middlemarch.epub', meta: { title: 'Middlemarch', author: 'George Eliot' } }])
  const { rerender } = render(<BookPage book={book} />)
  const button = await screen.findByRole('button', { name: 'Read Middlemarch.epub' })
  rerender(<BookPage book={{ ...book, percentage: 0.4 }} />)
  expect(screen.getByRole('button', { name: 'Read Middlemarch.epub' })).toBe(button)
  expect(downloads).toHaveBeenCalledTimes(1)
})

it('keeps an EPUB opened from the Library card with the library book it opened as', async () => {
  keepBook.mockResolvedValue('mm-1871.epub')
  render(<OpenEpub session={{}} />)
  expect(screen.getByRole('button', { name: /Open an EPUB/ })).toBeTruthy()
  const file = new File(['epub'], 'mm-1871.epub')
  fireEvent.change(screen.getByLabelText('Choose an EPUB'), { target: { files: [file] } })
  await vi.waitFor(() => expect(keepBook).toHaveBeenCalledWith(file, { title: 'Middlemarch', author: 'George Eliot', document: 'book-id' }))
})

it('keeps nothing when the picked file is not an EPUB', () => {
  render(<OpenEpub session={{}} />)
  fireEvent.change(screen.getByLabelText('Choose an EPUB'), { target: { files: [new File(['x'], 'notes.pdf')] } })
  expect(keepBook).not.toHaveBeenCalled()
})

it('closes a book with a message whatever the reader fails with, and keeps the page', async ({ onTestFinished }) => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => log.mockRestore())
  const page = error => <><Toaster /><ReadBook file={{ name: 'Broken.epub', error }} /></>
  const { rerender } = render(page())
  const read = screen.getByRole('button', { name: 'Read Broken.epub' })
  for (const [error, detail] of [[Error('No such chapter'), 'No such chapter'], ['no connection to the app', 'no connection to the app'], [null, 'null']]) {
    rerender(page(error))
    fireEvent.click(read)
    fireEvent.click(await screen.findByText(detail))
    expect(screen.queryByText('The book was closed because of an error')).toBeNull()
  }
  expect(read.isConnected).toBe(true)
})
