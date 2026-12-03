// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
vi.hoisted(() => { window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
vi.mock('./api.js', () => ({ isApp: true }))
vi.mock('./tabbar.js', () => ({ useSheet() {} }))
vi.mock('./catalogs.js', () => ({ downloads: async () => [], readerConnection: async () => ({ host: 'CrossPoint.local', base: 'http://reader', status: { version: '2.0.0' } }), sendFile: vi.fn(), sendDownload: vi.fn(), removeDownload: vi.fn() }))
vi.mock('./device.js', async original => ({ ...await original(), connect: async () => ({ base: 'http://reader', status: { version: '2.0.0' } }), folders: async () => ['Library'], listFiles: async () => [], readBytes: vi.fn() }))
vi.mock('./ui.jsx', async original => ({ ...await original(), notify: vi.fn() }))
vi.mock('./protectedContent.js', async original => ({ ...await original(), fulfillAcsm: vi.fn(), hasOutstandingJob: vi.fn(), jobElsewhere: vi.fn(), reconcileImports: vi.fn() }))
const store = vi.hoisted(() => ({ entries: [] }))
vi.mock('./importQueue.js', () => ({
  listImports: async () => store.entries.map(e => ({ ...e })),
  readImport: async entry => new File(['<fulfillmentToken/>'], entry.name),
  removeImport: async id => { store.entries = store.entries.filter(e => e.id !== id) },
  addImport: vi.fn(),
}))
import Send from './Send.jsx'
import { sendFile } from './catalogs.js'
import { fulfillAcsm, hasOutstandingJob, jobElsewhere, NEEDS_PLUGIN } from './protectedContent.js'
import { notify } from './ui.jsx'
import { readBytes } from './device.js'

beforeEach(() => {
  localStorage.setItem('crosspoint-device', JSON.stringify({ folder: '/Library' }))
  store.entries = [{ id: 'file', name: 'File.acsm', size: 2 }]
  sendFile.mockReset()
  fulfillAcsm.mockReset()
  notify.mockReset()
  readBytes.mockReset()
  hasOutstandingJob.mockReset().mockReturnValue(false)
  jobElsewhere.mockReset().mockReturnValue(null)
})
afterEach(() => { cleanup(); localStorage.clear() })

it('asks the reader to fetch an uploaded .acsm and reports the fetched title', async () => {
  sendFile.mockResolvedValue('File.acsm')
  fulfillAcsm.mockImplementation(async ({ onPhase }) => { onPhase('fetching'); return { title: 'Gettysburg Address' } })
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send 1 book' }))
  await waitFor(() => expect(store.entries).toEqual([]))
  expect(notify).toHaveBeenCalledWith({ title: 'Sent to your reader', detail: 'Gettysburg Address in /Library' })
  expect(fulfillAcsm).toHaveBeenCalledWith(expect.objectContaining({ base: 'http://reader', reader: 'crosspoint.local', version: '2.0.0', path: '/Library/File.acsm' }))
})

it('keeps the queued .acsm when the fetch fails and fetches the reader copy on retry', async () => {
  sendFile.mockResolvedValueOnce('File.acsm').mockRejectedValueOnce('Already on your reader')
  fulfillAcsm.mockRejectedValueOnce(new Error('Protected Content isn\'t signed in.')).mockResolvedValueOnce({ title: 'Book' })
  readBytes.mockResolvedValue(new TextEncoder().encode('<fulfillmentToken/>'))
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send 1 book' }))
  await screen.findByText(/couldn't fetch the book: Protected Content isn't signed in/)
  expect(store.entries).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Send 1 book' }))
  await waitFor(() => expect(store.entries).toEqual([]))
  expect(fulfillAcsm).toHaveBeenCalledTimes(2)
  expect(fulfillAcsm).toHaveBeenLastCalledWith(expect.objectContaining({ path: '/Library/File.acsm' }))
})

it('keeps the import queued when a different .acsm with that name is on the reader', async () => {
  sendFile.mockRejectedValue('Already on your reader')
  readBytes.mockResolvedValue(new TextEncoder().encode('<fulfillmentToken>another file</fulfillmentToken>'))
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send 1 book' }))
  await screen.findByText(/A different File.acsm is already on your reader/)
  expect(readBytes).toHaveBeenCalledWith('http://reader', '/Library/File.acsm')
  expect(fulfillAcsm).not.toHaveBeenCalled()
  expect(store.entries).toHaveLength(1)
})

it('treats a reader copy whose bytes differ as a different file, even if the text matches', async () => {
  sendFile.mockRejectedValue('Already on your reader')
  // A UTF-8 byte order mark decodes away as text, but it is a different file.
  readBytes.mockResolvedValue(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('<fulfillmentToken/>')]))
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send 1 book' }))
  await screen.findByText(/A different File.acsm is already on your reader/)
  expect(fulfillAcsm).not.toHaveBeenCalled()
  expect(store.entries).toHaveLength(1)
})

