// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

vi.hoisted(() => {
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
vi.mock('@tauri-apps/api/core', async (original) => ({ ...await original(), invoke: (await import('./nativeSheet.testing.js')).invoke }))
vi.mock('./api.js', () => ({ isApp: true, api: { crossPaperEpub: vi.fn(), cover: async () => ({ url: null }) }, cached: { books: vi.fn() } }))
vi.mock('./tabbar.js', () => ({ useSheet() {}, useNativeBack() {}, useNativeButton() {} }))
vi.mock('./catalogs.js', () => ({ copyToPhone: vi.fn(), downloads: vi.fn(async () => []), epubCover: vi.fn(async () => null), epubDetails: vi.fn(async () => null), getDownloadGeneration: vi.fn(() => 0), plannedDownloadName: vi.fn(async name => name), rememberReaderConnection: vi.fn(), removeDownload: vi.fn(), sendBook: vi.fn() }))
vi.mock('./bookSync.js', async (original) => ({ ...await original(), syncBooks: vi.fn(async () => ({ sent: [], failed: [] })) }))
vi.mock('./device.js', async (original) => ({
  ...await original(),
  connect: vi.fn(), folders: vi.fn(), listFiles: vi.fn(), deleteFiles: vi.fn(), renameFile: vi.fn(), makeFolder: vi.fn(),
  loadDevicePrefs: vi.fn(() => ({ host: 'reader.local', folder: '/', optimize: false, quality: 85, syncBooks: false, syncCrossPaper: false })),
  saveDevicePrefs: vi.fn(),
}))
vi.mock('./ReadBook.jsx', async (original) => ({ ...await original(), preloadReader() {}, ReaderSheet: ({ file }) => <p>Reading {file.name}</p> }))
vi.mock('./CrossPaper.jsx', async (original) => ({ ...await original(), sendEdition: vi.fn() }))
import Send, { SendingOptions, progressLabel } from './Send.jsx'
import { connect, folders, listFiles, deleteFiles, renameFile, makeFolder, loadDevicePrefs, saveDevicePrefs } from './device.js'
import { syncBooks } from './bookSync.js'
import { sendEdition } from './CrossPaper.jsx'
import { api, cached } from './api.js'
import { copyToPhone, downloads, epubCover, epubDetails, plannedDownloadName, rememberReaderConnection, removeDownload, sendBook } from './catalogs.js'
import * as importQueue from './importQueue.js'
import { fire, setNative, sheet } from './nativeSheet.testing.js'

beforeEach(() => {
  vi.resetAllMocks()
  connect.mockResolvedValue({ base: 'http://192.0.2.1', status: { device: 'X3', version: 'test' } })
  folders.mockResolvedValue([])
  listFiles.mockResolvedValue([{ name: 'book.epub', isDirectory: false, size: 1024 }])
  deleteFiles.mockResolvedValue(undefined)
  renameFile.mockResolvedValue(undefined)
  makeFolder.mockResolvedValue(undefined)
  epubDetails.mockResolvedValue(null)
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

it.each([
  [-1, '1 KB'], [0, '1 KB'], [1536, '2 KB'],
  [1048063, '1023 KB'], [1048064, '1.0 MB'],
  [1048570, '1.0 MB'], [1048575, '1.0 MB'], [1048576, '1.0 MB'],
  [1073689395, '1023.9 MB'], [1073689396, '1.0 GB'],
  [1073741000, '1.0 GB'], [1073741823, '1.0 GB'],
  [1073741824, '1.0 GB'], [2 * 1024 ** 3, '2.0 GB'],
  [1024 ** 4, '1024.0 GB'],
])('formats %s bytes of download progress as %s', (bytes, expected) => {
  expect(progressLabel({ stage: 'downloading', done: bytes, total: 0 })).toBe(`Downloading ${expected}`)
})

// The sending options are in Settings; Send picks up what they saved when it opens.
const keepPrefs = () => saveDevicePrefs.mockImplementation(p => { loadDevicePrefs.mockReturnValue(p) })

it('keeps CrossPaper sync dependent on book sync and a signed-in account', async () => {
  render(<SendingOptions session={{ username: 'reader', server: 'https://example.test' }} />)
  const books = screen.getByRole('switch', { name: 'Sync books' })
  expect(books.getAttribute('aria-checked')).toBe('false')
  expect(screen.queryByRole('switch', { name: 'Sync CrossPaper' })).toBeNull()
  fireEvent.click(books)
  const paper = screen.getByRole('switch', { name: 'Sync CrossPaper' })
  expect(screen.getByText(/articles added later won.t update it/)).toBeTruthy()
  fireEvent.click(paper)
  expect(saveDevicePrefs).toHaveBeenLastCalledWith(expect.objectContaining({ syncBooks: true, syncCrossPaper: true }))
  fireEvent.click(books)
  expect(screen.queryByRole('switch', { name: 'Sync CrossPaper' })).toBeNull()
  expect(saveDevicePrefs).toHaveBeenLastCalledWith(expect.objectContaining({ syncBooks: false, syncCrossPaper: false }))
})

it('syncs after enabling book sync on an already connected reader', async () => {
  const session = { username: 'reader', server: 'https://example.test' }
  keepPrefs()
  const before = render(<Send session={session} />)
  await screen.findByText('CrossPoint X3')
  expect(syncBooks).not.toHaveBeenCalled()
  before.unmount()
  const options = render(<SendingOptions session={session} />)
  fireEvent.click(screen.getByRole('switch', { name: 'Sync books' }))
  options.unmount()
  render(<Send session={session} />)
  await waitFor(() => expect(syncBooks).toHaveBeenCalledTimes(1))
  expect(rememberReaderConnection).toHaveBeenCalledWith(expect.objectContaining({ host: 'reader.local' }), { base: 'http://192.0.2.1', status: expect.any(Object) })
  expect(syncBooks).toHaveBeenCalledWith(expect.objectContaining({ base: 'http://192.0.2.1', session }))
})

it('records an automatically sent download only once', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', optimize: false, quality: 85, syncBooks: true, syncCrossPaper: false })
  render(<Send />)
  await waitFor(() => expect(syncBooks).toHaveBeenCalledTimes(1))
  const progress = vi.fn()
  await syncBooks.mock.calls[0][0].sendBook('book.epub', { host: 'reader.local' }, progress)
  expect(sendBook).toHaveBeenCalledWith('book.epub', { host: 'reader.local' }, progress, undefined, false, { base: 'http://192.0.2.1', status: expect.objectContaining({ device: 'X3' }) })
})

it('clears an app-queued CrossPaper edition after automatic delivery', async () => {
  const session = { username: 'reader', server: 'https://example.test' }
  const name = 'CrossPaper Dec 18 2026.epub'
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', optimize: false, quality: 85, syncBooks: true, syncCrossPaper: true })
  syncBooks.mockResolvedValueOnce({ sent: [name], failed: [], crossPaperSatisfied: name })
  const clear = vi.spyOn(importQueue, 'clearQueuedCrossPaper').mockResolvedValue(1)
  render(<Send session={session} />)
  await waitFor(() => expect(clear).toHaveBeenCalledExactlyOnceWith(session, name))
})

it('waits for an accepted sync transfer before starting a scan after remount', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', optimize: false, quality: 85, syncBooks: true, syncCrossPaper: false })
  let finish
  syncBooks.mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValue({ sent: [], failed: [] })
  const view = render(<Send />)
  await waitFor(() => expect(syncBooks).toHaveBeenCalledTimes(1))
  view.unmount()
  render(<Send />)
  await screen.findByText(/CrossPoint X3/)
  expect(syncBooks).toHaveBeenCalledTimes(1)
  finish({ sent: ['First.epub'], failed: [] })
  await waitFor(() => expect(syncBooks).toHaveBeenCalledTimes(2))
})

it('restarts sync with current transfer preferences after they change', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', optimize: false, quality: 85, syncBooks: true, syncCrossPaper: false })
  keepPrefs()
  const before = render(<Send />)
  await waitFor(() => expect(syncBooks).toHaveBeenCalledTimes(1))
  before.unmount()
  const options = render(<SendingOptions />)
  fireEvent.click(screen.getByRole('switch', { name: 'Rename from book metadata' }))
  options.unmount()
  render(<Send />)
  await waitFor(() => expect(syncBooks).toHaveBeenCalledTimes(2))
  expect(syncBooks.mock.calls[1][0].prefs.renameFromMetadata).toBe(true)
})

it('does not scan an old reader with a newly entered reader address', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', optimize: false, quality: 85, syncBooks: true, syncCrossPaper: false })
  render(<Send />)
  await waitFor(() => expect(syncBooks).toHaveBeenCalledTimes(1))
  syncBooks.mockClear()
  connect.mockImplementation(() => new Promise(() => {}))
  fireEvent.click(screen.getByRole('button', { name: 'reader.local' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Reader address' }), { target: { value: 'other.local' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
  await waitFor(() => expect(saveDevicePrefs).toHaveBeenLastCalledWith(expect.objectContaining({ host: 'other.local' })))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(syncBooks).not.toHaveBeenCalled()
})

it('includes hidden SD folders in the book sync listing', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/.Books', optimize: false, quality: 85, syncBooks: true, syncCrossPaper: false })
  render(<Send />)
  await waitFor(() => expect(syncBooks).toHaveBeenCalledTimes(1))
  await syncBooks.mock.calls[0][0].listFiles('http://192.0.2.1', '/')
  expect(listFiles).toHaveBeenCalledWith('http://192.0.2.1', '/', true)
})

it('syncs saved book preferences after a failed connection is retried', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/Books', optimize: false, quality: 85, syncBooks: true, syncCrossPaper: false })
  connect.mockRejectedValueOnce(new Error('offline'))
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(syncBooks).toHaveBeenCalledTimes(1))
  expect(syncBooks).toHaveBeenCalledWith(expect.objectContaining({ prefs: expect.objectContaining({ folder: '/Books', syncBooks: true }) }))
})

