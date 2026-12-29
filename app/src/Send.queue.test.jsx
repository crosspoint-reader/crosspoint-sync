// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
vi.hoisted(() => { window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
vi.mock('./api.js', () => ({ isApp: true, api: { cover: async () => ({ url: null }) } }))
vi.mock('./tabbar.js', () => ({ useSheet() {}, useNativeBack() {}, useNativeButton() {} }))
vi.mock('./catalogs.js', () => ({ downloads: async () => [], epubCover: vi.fn(async () => null), epubDetails: vi.fn(async () => null), getDownloadGeneration: vi.fn(() => 0), plannedDownloadName: vi.fn(async name => name), rememberReaderConnection: vi.fn(), sendBook: vi.fn(), removeDownload: vi.fn() }))
vi.mock('./device.js', async original => ({ ...await original(), connect: async () => ({ base: 'http://reader', status: {} }), folders: async () => [], listFiles: async () => store.onReader }))
const store = vi.hoisted(() => ({ entries: [], onReader: [] }))
vi.mock('./importQueue.js', () => ({
  listImports: async () => store.entries.map(e => ({ ...e })),
  readImport: async entry => new File(['book'], entry.name),
  removeImport: async id => { store.entries = store.entries.filter(e => e.id !== id) },
  addImport: vi.fn(),
}))
vi.mock('./ReadBook.jsx', async original => ({ ...await original(), preloadReader() {}, ReaderSheet: ({ file }) => <p>Reading {file.name}</p> }))
import Send from './Send.jsx'
import { epubDetails, sendBook } from './catalogs.js'
import * as queue from './importQueue.js'
beforeEach(() => {
  store.onReader = []
  store.entries = [{ id: 'first', name: 'Shared.epub', size: 4 }, { id: 'second', name: 'Shared.epub', size: 5 }]
  sendBook.mockReset()
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })
it('restores same-name imports after leaving the tab and removes only the chosen entry', async () => {
  const view = render(<Send />)
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'More for Shared' })).toHaveLength(2))
  fireEvent.click(screen.getAllByRole('button', { name: 'More for Shared' })[0])
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }))
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'More for Shared' })).toHaveLength(1))
  view.unmount()
  render(<Send />)
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'More for Shared' })).toHaveLength(1))
  expect(store.entries.map(e => e.id)).toEqual(['second'])
})
it('retains a failed send across remount and removes a successful send from durable storage', async () => {
  store.entries = store.entries.slice(0, 1)
  sendBook.mockRejectedValueOnce(new Error('Reader disconnected')).mockResolvedValueOnce({ name: 'Shared.epub' })
  const view = render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send 1 book' }))
  await screen.findByText(/Reader disconnected/)
  view.unmount()
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send 1 book' }))
  await waitFor(() => expect(store.entries).toEqual([]))
  cleanup()
  render(<Send />)
  await waitFor(() => expect(screen.queryByRole('button', { name: 'More for Shared' })).toBeNull())
})
it('does not send a file twice when the tab remounts during transmission', async () => {
  store.entries = store.entries.slice(0, 1)
  let finish
  sendBook.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  const view = render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send 1 book' }))
  await waitFor(() => expect(finish).toBeTypeOf('function'))
  view.unmount()
  render(<Send />)
  const send = await screen.findByRole('button', { name: 'Send 1 book' })
  expect(send.disabled).toBe(true)
  finish({ name: 'Shared.epub' })
  await waitFor(() => expect(store.entries).toEqual([]))
})

