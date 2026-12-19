import { beforeEach, expect, it, vi } from 'vitest'
import { forgetSentBook, rememberSentBook, syncBooks } from './bookSync.js'

const prefs = { host: 'reader.local', folder: '/Books', syncBooks: true, syncCrossPaper: false }
const session = { username: 'reader', server: 'https://example.test' }
let files, downloads, sendBook, crossPaperEpub, memory

beforeEach(() => {
  files = { '/': [{ name: 'Books', isDirectory: true }, { name: 'Other', isDirectory: true }], '/Books': [], '/Other': [] }
  downloads = vi.fn(async () => [{ name: 'First.epub', size: 10, added_ms: 1 }, { name: 'Second.epub', size: 20, added_ms: 2 }])
  sendBook = vi.fn(async (source) => ({ name: typeof source === 'string' ? source : source.name }))
  crossPaperEpub = vi.fn(async () => new File(['paper'], 'CrossPaper Dec 18 2026.epub'))
  memory = new Map()
})

function run(options = {}) {
  return syncBooks({
    base: 'http://reader', prefs, session, now: new Date(2026, 11, 18),
    listFiles: vi.fn(async (_, path) => files[path] ?? []), downloads, sendBook, crossPaperEpub,
    readHistory: () => memory.get('reader.local') ?? {},
    writeHistory: (history) => memory.set('reader.local', history),
    ...options,
  })
}

it('finds books in nested SD card folders and sends only missing downloads', async () => {
  files['/Other'] = [{ name: 'First.epub', isDirectory: false }]
  const result = await run()
  expect(sendBook).toHaveBeenCalledExactlyOnceWith('Second.epub', prefs, expect.any(Function))
  expect(result.sent).toEqual(['Second.epub'])
})

it('does not send when any SD card folder cannot be listed', async () => {
  await expect(run({ listFiles: async (_, path) => {
    if (path === '/Other') throw new Error('unavailable')
    return files[path]
  } })).rejects.toThrow('unavailable')
  expect(sendBook).not.toHaveBeenCalled()
})

it('treats today’s CrossPaper as a missing book only when enabled and signed in', async () => {
  const options = { prefs: { ...prefs, syncCrossPaper: true } }
  const result = await run(options)
  expect(crossPaperEpub).toHaveBeenCalledExactlyOnceWith(session, 'today')
  expect(sendBook).toHaveBeenCalledWith(expect.objectContaining({ name: 'CrossPaper Dec 18 2026.epub' }), options.prefs, expect.any(Function))
  expect(result.sent).toContain('CrossPaper Dec 18 2026.epub')

  sendBook.mockClear()
  crossPaperEpub.mockClear()
  files['/Other'] = [{ name: 'CrossPaper Dec 18 2026.epub', isDirectory: false }]
  await run(options)
  expect(crossPaperEpub).not.toHaveBeenCalled()

  files['/Other'] = []
  await run({ ...options, session: null })
  expect(crossPaperEpub).not.toHaveBeenCalled()
})

it('remembers the reader filename when transfer settings rename a book', async () => {
  sendBook.mockResolvedValueOnce({ name: 'Renamed.epub' }).mockResolvedValue({ name: 'Second.epub' })
  await run()
  files['/Other'] = [{ name: 'Renamed.epub', isDirectory: false }, { name: 'Second.epub', isDirectory: false }]
  sendBook.mockClear()
  await run()
  expect(sendBook).not.toHaveBeenCalled()
})

it('recognizes a manually sent book under its metadata filename', async () => {
  rememberSentBook(prefs, 'First.epub', 'Title - Author.epub', {
    readHistory: () => memory.get('reader.local') ?? {},
    writeHistory: (history) => memory.set('reader.local', history),
  })
  files['/Books'] = [{ name: 'Title - Author.epub', isDirectory: false }]
  await run()
  expect(sendBook).toHaveBeenCalledExactlyOnceWith('Second.epub', prefs, expect.any(Function))
})

it('sends a new download when the old download reused its name', async () => {
  const historyStore = {
    readHistory: () => memory.get('reader.local') ?? {},
    writeHistory: (history) => memory.set('reader.local', history),
  }
  rememberSentBook(prefs, 'First.epub', 'Old title.epub', historyStore)
  forgetSentBook(prefs, 'First.epub', historyStore)
  files['/Books'] = [{ name: 'Old title.epub', isDirectory: false }]
  await run()
  expect(sendBook).toHaveBeenCalledWith('First.epub', prefs, expect.any(Function))
})

it('preserves a manual transfer recorded while an automatic send is in flight', async () => {
  const historyStore = {
    readHistory: () => memory.get('reader.local') ?? {},
    writeHistory: (history) => memory.set('reader.local', history),
  }
  sendBook.mockImplementation(async (source) => {
    if (source === 'First.epub') rememberSentBook(prefs, 'Other.epub', 'Other title.epub', historyStore)
    return { name: source }
  })
  await run()
  expect(memory.get('reader.local')['manual:Other.epub']).toEqual(expect.objectContaining({ name: 'Other title.epub' }))
})

it('does not resend a book manually transferred after the scan', async () => {
  const historyStore = {
    readHistory: () => memory.get('reader.local') ?? {},
    writeHistory: (history) => memory.set('reader.local', history),
  }
  sendBook.mockImplementation(async (source) => {
    if (source === 'First.epub') rememberSentBook(prefs, 'Second.epub', 'Second title.epub', historyStore)
    return { name: source }
  })
  const result = await run()
  expect(result.sent).toEqual(['First.epub'])
  expect(sendBook).toHaveBeenCalledTimes(1)
})

it('does not resend a book manually transferred while the scan is running', async () => {
  const historyStore = {
    readHistory: () => memory.get('reader.local') ?? {},
    writeHistory: (history) => memory.set('reader.local', history),
  }
  const result = await run({ listFiles: async (_, path) => {
    if (path === '/Books') rememberSentBook(prefs, 'Second.epub', 'Second title.epub', historyStore)
    return files[path]
  } })
  expect(result.sent).toEqual(['First.epub'])
  expect(sendBook).toHaveBeenCalledTimes(1)
})

it('does not start the next transfer after sync is canceled', async () => {
  let active = true
  sendBook.mockImplementation(async (source) => {
    active = false
    return { name: source }
  })
  const result = await run({ shouldContinue: () => active })
  expect(sendBook).toHaveBeenCalledTimes(1)
  expect(result.sent).toEqual(['First.epub'])
})

it('continues after a failed transfer and retries it on the next connection', async () => {
  sendBook.mockRejectedValueOnce(new Error('transfer failed'))
  const first = await run()
  expect(first.failed).toEqual([{ name: 'First.epub', error: 'transfer failed' }])
  expect(first.sent).toEqual(['Second.epub'])
  files['/Books'] = [{ name: 'Second.epub', isDirectory: false }]
  sendBook.mockClear()
  await run()
  expect(sendBook).toHaveBeenCalledExactlyOnceWith('First.epub', prefs, expect.any(Function))
})

it('does not automatically fulfill downloaded ACSM licenses', async () => {
  downloads.mockResolvedValue([{ name: 'License.acsm', size: 10, added_ms: 1 }])
  await run()
  expect(sendBook).not.toHaveBeenCalled()
})

it('treats an empty CrossPaper day as no edition to send', async () => {
  crossPaperEpub.mockRejectedValue(new Error('Nothing new to read yet.'))
  const result = await run({ prefs: { ...prefs, syncCrossPaper: true } })
  expect(result.failed).toEqual([])
  expect(sendBook).toHaveBeenCalledTimes(2)
})