it('does not offer CrossPaper sync to a guest', () => {
  render(<SendingOptions />)
  fireEvent.click(screen.getByRole('switch', { name: 'Sync books' }))
  expect(screen.queryByRole('switch', { name: 'Sync CrossPaper' })).toBeNull()
})

it('confirms deletion in the app even when WebView confirm returns false, then refreshes the list', async () => {
  const nativeConfirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  render(<Send view="reader" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Delete book.epub' }))
  const dialog = screen.getByRole('dialog', { name: 'Delete book.epub?' })
  expect(deleteFiles).not.toHaveBeenCalled()
  listFiles.mockResolvedValue([])
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete', exact: true }))
  await screen.findByText('This folder is empty')
  expect(deleteFiles).toHaveBeenCalledExactlyOnceWith('http://192.0.2.1', ['/book.epub'])
  expect(nativeConfirm).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('renames a nested Unicode path in the app when native prompt returns null', async () => {
  const nativePrompt = vi.spyOn(window, 'prompt').mockReturnValue(null)
  listFiles.mockImplementation(async (_, path) => path === '/'
    ? [{ name: 'Books', isDirectory: true }]
    : [{ name: 'Été & notes.epub', isDirectory: false, size: 1024 }])
  render(<Send view="reader" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Books', exact: true }))
  fireEvent.click(await screen.findByRole('button', { name: 'Rename Été & notes.epub' }))
  const dialog = screen.getByRole('dialog', { name: 'Rename Été & notes.epub' })
  const input = within(dialog).getByRole('textbox', { name: 'New name' })
  expect(input.value).toBe('Été & notes.epub')
  expect(renameFile).not.toHaveBeenCalled()
  fireEvent.change(input, { target: { value: '  여름 & notes.epub  ' } })
  listFiles.mockResolvedValue([{ name: '여름 & notes.epub', isDirectory: false, size: 1024 }])
  fireEvent.submit(input.closest('form'))
  await screen.findByRole('button', { name: 'Rename 여름 & notes.epub' })
  expect(renameFile).toHaveBeenCalledExactlyOnceWith('http://192.0.2.1', '/Books/Été & notes.epub', '여름 & notes.epub')
  expect(nativePrompt).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('does not rename on cancellation, closing, or an empty or unchanged name', async () => {
  render(<Send view="reader" />)
  for (const action of ['Cancel', 'Close']) {
    fireEvent.click(await screen.findByRole('button', { name: 'Rename book.epub' }))
    const dialog = screen.getByRole('dialog')
    const input = within(dialog).getByRole('textbox', { name: 'New name' })
    const submit = within(dialog).getByRole('button', { name: 'Rename', exact: true })
    for (const value of ['book.epub', ' book.epub ', '   ']) {
      fireEvent.change(input, { target: { value } })
      expect(submit.disabled).toBe(true)
      fireEvent.submit(input.closest('form'))
    }
    fireEvent.change(input, { target: { value: 'changed.epub' } })
    fireEvent.click(within(dialog).getByRole('button', { name: action }))
    expect(screen.queryByRole('dialog')).toBeNull()
  }
  expect(renameFile).not.toHaveBeenCalled()
})

it('blocks duplicate renames and dismissal while a rename is pending', async () => {
  let finish
  renameFile.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  render(<Send view="reader" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Rename book.epub' }))
  const dialog = screen.getByRole('dialog')
  const input = within(dialog).getByRole('textbox', { name: 'New name' })
  fireEvent.change(input, { target: { value: 'renamed.epub' } })
  const submit = within(dialog).getByRole('button', { name: 'Rename', exact: true })
  fireEvent.click(submit)
  fireEvent.click(submit)
  fireEvent.submit(input.closest('form'))
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
  expect(renameFile).toHaveBeenCalledExactlyOnceWith('http://192.0.2.1', '/book.epub', 'renamed.epub')
  expect(screen.getByRole('dialog')).toBe(dialog)
  expect(input.disabled).toBe(true)
  expect(submit.disabled).toBe(true)
  expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
  expect(screen.getByRole('button', { name: 'Rename book.epub' }).disabled).toBe(true)
  expect(screen.getByRole('button', { name: 'Delete book.epub' }).disabled).toBe(true)
  finish()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('retains the new name on failure and refreshes the list after a successful retry', async () => {
  listFiles.mockResolvedValue([{ name: 'Books', isDirectory: true }])
  renameFile.mockRejectedValueOnce(new Error('Destination already exists'))
  render(<Send view="reader" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Rename Books' }))
  const dialog = screen.getByRole('dialog')
  const input = within(dialog).getByRole('textbox', { name: 'New name' })
  fireEvent.change(input, { target: { value: 'Reading' } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Rename', exact: true }))
  expect((await within(dialog).findByRole('alert')).textContent).toBe('Destination already exists')
  expect(input.value).toBe('Reading')
  expect(listFiles).toHaveBeenCalledTimes(1)
  listFiles.mockResolvedValue([{ name: 'Reading', isDirectory: true }])
  fireEvent.click(within(dialog).getByRole('button', { name: 'Rename', exact: true }))
  await screen.findByRole('button', { name: 'Rename Reading' })
  expect(renameFile).toHaveBeenCalledTimes(2)
  expect(renameFile).toHaveBeenNthCalledWith(2, 'http://192.0.2.1', '/Books', 'Reading')
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('does not delete when confirmation is cancelled or closed', async () => {
  render(<Send view="reader" />)
  for (const action of ['Cancel', 'Close']) {
    fireEvent.click(await screen.findByRole('button', { name: 'Delete book.epub' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: action }))
    expect(screen.queryByRole('dialog')).toBeNull()
  }
  expect(deleteFiles).not.toHaveBeenCalled()
})

it('deletes the selected nested path and prevents repeated requests while pending', async () => {
  listFiles.mockImplementation(async (_, path) => path === '/'
    ? [{ name: 'Books', isDirectory: true }]
    : [{ name: 'Été & notes.epub', isDirectory: false, size: 1024 }])
  let finish
  deleteFiles.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  render(<Send view="reader" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Books', exact: true }))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Été & notes.epub' }))
  const dialog = screen.getByRole('dialog')
  const confirmDelete = within(dialog).getByRole('button', { name: 'Delete', exact: true })
  expect(deleteFiles).not.toHaveBeenCalled()
  fireEvent.click(confirmDelete)
  fireEvent.click(confirmDelete)
  fireEvent.click(screen.getByRole('button', { name: 'Delete Été & notes.epub' }))
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
  expect(screen.getByRole('dialog')).toBe(dialog)
  expect(deleteFiles).toHaveBeenCalledExactlyOnceWith('http://192.0.2.1', ['/Books/Été & notes.epub'])
  expect(screen.getByRole('button', { name: 'Deleting…' }).disabled).toBe(true)
  expect(screen.getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
  listFiles.mockResolvedValue([])
  finish()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('keeps a failed deletion visible with the server error and allows retry', async () => {
  listFiles.mockResolvedValue([{ name: 'Books', isDirectory: true }])
  deleteFiles.mockRejectedValueOnce(new Error('Books (folder not empty)'))
  render(<Send view="reader" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Books' }))
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByText(/folder must be empty/)).toBeTruthy()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete', exact: true }))
  expect((await within(dialog).findByRole('alert')).textContent).toBe('Books (folder not empty)')
  expect(listFiles).toHaveBeenCalledTimes(1)
  listFiles.mockResolvedValue([])
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete', exact: true }))
  await screen.findByText('This folder is empty')
  expect(deleteFiles).toHaveBeenCalledTimes(2)
  expect(deleteFiles).toHaveBeenNthCalledWith(1, 'http://192.0.2.1', ['/Books'])
  expect(deleteFiles).toHaveBeenNthCalledWith(2, 'http://192.0.2.1', ['/Books'])
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('creates a Unicode folder in the selected directory and refreshes the list', async () => {
  const nativePrompt = vi.spyOn(window, 'prompt').mockReturnValue(null)
  listFiles.mockImplementation(async (_, path) => path === '/' ? [{ name: 'Books', isDirectory: true }] : [])
  makeFolder.mockRejectedValueOnce(new Error('Create failed'))
  render(<Send view="reader" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Books', exact: true }))
  await screen.findByText('This folder is empty')
  fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
  const dialog = screen.getByRole('dialog', { name: 'New folder' })
  const input = within(dialog).getByRole('textbox', { name: 'Folder name' })
  const submit = within(dialog).getByRole('button', { name: 'Create folder' })
  expect(submit.disabled).toBe(true)
  fireEvent.change(input, { target: { value: '  여름 & notes  ' } })
  expect(makeFolder).not.toHaveBeenCalled()
  fireEvent.click(submit)
  expect((await within(dialog).findByRole('alert')).textContent).toBe('Create failed')
  expect(input.value).toBe('  여름 & notes  ')
  listFiles.mockResolvedValue([{ name: '여름 & notes', isDirectory: true }])
  fireEvent.click(submit)
  await screen.findByRole('button', { name: '여름 & notes', exact: true })
  expect(makeFolder).toHaveBeenNthCalledWith(1, 'http://192.0.2.1', '/Books', '여름 & notes')
  expect(makeFolder).toHaveBeenNthCalledWith(2, 'http://192.0.2.1', '/Books', '여름 & notes')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(nativePrompt).not.toHaveBeenCalled()
})

it('does not create a folder for blank input or when cancelled or closed', async () => {
  render(<Send view="reader" />)
  await screen.findByRole('button', { name: 'New folder' })
  for (const dismiss of ['Cancel', 'Close']) {
    fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
    const dialog = screen.getByRole('dialog')
    const input = within(dialog).getByRole('textbox')
    fireEvent.change(input, { target: { value: '  ' } })
    fireEvent.submit(input.closest('form'))
    fireEvent.change(input, { target: { value: 'Uncreated folder' } })
    fireEvent.click(within(dialog).getByRole('button', { name: dismiss }))
    expect(screen.queryByRole('dialog')).toBeNull()
  }
  expect(makeFolder).not.toHaveBeenCalled()
})

it.each(['Delete first.epub', 'Rename first.epub', 'New folder'])('locks reader controls while %s is open', async (action) => {
  listFiles.mockResolvedValue([
    { name: 'first.epub', isDirectory: false, size: 1024 },
    { name: 'second.epub', isDirectory: false, size: 1024 },
    { name: 'Books', isDirectory: true },
  ])
  render(<Send view="reader" />)
  const firstDelete = await screen.findByRole('button', { name: 'Delete first.epub' })
  const trigger = screen.getByRole('button', { name: action })
  trigger.focus()
  fireEvent.click(trigger)
  const dialog = screen.getByRole('dialog')
  expect(dialog.contains(document.activeElement)).toBe(true)
  const originalTitle = dialog.getAttribute('aria-label')
  for (const name of ['Delete first.epub', 'Delete second.epub', 'Rename second.epub', 'New folder', 'SD card', 'Books']) {
    const button = screen.getByRole('button', { name, exact: true })
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
  }
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  expect(dialog.getAttribute('aria-label')).toBe(originalTitle)
  expect(deleteFiles).not.toHaveBeenCalled()
  expect(renameFile).not.toHaveBeenCalled()
  expect(makeFolder).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(firstDelete.disabled).toBe(false)
  expect(document.activeElement).toBe(trigger)

  if (action === 'Delete first.epub') {
    fireEvent.click(firstDelete)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete', exact: true }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(deleteFiles).toHaveBeenCalledExactlyOnceWith('http://192.0.2.1', ['/first.epub'])
  }
})

it.each(['Rename', 'Delete'])('keeps %s failures inside the dialog and clears them on cancellation', async (action) => {
  const operation = action === 'Rename' ? renameFile : deleteFiles
  operation.mockRejectedValueOnce(new Error(`${action} failed`))
  render(<Send view="reader" />)
  fireEvent.click(await screen.findByRole('button', { name: `${action} book.epub` }))
  const dialog = screen.getByRole('dialog')
  if (action === 'Rename') fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'renamed.epub' } })
  fireEvent.click(within(dialog).getByRole('button', { name: action, exact: true }))
  expect((await within(dialog).findByRole('alert')).textContent).toBe(`${action} failed`)
  expect(screen.getAllByText(`${action} failed`)).toHaveLength(1)
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByText(`${action} failed`)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: `${action} book.epub` }))
  expect(within(screen.getByRole('dialog')).queryByRole('alert')).toBeNull()
  expect(operation).toHaveBeenCalledTimes(1)
})

it.each(['Rename', 'Delete'])('keeps a post-%s listing failure separate from the successful operation', async (action) => {
  render(<Send view="reader" />)
  fireEvent.click(await screen.findByRole('button', { name: `${action} book.epub` }))
  const dialog = screen.getByRole('dialog')
  if (action === 'Rename') fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'renamed.epub' } })
  listFiles.mockRejectedValueOnce(new Error('Could not refresh file list'))
  fireEvent.click(within(dialog).getByRole('button', { name: action, exact: true }))
  await screen.findByText('Could not refresh file list')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(action === 'Rename' ? renameFile : deleteFiles).toHaveBeenCalledTimes(1)
  // A new operation must not inherit or clear an unrelated listing error.
  fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
  expect(within(screen.getByRole('dialog')).queryByRole('alert')).toBeNull()
  expect(screen.getByText('Could not refresh file list')).toBeTruthy()
})

it('sends today\'s CrossPaper from Reader', async () => {
  const file = new File(['x'], 'CrossPaper.epub')
  api.crossPaperEpub.mockResolvedValue(file)
  render(<Send view="reader" session={{ server: 'https://sync.example', username: 'maya' }} />)
  fireEvent.click(screen.getByRole('button', { name: "Send today's CrossPaper" }))
  await waitFor(() => expect(sendEdition).toHaveBeenCalledWith(expect.objectContaining({ username: 'maya' }), file))
})

it('shows new books in the list on the Reader tab after a sync and after sending CrossPaper', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', optimize: false, quality: 85, syncBooks: true, syncCrossPaper: false })
  const onCard = [{ name: 'Old.epub', isDirectory: false, size: 1 }]
  listFiles.mockImplementation(async () => [...onCard])
  let finish
  syncBooks.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  render(<Send view="reader" session={{ server: 'https://sync.example', username: 'maya' }} />)
  await screen.findByText('Old.epub')
  onCard.push({ name: 'Synced.epub', isDirectory: false, size: 1 })
  await act(async () => finish({ sent: ['Synced.epub'], failed: [] }))
  expect(await screen.findByText('Synced.epub')).toBeTruthy()
  sendEdition.mockImplementationOnce(async () => { onCard.push({ name: 'CrossPaper.epub', isDirectory: false, size: 1 }) })
  fireEvent.click(screen.getByRole('button', { name: "Send today's CrossPaper" }))
  expect(await screen.findByText('CrossPaper.epub')).toBeTruthy()
})

const twoDownloads = () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', syncBooks: false })
  downloads.mockResolvedValue([{ name: 'Dubliners.epub', size: 3000 }, { name: 'Emma.epub', size: 4000 }])
  plannedDownloadName.mockImplementation(async name => name)
  epubCover.mockImplementation(async file => file.name === 'Emma.epub' ? 'blob:emma' : null)
}

it('marks a download that is already on the reader and offers to send only the other', async () => {
  twoDownloads()
  listFiles.mockResolvedValue([{ name: 'Dubliners.epub', isDirectory: false, size: 3000 }])
  render(<Send />)
  await screen.findByText('On your reader')
  expect(screen.getAllByRole('button', { name: 'Send' })).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(sendBook).toHaveBeenCalledWith('Emma.epub', expect.any(Object), expect.any(Function))
})

it('keeps Send for every download when the reader cannot be checked', async () => {
  twoDownloads()
  listFiles.mockRejectedValue(new Error('unavailable'))
  render(<Send />)
  await waitFor(() => expect(listFiles).toHaveBeenCalled())
  expect(screen.getAllByRole('button', { name: 'Send' })).toHaveLength(2)
  expect(screen.queryByText('On your reader')).toBeNull()
})

it('reads and deletes a download from its menu', async () => {
  twoDownloads()
  listFiles.mockResolvedValue([])
  removeDownload.mockResolvedValue(undefined)
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'More for Dubliners' }))
  expect(screen.getAllByRole('menuitem').map(item => item.textContent.trim())).toEqual(['Read', 'Remove'])
  downloads.mockResolvedValue([{ name: 'Emma.epub', size: 4000 }])
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }))
  expect(removeDownload).toHaveBeenCalledExactlyOnceWith('Dubliners.epub')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'More for Dubliners' })).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'More for Emma' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Read' }))
  expect(await screen.findByText('Reading Emma.epub')).toBeTruthy()
})