it('resumes a timed-out fetch on resend instead of uploading again', async () => {
  sendFile.mockResolvedValueOnce('File.acsm')
  fulfillAcsm.mockRejectedValueOnce(new Error('Timed out waiting for the reader to fetch the book.')).mockResolvedValueOnce({ title: 'Book' })
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send 1 book' }))
  await screen.findAllByText(/Timed out waiting/)
  hasOutstandingJob.mockReturnValue(true)
  fireEvent.click(screen.getByRole('button', { name: 'Send 1 book' }))
  await waitFor(() => expect(store.entries).toEqual([]))
  expect(hasOutstandingJob).toHaveBeenCalledWith('crosspoint.local', '/Library/File.acsm', 'file')
  expect(fulfillAcsm).toHaveBeenLastCalledWith(expect.objectContaining({ owner: 'file' }))
  expect(sendFile).toHaveBeenCalledTimes(1)
  expect(fulfillAcsm).toHaveBeenLastCalledWith(expect.objectContaining({ path: '/Library/File.acsm' }))
})

it('reports a failed read of the reader copy as that, not as a different file', async () => {
  sendFile.mockRejectedValue('Already on your reader')
  readBytes.mockRejectedValue(new Error("Couldn't read /Library/File.acsm"))
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send 1 book' }))
  await screen.findByText(/Couldn't read \/Library\/File.acsm/)
  expect(screen.queryByText(/A different/)).toBeNull()
  expect(fulfillAcsm).not.toHaveBeenCalled()
  expect(store.entries).toHaveLength(1)
})

it('saves the .acsm with guidance when the reader cannot fetch it', async () => {
  sendFile.mockResolvedValue('File.acsm')
  fulfillAcsm.mockResolvedValue({ skipped: NEEDS_PLUGIN })
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send 1 book' }))
  await waitFor(() => expect(store.entries).toEqual([]))
  expect(notify).toHaveBeenCalledWith({ title: 'Saved File.acsm to your reader', detail: NEEDS_PLUGIN })
})

it('sends other books without the plugin', async () => {
  store.entries = [{ id: 'book', name: 'Book.epub', size: 2 }]
  sendFile.mockResolvedValue('Book.epub')
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send 1 book' }))
  await waitFor(() => expect(store.entries).toEqual([]))
  expect(fulfillAcsm).not.toHaveBeenCalled()
})

it("won't send an .acsm to this reader while another reader may still fetch it", async () => {
  jobElsewhere.mockReturnValue('reader-a.local')
  render(<Send />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send 1 book' }))
  await screen.findByText(/The reader at reader-a.local may still be fetching this book/)
  expect(jobElsewhere).toHaveBeenCalledWith('crosspoint.local', 'file')
  expect(sendFile).not.toHaveBeenCalled()
  expect(fulfillAcsm).not.toHaveBeenCalled()
  expect(store.entries).toHaveLength(1)
})

it('releases fetch jobs of imports no longer in the queue when it loads', async () => {
  const { reconcileImports } = await import('./protectedContent.js')
  render(<Send />)
  await screen.findByRole('button', { name: 'Send 1 book' })
  expect(reconcileImports).toHaveBeenCalledWith(['file'])
})