it('does not resurrect a removed file when an older list response arrives late', async () => {
  store.entries = store.entries.slice(0, 1)
  render(<Send />)
  await screen.findByRole('button', { name: 'More for Shared' })
  const stale = store.entries.map(e => ({ ...e }))
  let resolve
  vi.spyOn(queue, 'listImports').mockImplementationOnce(() => new Promise(done => { resolve = done }))
  window.dispatchEvent(new Event('crosspoint-imports-changed'))
  fireEvent.click(screen.getByRole('button', { name: 'More for Shared' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'More for Shared' })).toBeNull())
  resolve(stale)
  await new Promise(done => setTimeout(done, 20))
  expect(screen.queryByRole('button', { name: 'More for Shared' })).toBeNull()
})
it('recovers from a failed queue refresh without another native change event',async()=>{
 vi.spyOn(queue,'listImports').mockRejectedValueOnce(new Error('Temporary read failure'))
 render(<Send/>)
 await waitFor(()=>expect(screen.getAllByRole('button', { name: 'More for Shared' })).toHaveLength(2),{timeout:3000})
})
it('reloads a stale snapshot so another source incoming during removal is still shown',async()=>{
 store.entries=store.entries.slice(0,1)
 render(<Send/>)
 await screen.findByRole('button', { name: 'More for Shared' })
 let resolve
 vi.spyOn(queue,'listImports').mockImplementationOnce(()=>new Promise(done=>{resolve=done}))
 window.dispatchEvent(new Event('crosspoint-imports-changed'))
 store.entries.push({id:'new',name:'Incoming.epub',size:4})
 fireEvent.click(screen.getByRole('button',{name:'More for Shared'}))
 fireEvent.click(screen.getByRole('menuitem',{name:'Remove'}))
 await waitFor(()=>expect(screen.queryByRole('button', { name: 'More for Shared' })).toBeNull())
 resolve([{id:'new',name:'Incoming.epub',size:4}])
 await screen.findByRole('button', { name: 'More for Incoming' })
 expect(screen.queryByRole('button', { name: 'More for Shared' })).toBeNull()
})

it('does not offer to send a waiting book that is already on the reader', async () => {
  store.entries = [{ id: 'there', name: 'Emma.epub', size: 4 }, { id: 'new', name: 'Persuasion.epub', size: 5 }]
  store.onReader = [{ name: 'Emma - Jane Austen.epub', size: 4 }]
  sendBook.mockResolvedValue({ name: 'Persuasion.epub' })
  render(<Send />)
  await screen.findByText('On your reader')
  expect(screen.getAllByText('On your phone')).toHaveLength(1) // its row under On Your E-Reader
  fireEvent.click(screen.getByRole('button', { name: 'Send 1 book' }))
  await waitFor(() => expect(store.entries.map(e => e.id)).toEqual(['there']))
  expect(sendBook.mock.calls.map(([file]) => file.name)).toEqual(['Persuasion.epub'])
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Send \d/ })).toBeNull())
})

it('tells waiting books with the same name apart', async () => {
  store.onReader = [{ name: 'Renamed.epub', size: 4 }]
  sendBook.mockResolvedValue({ name: 'Shared.epub' })
  render(<Send />)
  await screen.findByText('On your reader')
  fireEvent.click(screen.getByRole('button', { name: 'Send 1 book' }))
  await waitFor(() => expect(store.entries.map(e => e.id)).toEqual(['first']))
})

it('names a waiting book by the title and author inside it', async () => {
  store.entries = [{ id: 'pg', name: 'pg2814.epub', size: 4 }]
  epubDetails.mockResolvedValueOnce({ title: 'Dubliners', author: 'James Joyce' })
  render(<Send />)
  expect(await screen.findByRole('button', { name: 'More for Dubliners' })).toBeTruthy()
  expect(screen.getAllByText('James Joyce')).toHaveLength(2) // the title page and the row
  expect(screen.getByText('EPUB · 1 KB')).toBeTruthy()
})

it('shows rounded-up units for waiting book sizes', async () => {
  store.entries = [
    { id: 'mb', name: 'Small.epub', size: 1048570 },
    { id: 'gb', name: 'Large.epub', size: 1073741823 },
  ]
  render(<Send />)
  expect(await screen.findByText('EPUB · 1.0 MB')).toBeTruthy()
  expect(await screen.findByText('EPUB · 1.0 GB')).toBeTruthy()
})

it('keeps a waiting book open once it is sent', async () => {
  let finish
  sendBook.mockResolvedValueOnce({ name: 'Shared.epub' }).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  store.entries[1].name = 'Emma.epub'
  const { rerender } = render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'More for Emma' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Read' }))
  expect(await screen.findByText('Reading Emma.epub')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Send 2 books' }))
  await waitFor(() => expect(finish).toBeTypeOf('function'))
  finish({ name: 'Emma.epub' })
  await waitFor(() => expect(screen.queryByText('Emma')).toBeNull())
  expect(screen.getByText('Reading Emma.epub')).toBeTruthy()
  // Leaving the page closes it for good.
  rerender(<Send view="reader" />)
  rerender(<Send />)
  expect(screen.queryByText('Reading Emma.epub')).toBeNull()
})