it('shows the cover inside a download, and its title where it has none', async () => {
  twoDownloads()
  listFiles.mockResolvedValue([])
  const { container } = render(<Send />)
  await waitFor(() => expect(container.querySelector('img[src="blob:emma"]')).toBeTruthy())
  expect(container.querySelectorAll('img')).toHaveLength(1)
  expect(screen.getAllByText('Dubliners')).toHaveLength(2) // the title page and the row
})

it('opens the menu of a download as a system menu at its button on iPhone', async () => {
  twoDownloads()
  listFiles.mockResolvedValue([])
  setNative(true)
  try {
    render(<Send />)
    fireEvent.click(await screen.findByRole('button', { name: 'More for Emma' }))
    await waitFor(() => expect(sheet()).toMatchObject({
      anchor: { x: 0, y: 0, width: 0, height: 0 },
      rows: [{ id: 'read', label: 'Read', sfSymbol: 'book' }, { id: 'remove', label: 'Remove', sfSymbol: 'trash', destructive: true }],
    }))
    expect(screen.queryByRole('menu')).toBeNull()
    fire('onRow', 'read')
    expect(await screen.findByText('Reading Emma.epub')).toBeTruthy()
  } finally { setNative(false) }
})

it('lists the books in every folder of the reader, with title and author from the library, and again after sending', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', syncBooks: false })
  plannedDownloadName.mockImplementation(async name => name)
  downloads.mockResolvedValue([{ name: 'New.epub', size: 4000 }])
  cached.books.mockReturnValue([{ document: 'x', filename: 'pg2814.epub', title: 'Dubliners', author: 'James Joyce' }])
  const card = { '/': [{ name: 'Books', isDirectory: true }], '/Books': [{ name: 'Joyce', isDirectory: true }], '/Books/Joyce': [{ name: 'pg2814.epub', size: 3000 }] }
  listFiles.mockImplementation(async (_, path) => card[path])
  sendBook.mockImplementation(async name => { card['/'].push({ name, size: 4000 }); return { name } })
  render(<Send session={{ server: 'https://sync.example', username: 'maya' }} />)
  expect(await screen.findByText('/Books/Joyce')).toBeTruthy()
  expect(screen.getByText('3 KB')).toBeTruthy()
  fireEvent.click(await screen.findByRole('button', { name: 'Send' }))
  expect(await screen.findByText('On your phone')).toBeTruthy()
})

