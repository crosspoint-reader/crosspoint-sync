// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'

vi.hoisted(() => {
  Object.defineProperty(navigator, 'userAgent', { value: 'iPhone', configurable: true })
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
vi.mock('./api.js', () => ({ isApp: true, untitled: () => false, readerKey: (s, document) => `reader/${document}`, api: { addBook: vi.fn(), removeBook: vi.fn(async () => ({})), setInfo: vi.fn(async () => ({})), coverCandidates: vi.fn(), cover: vi.fn(() => new Promise(() => {})), connectors: vi.fn().mockResolvedValue({ connectors: [] }) } }))
vi.mock('./ui.jsx', async (original) => ({ ...await original(), useLoad: () => [null, null, vi.fn(), false, null, vi.fn(), vi.fn()] }))
vi.mock('./catalogs.js', async (original) => ({ ...await original(), downloads: vi.fn(), removeDownload: vi.fn(), epubCover: vi.fn(async () => 'blob:cover') }))
vi.mock('./importQueue.js', async (original) => ({ ...await original(), listImports: vi.fn(async () => []), removeImport: vi.fn() }))
vi.mock('./tabbar.js', () => ({ useSheet() {}, useNativeBack() {}, useNativeButton() {} }))
vi.mock('./SpotifyCard.jsx', () => ({ default: () => null }))
vi.mock('./epub/Reader.jsx', () => ({ default: ({ file }) => <div role="dialog" aria-label="EPUB reader">{file.name}</div> }))
import { api } from './api.js'
import { downloads, removeDownload } from './catalogs.js'
import { listImports, removeImport } from './importQueue.js'
import { fileDocument } from './epub/position.js'
import { fileBook, usePhoneCovers } from './ReadBook.jsx'
import Book from './Book.jsx'

const id = fileDocument('Emma.epub')
const session = {}
beforeEach(() => {
  downloads.mockResolvedValue([{ name: 'Emma.epub', meta: { title: 'Emma', author: 'Jane Austen' } }])
  api.addBook.mockRejectedValue(new Error('offline'))
})
afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks() })

it('shows a page for a file on this phone that was never read, and keeps the reader open once it has a position', async () => {
  const view = render(<Book session={session} id={id} books={[]} onChange={vi.fn()} />)
  expect(await screen.findByRole('heading', { name: 'Emma' })).toBeTruthy()
  expect(screen.getByText('Jane Austen')).toBeTruthy()
  expect(screen.getByText('0%')).toBeTruthy()
  expect(screen.getByText('On this phone')).toBeTruthy()
  expect(view.container.querySelector('img[src="blob:cover"]')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'More' })).toBeTruthy()
  expect(screen.getByRole('combobox', { name: 'Reading status' }).selectedOptions[0].textContent).toBe('Not started')
  expect(screen.queryByRole('dialog')).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Read Emma.epub' }))
  const reader = await screen.findByRole('dialog', { name: 'EPUB reader' })
  // The first saved position puts the book in the library.
  const book = { document: id, title: 'Emma', author: 'Jane Austen', status: 'reading', percentage: 0.02, timestamp: 1 }
  view.rerender(<Book session={session} id={id} book={book} books={[book]} onChange={vi.fn()} />)
  expect(screen.getByRole('combobox', { name: 'Reading status', hidden: true }).value).toBe('reading')
  expect(screen.getByRole('dialog', { name: 'EPUB reader' })).toBe(reader)
})

it('adds the file to the account and shows the details found for it', async () => {
  api.addBook.mockResolvedValue({ document: id, title: 'Emma', author: 'Jane Austen', cover_url: '/found.jpg', genres: ['Classics'], release_year: 1815 })
  const onChange = vi.fn()
  const { container } = render(<Book session={session} id={id} books={[]} onChange={onChange} />)
  expect(await screen.findByText('Classics')).toBeTruthy()
  expect(screen.getByText('1815')).toBeTruthy()
  // The file's own cover stays, as in the list it was opened from.
  expect(container.querySelector('img[src="blob:cover"]')).toBeTruthy()
  expect(container.querySelector('img[src="/found.jpg"]')).toBeNull()
  expect(api.addBook).toHaveBeenCalledExactlyOnceWith(session, { document: id, filename: 'Emma.epub', title: 'Emma', authors: 'Jane Austen' })
  expect(onChange).toHaveBeenCalledOnce()
})

