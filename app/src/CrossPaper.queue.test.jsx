// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('./api.js', () => ({ isApp: true, api: { crossPaper: vi.fn(), crossPaperEpub: vi.fn(), refreshCrossPaper: vi.fn() } }))
vi.mock('./catalogs.js', () => ({ readerConnection: vi.fn(), sendFile: vi.fn() }))
vi.mock('./device.js', () => ({ loadDevicePrefs: vi.fn(() => ({ host: 'reader.local' })) }))
vi.mock('./bookSync.js', () => ({ bookSyncReaderId: vi.fn(), rememberSentBook: vi.fn() }))
vi.mock('./importQueue.js', () => ({ addImport: vi.fn(), listImports: vi.fn(async () => []), readImport: vi.fn(), removeImport: vi.fn(), trackQueuedCrossPaper: vi.fn() }))

import CrossPaper from './CrossPaper.jsx'
import { api } from './api.js'
import { readerConnection } from './catalogs.js'
import { addImport, trackQueuedCrossPaper } from './importQueue.js'

const session = { server: 'https://sync.test', username: 'reader', key: 'secret' }
const name = 'CrossPaper Dec 18 2026.epub'

beforeEach(() => {
  vi.clearAllMocks()
  api.crossPaper.mockResolvedValue({ feeds: [], kagi: null, articles: [] })
  api.crossPaperEpub.mockResolvedValue(new File(['paper'], name))
  api.refreshCrossPaper.mockResolvedValue({ ok: true })
  readerConnection.mockRejectedValue(new Error('offline'))
  addImport.mockResolvedValue({ id: 'queued-paper', name })
})
afterEach(() => cleanup())

it('marks only an app-created CrossPaper import for later automatic cleanup', async () => {
  render(<CrossPaper session={session} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Send', exact: true }))
  await waitFor(() => expect(trackQueuedCrossPaper).toHaveBeenCalledExactlyOnceWith(session, name, 'queued-paper'))
})