it('says when the reader has no books, and when they cannot be loaded', async () => {
  listFiles.mockResolvedValue([])
  const view = render(<Send />)
  expect(await screen.findByText('No books on your reader yet')).toBeTruthy()
  view.unmount()
  listFiles.mockRejectedValue(new Error('unavailable'))
  render(<Send />)
  expect((await screen.findByRole('alert')).textContent).toBe("Couldn't load the books on your reader.")
})

it('removes a book from the reader after a confirmation, and offers to send the download again', async () => {
  twoDownloads()
  let onCard = [{ name: 'Dubliners.epub', size: 3000 }]
  listFiles.mockImplementation(async (_, path) => path === '/' ? [{ name: 'Books', isDirectory: true }] : onCard)
  deleteFiles.mockRejectedValueOnce(new Error('Reader is busy')).mockImplementationOnce(async () => { onCard = [] })
  render(<Send />)
  await screen.findByText('On your reader')
  const menus = () => screen.getAllByRole('button', { name: 'More for Dubliners' }) // on the phone, on the reader
  fireEvent.click(menus()[1])
  expect(screen.getAllByRole('menuitem').map(item => item.textContent.trim())).toEqual(['Read', 'Remove']) // it is on the phone
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }))
  expect(deleteFiles).not.toHaveBeenCalled()
  const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' })
  fireEvent.click(confirm)
  await screen.findByText('Reader is busy')
  expect(menus()).toHaveLength(2)
  fireEvent.click(confirm)
  expect(await screen.findByText('No books on your reader yet')).toBeTruthy()
  expect(deleteFiles).toHaveBeenLastCalledWith('http://192.0.2.1', ['/Books/Dubliners.epub'])
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Send' })).toHaveLength(2))
})