it('shows a cover picked by hand on the page and in the list, until the automatic one is asked for again', async () => {
  const { container } = render(<Book session={session} id={id} books={[]} onChange={vi.fn()} />)
  const inList = () => fileBook({ name: 'Emma.epub', cover: 'blob:cover' }).cover_url
  const pick = async (choose) => {
    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByText('Change cover'))
    choose()
  }
  await pick(() => {
    fireEvent.change(screen.getByPlaceholderText('Or paste an image link'), { target: { value: 'https://covers.test/mine.jpg' } })
    fireEvent.click(screen.getByRole('button', { name: 'Use' }))
  })
  await waitFor(() => expect(container.querySelector('img[src="https://covers.test/mine.jpg"]')).toBeTruthy())
  expect(inList()).toBe('https://covers.test/mine.jpg')
  await pick(() => fireEvent.click(screen.getByRole('button', { name: 'Use automatic cover' })))
  await waitFor(() => expect(container.querySelector('img[src="blob:cover"]')).toBeTruthy())
  expect(inList()).toBe('blob:cover')
})

it('gives a library book the cover in its file while the server knows none', async () => {
  const emma = { document: id, title: 'Emma', author: 'Jane Austen', status: 'reading', cover_url: null }
  const other = { document: 'other', title: 'Other', cover_url: null }
  const { result, rerender } = renderHook(({ books }) => usePhoneCovers(books), { initialProps: { books: [emma, other] } })
  await waitFor(() => expect(result.current.map((b) => b.cover_url)).toEqual(['blob:cover', null]))
  rerender({ books: [{ ...emma, cover_url: '/server.jpg' }, other] })
  expect(result.current.map((b) => b.cover_url)).toEqual(['/server.jpg', null])
})

const remove = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'More' }))
  fireEvent.click(screen.getByText('Remove from library'))
  expect(await screen.findByText(/^Its file on this phone, progress, clippings and stats are deleted/)).toBeTruthy()
  expect(removeDownload).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
}

it('removes an unread book with every copy of its file, also without a connection, and does not add it again', async () => {
  listImports.mockResolvedValue([{ id: 'q', name: 'Emma.epub', size: 1 }, { id: 'other', name: 'Other.epub', size: 1 }])
  api.removeBook.mockRejectedValueOnce(new Error('offline'))
  const onChange = vi.fn()
  render(<Book session={session} id={id} books={[]} onChange={onChange} />)
  await remove()
  await waitFor(() => expect(onChange).toHaveBeenCalledOnce())
  expect(removeDownload).toHaveBeenCalledExactlyOnceWith('Emma.epub')
  expect(removeImport).toHaveBeenCalledExactlyOnceWith('q')
  expect(api.addBook).toHaveBeenCalledOnce()
  listImports.mockResolvedValue([])
})

it('keeps the file of a library book when the account could not be reached', async () => {
  api.removeBook.mockRejectedValueOnce(new Error('No connection'))
  const book = { document: 'emma', title: 'Emma', author: 'Jane Austen', status: 'reading', percentage: 0.5, timestamp: 1 }
  render(<Book session={session} id="emma" book={book} books={[book]} onChange={vi.fn()} />)
  await remove()
  expect(await screen.findByText('No connection')).toBeTruthy()
  expect(removeDownload).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(removeDownload).toHaveBeenCalledExactlyOnceWith('Emma.epub'))
})