it('offers to send a book again that was sent and then removed from the reader, also when the reader is not checked again', async () => {
  twoDownloads()
  let onCard = []
  listFiles.mockImplementation(async () => onCard)
  sendBook.mockImplementation(async name => { onCard = [{ name, size: 3000 }]; return { name } })
  render(<Send />)
  await screen.findByText('No books on your reader yet')
  fireEvent.click(screen.getAllByRole('button', { name: 'Send' })[0])
  await screen.findByText('On your phone')
  expect(screen.getAllByRole('button', { name: 'Send' })).toHaveLength(1)
  listFiles.mockRejectedValue(new Error('unavailable'))
  fireEvent.click(screen.getAllByRole('button', { name: 'More for Dubliners' })[1])
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Send' })).toHaveLength(2))
})

it('does not take a deleted book in a hidden folder of the reader for the download', async () => {
  twoDownloads()
  listFiles.mockImplementation(async (_, path) => path === '/' ? [{ name: '.Trashes', isDirectory: true }] : [{ name: 'Dubliners.epub', size: 3000 }])
  render(<Send />)
  await screen.findByText('No books on your reader yet')
  expect(screen.getAllByRole('button', { name: 'Send' })).toHaveLength(2)
})

it('offers to copy a book again once its copy on the phone is removed', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', syncBooks: false })
  plannedDownloadName.mockImplementation(async name => name)
  downloads.mockResolvedValue([])
  epubCover.mockResolvedValue('blob:emma')
  removeDownload.mockImplementation(async () => { downloads.mockResolvedValue([]) })
  copyToPhone.mockImplementation(async () => {
    const copy = { name: 'Emma.epub', size: 4096, meta: { title: '' } }
    downloads.mockResolvedValue([copy])
    window.dispatchEvent(new Event('crosspoint-downloads-changed'))
    return copy
  })
  listFiles.mockResolvedValue([{ name: 'Emma.epub', size: 4096 }])
  const { container } = render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'More for Emma' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Copy to phone' }))
  await screen.findByText('On your phone')
  await waitFor(() => expect(container.querySelectorAll('img[src="blob:emma"]')).toHaveLength(2))
  fireEvent.click(screen.getAllByRole('button', { name: 'More for Emma' })[0])
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }))
  await waitFor(() => expect(screen.queryByText('On your phone')).toBeNull())
  await waitFor(() => expect(container.querySelector('img[src="blob:emma"]')).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'More for Emma' }))
  expect(screen.getByRole('menuitem', { name: 'Copy to phone' })).toBeTruthy()
})

it('keeps showing a copied book as on the phone when the books here cannot be listed again', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', syncBooks: false })
  plannedDownloadName.mockImplementation(async name => name)
  downloads.mockResolvedValue([])
  listFiles.mockResolvedValue([{ name: 'Emma.epub', size: 4096 }])
  copyToPhone.mockImplementation(async () => {
    downloads.mockRejectedValue(new Error('unavailable'))
    return { name: 'Emma.epub', size: 4096, meta: { title: '' } }
  })
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'More for Emma' }))
  const before = listFiles.mock.calls.length
  fireEvent.click(screen.getByRole('menuitem', { name: 'Copy to phone' }))
  await screen.findByText('On your phone')
  await waitFor(() => expect(listFiles.mock.calls.length).toBeGreaterThan(before))
  await act(() => new Promise(resolve => setTimeout(resolve, 20)))
  expect(screen.getByText('On your phone')).toBeTruthy()
})

it('removes a book whose list was refreshed while the confirmation was open', async () => {
  twoDownloads()
  const onCard = [{ name: 'Dubliners.epub', size: 3000 }]
  listFiles.mockImplementation(async () => [...onCard])
  sendBook.mockImplementation(async name => { onCard.push({ name, size: 4000 }); return { name } })
  deleteFiles.mockImplementationOnce(async () => { listFiles.mockRejectedValue(new Error('unavailable')) })
  render(<Send />)
  await screen.findByText('On your reader')
  fireEvent.click(screen.getAllByRole('button', { name: 'More for Dubliners' })[1])
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }))
  fireEvent.click(screen.getByRole('button', { name: 'Send', hidden: true }))
  await waitFor(() => expect(screen.getAllByText('On your phone')).toHaveLength(2))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(screen.getAllByText('On your phone')).toHaveLength(1))
})