it('removes only the file of a library book, so the page stays without Read', async () => {
  const book = { document: 'emma', title: 'Emma', author: 'Jane Austen', status: 'reading', percentage: 0.5, timestamp: 1 }
  render(<Book session={session} id="emma" book={book} books={[book]} onChange={vi.fn()} />)
  await screen.findByRole('button', { name: 'Read Emma.epub' })
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
  fireEvent.click(await screen.findByText('Remove from phone'))
  expect(screen.getByRole('dialog').textContent).toContain('It stays in your library')
  expect(removeDownload).not.toHaveBeenCalled()
  downloads.mockResolvedValueOnce([{ name: 'Emma.epub', meta: { title: 'Emma', author: 'Jane Austen' } }]).mockResolvedValue([])
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Read Emma.epub' })).toBeNull())
  expect(removeDownload).toHaveBeenCalledExactlyOnceWith('Emma.epub')
  expect(api.removeBook).not.toHaveBeenCalled()
  expect(screen.getByRole('heading', { name: 'Emma' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
  await waitFor(() => expect(screen.queryByText('Remove from phone')).toBeNull())
})

it('removes every copy when there are two and Read cannot choose one', async () => {
  const meta = { title: 'Emma', author: 'Jane Austen' }
  downloads.mockResolvedValue([{ name: 'Emma.epub', meta }, { name: 'Emma (2).epub', meta }])
  const book = { document: 'emma', ...meta, status: 'reading', percentage: 0.5, timestamp: 1 }
  render(<Book session={session} id="emma" book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: 'More' }))
  fireEvent.click(await screen.findByText('Remove from phone'))
  expect(screen.queryByRole('button', { name: /^Read / })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(removeDownload.mock.calls).toEqual([['Emma.epub'], ['Emma (2).epub']]))
})

const askToRemove = async (book, from = 'phone') => {
  render(<Book session={session} id={book.document} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: 'More' }))
  fireEvent.click(await screen.findByText(`Remove from ${from}`))
}
const emma = { document: 'emma', title: 'Emma', author: 'Jane Austen', status: 'reading', percentage: 0.5, timestamp: 1 }

it('names the computer and the folder the file is deleted from on desktop', async () => {
  const phone = navigator.userAgent
  Object.defineProperty(navigator, 'userAgent', { value: 'Macintosh', configurable: true })
  try {
    await askToRemove(emma, 'computer')
    expect(screen.getByRole('dialog').textContent).toContain('from this computer?')
    expect(screen.getByRole('dialog').textContent).toContain('deleted from the folder Books/CrossPoint Sync')
  } finally {
    Object.defineProperty(navigator, 'userAgent', { value: phone, configurable: true })
  }
})

it.each([['the files', downloads], ["Send's files", listImports]])('says so and removes nothing when %s cannot be listed', async (_, list) => {
  await askToRemove(emma)
  list.mockRejectedValueOnce(new Error('Folder unavailable'))
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
  expect(await screen.findByText('Folder unavailable')).toBeTruthy()
  expect(removeDownload).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(removeDownload).toHaveBeenCalledExactlyOnceWith('Emma.epub'))
})

it('removes the copy in Send of a file that has another name than the book', async () => {
  downloads.mockResolvedValue([{ name: 'scan.epub', size: 9, meta: { title: 'Emma', document: 'emma' } }])
  listImports.mockResolvedValueOnce([]).mockResolvedValue([{ id: '1', name: 'scan.epub', size: 9 }, { id: '2', name: 'other.epub', size: 9 }])
  await askToRemove(emma)
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(removeDownload).toHaveBeenCalledExactlyOnceWith('scan.epub'))
  expect(removeImport).toHaveBeenCalledExactlyOnceWith('1')
  listImports.mockResolvedValue([])
})

it('takes Read away when the file is gone although removing it failed', async () => {
  await askToRemove(emma)
  expect(await screen.findByRole('button', { name: 'Read Emma.epub', hidden: true })).toBeTruthy()
  removeDownload.mockImplementationOnce(async () => { downloads.mockResolvedValue([]); throw new Error('Index not saved') })
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
  expect(await screen.findByText('Index not saved')).toBeTruthy()
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Read Emma.epub', hidden: true })).toBeNull())
})

it('offers only Remove from library for a file that was never read', async () => {
  render(<Book session={session} id={id} books={[]} onChange={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: 'More' }))
  expect(screen.getByText('Remove from library')).toBeTruthy()
  expect(screen.queryByText('Remove from phone')).toBeNull()
})

it('shows how far a file was read without a connection', async () => {
  localStorage.setItem(`reader/${id}`, JSON.stringify({ progress: '/', percentage: 0.4, pending: true }))
  render(<Book session={session} id={id} books={[]} onChange={vi.fn()} />)
  expect(await screen.findByText('40%')).toBeTruthy()
})

it('says so when neither the account nor this phone has the book', async () => {
  render(<Book session={session} id="gone" books={[]} onChange={vi.fn()} />)
  expect(await screen.findByText('Book not found.')).toBeTruthy()
})