it('shows a book as on the phone when the list was refreshed while it waited to be copied', async () => {
  twoDownloads()
  const onCard = [{ name: 'Persuasion.epub', size: 5000 }]
  listFiles.mockImplementation(async () => [...onCard])
  let refresh
  sendBook.mockImplementation(async name => {
    onCard.push({ name, size: 3000 })
    listFiles.mockImplementationOnce(() => new Promise(resolve => { refresh = () => resolve([...onCard]) }))
    return { name }
  })
  copyToPhone.mockImplementation(async () => {
    listFiles.mockRejectedValue(new Error('unavailable'))
    return { name: 'Persuasion.epub', size: 5000, meta: { title: '' } }
  })
  render(<Send />)
  await screen.findByRole('button', { name: 'More for Persuasion' })
  fireEvent.click(screen.getAllByRole('button', { name: 'Send' })[0])
  await waitFor(() => expect(refresh).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: 'More for Persuasion' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Copy to phone' }))
  await act(async () => refresh())
  await waitFor(() => expect(screen.getAllByText('On your phone')).toHaveLength(2))
})

it('copies a book from the reader to the phone, and says so when that fails', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', syncBooks: false })
  plannedDownloadName.mockImplementation(async name => name)
  downloads.mockResolvedValue([])
  listFiles.mockImplementation(async (_, path) => path === '/' ? [{ name: 'Books', isDirectory: true }] : [{ name: 'Emma.epub', size: 4096 }, { name: 'Comic.xtc', size: 9 }])
  render(<Send />)
  const pick = async (book, action) => {
    fireEvent.click(await screen.findByRole('button', { name: `More for ${book}` }))
    fireEvent.click(screen.getByRole('menuitem', { name: action }))
  }
  fireEvent.click(await screen.findByRole('button', { name: 'More for Comic' }))
  expect(screen.queryByRole('menuitem', { name: 'Copy to phone' })).toBeNull() // the phone cannot open it
  fireEvent.click(screen.getByRole('button', { name: 'Close menu' }))
  copyToPhone.mockRejectedValueOnce('Connection lost')
  await pick('Emma', 'Copy to phone')
  expect(await screen.findByText(/Connection lost/)).toBeTruthy()
  let finish
  copyToPhone.mockImplementation((base, path, book, progress) => new Promise(resolve => { progress({ stage: 'downloading', done: 1024, total: 4096 }); finish = resolve }))
  await pick('Emma', 'Copy to phone')
  expect(await screen.findByText('Downloading 25%')).toBeTruthy()
  expect(copyToPhone).toHaveBeenLastCalledWith('http://192.0.2.1', '/Books/Emma.epub', null, expect.any(Function))
  downloads.mockResolvedValue([{ name: 'Emma.epub', size: 4096, meta: { title: '' } }])
  window.dispatchEvent(new Event('crosspoint-downloads-changed'))
  finish({ name: 'Emma.epub', size: 4096, meta: { title: '' } })
  expect(await screen.findByText('On your phone')).toBeTruthy()
  expect(await screen.findByText('Downloaded')).toBeTruthy()
})

it('takes title and author of a book on the reader from its copy on the phone, else from its file name', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', syncBooks: false })
  plannedDownloadName.mockImplementation(async name => name)
  downloads.mockResolvedValue([{ name: 'pg158.epub', size: 4000 }])
  epubDetails.mockImplementation(async file => file.name === 'pg158.epub' ? { title: 'Emma', author: 'Jane Austen' } : null)
  epubCover.mockResolvedValue('blob:emma')
  listFiles.mockResolvedValue([{ name: 'renamed.epub', size: 4000 }, { name: 'Walden - Henry Thoreau.epub', size: 5000 }])
  const { container } = render(<Send />)
  expect(await screen.findByRole('button', { name: 'More for Walden' })).toBeTruthy()
  expect(screen.getAllByText('Henry Thoreau')).toHaveLength(2) // the title page and the row
  await waitFor(() => expect(screen.getAllByText('Jane Austen')).toHaveLength(2)) // on the phone, on the reader
  expect(container.querySelectorAll('img[src="blob:emma"]')).toHaveLength(2)
})

it('reads a book on the reader from its copy on the phone, made first when there is none', async () => {
  loadDevicePrefs.mockReturnValue({ host: 'reader.local', folder: '/', syncBooks: false })
  plannedDownloadName.mockImplementation(async name => name)
  downloads.mockResolvedValue([{ name: 'pg158.epub', size: 4000 }])
  listFiles.mockResolvedValue([{ name: 'Emma.epub', size: 4000 }, { name: 'Walden.epub', size: 5000 }])
  const read = async (book) => {
    fireEvent.click(await screen.findByRole('button', { name: `More for ${book}` }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Read' }))
  }
  const view = render(<Send />)
  await read('Emma')
  expect(await screen.findByText('Reading pg158.epub')).toBeTruthy()
  expect(copyToPhone).not.toHaveBeenCalled()
  view.unmount()
  render(<Send />)
  copyToPhone.mockRejectedValueOnce('Connection lost').mockResolvedValueOnce({ name: 'Walden.epub', size: 5000, meta: { title: '' } })
  await read('Walden')
  await screen.findByText(/Connection lost/)
  expect(screen.queryByText(/^Reading/)).toBeNull()
  await read('Walden')
  expect(await screen.findByText('Reading Walden.epub')).toBeTruthy()
})

it('offers to send a download that is gone from the reader when the books here cannot be listed', async () => {
  twoDownloads()
  let onCard = [{ name: 'Dubliners.epub', size: 3000 }, { name: 'Walden.epub', size: 5000 }]
  listFiles.mockImplementation(async () => onCard)
  render(<Send />)
  await screen.findByText('On your reader')
  downloads.mockRejectedValue(new Error('unavailable'))
  onCard = [] // Dubliners was removed on the reader itself
  fireEvent.click(screen.getByRole('button', { name: 'More for Walden' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Send' })).toHaveLength(2))
})

it('does not bring back a removed download from a search that was still running', async () => {
  twoDownloads()
  listFiles.mockResolvedValue([{ name: 'Dubliners.epub', size: 3000 }])
  let finish
  plannedDownloadName.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(null) })) // for Emma
  removeDownload.mockImplementation(async () => { downloads.mockResolvedValue([{ name: 'Emma.epub', size: 4000 }]) })
  render(<Send />)
  await waitFor(() => expect(finish).toBeTypeOf('function'))
  fireEvent.click(await screen.findByRole('button', { name: 'More for Dubliners' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'More for Dubliners' })).toBeNull())
  await act(async () => finish())
  await screen.findByRole('button', { name: 'More for Dubliners' }) // the one on the reader
  await act(() => new Promise(resolve => setTimeout(resolve, 20)))
  expect(screen.queryByText('On your phone')).toBeNull()
})
