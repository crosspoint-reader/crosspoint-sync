// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'
import { booksOnReader, bookSyncReaderId, filesOnReader, forgetSentBook, readableFiles, rememberSentBook, syncBooks } from './bookSync.js'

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
  expect(crossPaperEpub).toHaveBeenCalledExactlyOnceWith(session, '2026-12-18')
  expect(sendBook).toHaveBeenCalledWith(expect.objectContaining({ name: 'CrossPaper Dec 18 2026.epub' }), options.prefs, expect.any(Function))
  expect(result.sent).toContain('CrossPaper Dec 18 2026.epub')
  expect(result.crossPaperSatisfied).toBe('CrossPaper Dec 18 2026.epub')

  sendBook.mockClear()
  crossPaperEpub.mockClear()
  files['/Other'] = [{ name: 'CrossPaper Dec 18 2026.epub', isDirectory: false }]
  const alreadyPresent = await run(options)
  expect(crossPaperEpub).not.toHaveBeenCalled()
  expect(alreadyPresent.crossPaperSatisfied).toBe('CrossPaper Dec 18 2026.epub')

  files['/Other'] = []
  await run({ ...options, session: null })
  expect(crossPaperEpub).not.toHaveBeenCalled()
})

it('keeps a queued CrossPaper edition when automatic delivery fails', async () => {
  sendBook.mockImplementation(async source => {
    if (typeof source !== 'string') throw new Error('upload failed')
    return { name: source }
  })
  const result = await run({ prefs: { ...prefs, syncCrossPaper: true } })
  expect(result.failed).toEqual([{ name: 'CrossPaper Dec 18 2026.epub', error: 'upload failed' }])
  expect(result.crossPaperSatisfied).toBeNull()
})

it('confirms CrossPaper delivery when the reader renames it and history storage is unavailable', async () => {
  sendBook.mockImplementation(async source => ({ name: typeof source === 'string' ? source : 'The Daily Paper.epub' }))
  const result = await run({ prefs: { ...prefs, syncCrossPaper: true }, readHistory: () => ({}), writeHistory: () => {} })
  expect(result.crossPaperSatisfied).toBe('CrossPaper Dec 18 2026.epub')
})

it('remembers the reader filename when transfer settings rename a book', async () => {
  sendBook.mockResolvedValueOnce({ name: 'Renamed.epub' }).mockResolvedValue({ name: 'Second.epub' })
  await run()
  files['/Other'] = [{ name: 'Renamed.epub', isDirectory: false }, { name: 'Second.epub', isDirectory: false }]
  sendBook.mockClear()
  await run()
  expect(sendBook).not.toHaveBeenCalled()
})

it('keeps a sent download skipped after it is removed or renamed on the reader', async () => {
  await run()
  sendBook.mockClear()
  await run()
  expect(sendBook).not.toHaveBeenCalled()
})

it('remembers a download already on the reader under its original name', async () => {
  files['/Books'] = [{ name: 'First.epub', isDirectory: false }]
  await run()
  expect(memory.get('reader.local')['First.epub']).toEqual({ fingerprint: '10:1', name: 'First.epub' })
  files['/Books'] = []
  sendBook.mockClear()
  await run()
  expect(sendBook).not.toHaveBeenCalledWith('First.epub', prefs, expect.any(Function))
})

it('recognizes case-only differences on the reader and remembers its actual filename', async () => {
  files['/Books'] = [{ name: 'FIRST.EPUB', isDirectory: false }]
  await run()
  expect(sendBook).not.toHaveBeenCalledWith('First.epub', prefs, expect.any(Function))
  expect(memory.get('reader.local')['First.epub']).toEqual({ fingerprint: '10:1', name: 'FIRST.EPUB' })
  files['/Books'] = []
  sendBook.mockClear()
  await run()
  expect(sendBook).not.toHaveBeenCalledWith('First.epub', prefs, expect.any(Function))
})

it('keeps separate history for readers with different device IDs', async () => {
  expect(bookSyncReaderId(prefs, { deviceId: 'reader-a' })).toBe('reader-a')
  expect(bookSyncReaderId(prefs, { deviceId: 'reader-b' })).toBe('reader-b')
  expect(bookSyncReaderId(prefs, { serial: 'Not found', ip: '192.0.2.1' })).toBe('ip:192.0.2.1')
  expect(bookSyncReaderId(prefs, { serial: 'hardware-123', ip: '192.0.2.1' })).toBe('serial:hardware-123')
  expect(bookSyncReaderId(prefs, {})).toBe('reader.local')
  const options = { base: 'http://reader', prefs, session, listFiles: async (_, path) => files[path] ?? [], downloads, sendBook, crossPaperEpub }
  localStorage.removeItem('crosspoint-book-sync:reader-a')
  localStorage.removeItem('crosspoint-book-sync:reader-b')
  try {
    await syncBooks({ ...options, status: { deviceId: 'reader-a' } })
    sendBook.mockClear()
    await syncBooks({ ...options, status: { deviceId: 'reader-a' } })
    expect(sendBook).not.toHaveBeenCalled()
    await syncBooks({ ...options, status: { deviceId: 'reader-b' } })
    expect(sendBook).toHaveBeenCalledTimes(2)
  } finally {
    localStorage.removeItem('crosspoint-book-sync:reader-a')
    localStorage.removeItem('crosspoint-book-sync:reader-b')
  }
})

it('separates readers that share a host when firmware only reports an IP', async () => {
  const options = { base: 'http://reader', prefs, session, listFiles: async (_, path) => files[path] ?? [], downloads, sendBook, crossPaperEpub }
  const first = { ip: '192.0.2.1', serial: 'Not found' }
  const second = { ip: '192.0.2.2', serial: 'Not found' }
  localStorage.removeItem('crosspoint-book-sync:ip:192.0.2.1')
  localStorage.removeItem('crosspoint-book-sync:ip:192.0.2.2')
  try {
    await syncBooks({ ...options, status: first })
    sendBook.mockClear()
    await syncBooks({ ...options, status: first })
    expect(sendBook).not.toHaveBeenCalled()
    await syncBooks({ ...options, status: second })
    expect(sendBook).toHaveBeenCalledTimes(2)
  } finally {
    localStorage.removeItem('crosspoint-book-sync:ip:192.0.2.1')
    localStorage.removeItem('crosspoint-book-sync:ip:192.0.2.2')
  }
})

it('stops trying downloads after the reader connection fails', async () => {
  sendBook.mockRejectedValueOnce(new Error("Couldn't reach your reader: disconnected"))
  const result = await run({ prefs: { ...prefs, syncCrossPaper: true } })
  expect(result.failed).toHaveLength(1)
  expect(sendBook).toHaveBeenCalledTimes(1)
  expect(crossPaperEpub).not.toHaveBeenCalled()
})

it('tries a download that broke the reader connection last on the next sync', async () => {
  const status = { deviceId: 'retry-order-test' }
  const key = 'crosspoint-book-sync-retry:retry-order-test'
  localStorage.removeItem(key)
  sendBook.mockImplementation(async source => {
    if (source === 'First.epub') throw new Error("Couldn't reach your reader: disconnected")
    return { name: source }
  })
  try {
    await run({ status })
    expect(sendBook).toHaveBeenCalledTimes(1)
    sendBook.mockClear()
    const result = await run({ status })
    expect(sendBook.mock.calls.map(([source]) => source)).toEqual(['Second.epub', 'First.epub'])
    expect(result.sent).toEqual(['Second.epub'])
    expect(result.failed).toEqual([{ name: 'First.epub', error: "Couldn't reach your reader: disconnected" }])
  } finally {
    localStorage.removeItem(key)
  }
})

it('keeps a disconnected download last when a later sync is canceled before retrying it', async () => {
  const status = { deviceId: 'retry-cancel-test' }
  const key = 'crosspoint-book-sync-retry:retry-cancel-test'
  localStorage.removeItem(key)
  sendBook.mockRejectedValueOnce(new Error("Couldn't reach your reader: disconnected"))
  try {
    await run({ status })
    let active = true
    await run({ status, shouldContinue: () => active, destinationName: async name => {
      if (name === 'First.epub') active = false
      return name
    } })
    downloads.mockResolvedValue([{ name: 'First.epub', size: 10, added_ms: 1 }, { name: 'Third.epub', size: 30, added_ms: 3 }])
    sendBook.mockClear()
    sendBook.mockImplementation(async source => {
      if (source === 'First.epub') throw new Error("Couldn't reach your reader: disconnected")
      return { name: source }
    })
    await run({ status })
    expect(sendBook.mock.calls.map(([source]) => source)).toEqual(['Third.epub', 'First.epub'])
  } finally {
    localStorage.removeItem(key)
  }
})

it('does not scan the reader internal .crosspoint folder', async () => {
  files['/'].push({ name: '.crosspoint', isDirectory: true })
  const listFiles = vi.fn(async (_, path) => files[path] ?? [])
  await run({ listFiles })
  expect(listFiles).not.toHaveBeenCalledWith('http://reader', '/.crosspoint')
})

it('rechecks history after asynchronous filename planning', async () => {
  let finishPlanning
  const pending = run({ destinationName: name => name === 'First.epub'
    ? new Promise(resolve => { finishPlanning = resolve }) : Promise.resolve(name) })
  await vi.waitFor(() => expect(finishPlanning).toBeTypeOf('function'))
  rememberSentBook(prefs, 'First.epub', 'Other name.epub', {
    readHistory: () => memory.get('reader.local') ?? {},
    writeHistory: history => memory.set('reader.local', history),
  })
  finishPlanning('First.epub')
  await pending
  expect(sendBook).not.toHaveBeenCalledWith('First.epub', prefs, expect.any(Function))
})

it('recovers a previously renamed reader filename from an already-present upload rejection', async () => {
  files['/Books'] = [{ name: 'OLD TITLE.EPUB', isDirectory: false }]
  sendBook.mockRejectedValueOnce('Already on your reader: Old title.epub')
  const first = await run()
  expect(first.failed).toEqual([])
  expect(memory.get('reader.local')['First.epub']).toEqual({ fingerprint: '10:1', name: 'OLD TITLE.EPUB' })
  sendBook.mockClear()
  await run()
  expect(sendBook).not.toHaveBeenCalledWith('First.epub', prefs, expect.any(Function))
})

it('matches a metadata-renamed download during the SD card scan without uploading it', async () => {
  files['/Books'] = [{ name: 'OLD TITLE.EPUB', isDirectory: false }]
  const destinationName = vi.fn(async name => name === 'First.epub' ? 'Old title.epub' : name)
  await run({ destinationName })
  expect(destinationName).toHaveBeenCalledWith('First.epub', prefs)
  expect(sendBook).toHaveBeenCalledExactlyOnceWith('Second.epub', prefs, expect.any(Function))
  expect(memory.get('reader.local')['First.epub']).toEqual({ fingerprint: '10:1', name: 'OLD TITLE.EPUB' })
})

it('does not accept an already-present rejection for a filename absent from the scan', async () => {
  sendBook.mockRejectedValueOnce('Already on your reader: Unlisted.epub')
  const result = await run()
  expect(result.failed).toEqual([{ name: 'First.epub', error: 'Already on your reader: Unlisted.epub' }])
})

it('recognizes a manually sent book under its metadata filename', async () => {
  rememberSentBook(prefs, 'First.epub', 'Title - Author.epub', {
    readHistory: () => memory.get('reader.local') ?? {},
    writeHistory: (history) => memory.set('reader.local', history),
  })
  files['/Books'] = [{ name: 'Title - Author.epub', isDirectory: false }]
  await run()
  expect(sendBook).toHaveBeenCalledExactlyOnceWith('Second.epub', prefs, expect.any(Function))
  files['/Books'] = []
  sendBook.mockClear()
  await run()
  expect(sendBook).not.toHaveBeenCalled()
})

it('uploads a download when repair makes its planned filename unknown', async () => {
  files['/Books'] = [{ name: 'Unrepaired title.epub', isDirectory: false }]
  const destinationName = vi.fn(async name => name === 'First.epub' ? null : name)
  await run({ destinationName })
  expect(sendBook).toHaveBeenCalledWith('First.epub', prefs, expect.any(Function))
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

it('does not restore automatic history when its download was deleted during transfer', async () => {
  let generation = 0
  downloads.mockResolvedValue([{ name: 'First.epub', size: 10, added_ms: 1 }])
  sendBook.mockImplementation(async () => {
    generation++
    return { name: 'Old title.epub' }
  })
  await run({ downloadGeneration: () => generation })
  expect(memory.get('reader.local')?.['First.epub']).toBeUndefined()
})

it('uses the current day for CrossPaper after a scan crosses midnight', async () => {
  let day = new Date(2026, 11, 18, 23, 59)
  downloads.mockResolvedValue([])
  files['/Books'] = [{ name: 'CrossPaper Dec 18 2026.epub', isDirectory: false }]
  crossPaperEpub.mockResolvedValue(new File(['paper'], 'CrossPaper Dec 19 2026.epub'))
  await run({
    prefs: { ...prefs, syncCrossPaper: true },
    now: () => day,
    listFiles: async (_, path) => {
      if (path === '/') day = new Date(2026, 11, 19, 0, 1)
      return files[path]
    },
  })
  expect(crossPaperEpub).toHaveBeenCalledExactlyOnceWith(session, '2026-12-19')
  expect(sendBook).toHaveBeenCalledWith(expect.objectContaining({ name: 'CrossPaper Dec 19 2026.epub' }), expect.any(Object), expect.any(Function))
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

it('finds downloads that reached the reader another way, by name, by the name they were sent as, or by size', async () => {
  files['/Other'] = [
    { name: 'FIRST.epub', isDirectory: false, size: 99 },
    { name: 'Joyce - Dubliners.epub', isDirectory: false, size: 3000 },
    { name: 'Sent as this.epub', isDirectory: false, size: 98 },
    { name: 'Planned.epub', isDirectory: false, size: 97 },
    { name: 'notes.txt', isDirectory: false, size: 20 },
  ]
  const books = [
    { name: 'First.epub', size: 10 }, { name: 'pg2814.epub', size: 3000 }, { name: 'Sent.epub', size: 11 }, { name: 'Renamed.epub', size: 12 },
    { name: 'Second.epub', size: 20 }, { name: 'other.txt', size: 20 }, { name: 'License.acsm', size: 3000 },
  ]
  const found = await booksOnReader({
    files: await filesOnReader('http://reader', async (_, path) => files[path] ?? []), prefs, books,
    destinationName: async name => name === 'Renamed.epub' ? 'Planned.epub' : null,
    readHistory: () => ({ 'manual:Sent.epub': { name: 'Sent as this.epub' }, 'Second.epub': { name: 'Deleted there.epub' } }),
  })
  expect([...found.keys()]).toEqual(['First.epub', 'pg2814.epub', 'Sent.epub', 'Renamed.epub'])
})

it('takes a book of the same size for the same one only when no other has that size', async () => {
  const book = (name, size) => ({ name, size, folder: '/' })
  const there = async (books, files, phone) => [...(await booksOnReader({ files, prefs, books, phone, destinationName: async () => null, readHistory: () => ({}) })).keys()]
  expect(await there([book('a.epub', 5)], [book('b.epub', 5)])).toEqual(['a.epub'])
  expect(await there([book('a.epub', 5)], [book('b.epub', 5), book('c.epub', 5)])).toEqual([])
  expect(await there([book('a.epub', 5), book('b.epub', 5)], [book('c.epub', 5)])).toEqual([])
  expect(await there([book('a.epub', 5), book('b.epub', 5)], [book('b.epub', 5)])).toEqual(['b.epub'])
  expect(await there([book('a.epub', 5), book('notes.txt', 5)], [book('b.epub', 5)])).toEqual(['a.epub'])
  // Downloaded and waiting books are matched apart, but both are on the phone.
  expect(await there([book('a.epub', 5)], [book('b.epub', 5)], [book('a.epub', 5), book('c.epub', 5)])).toEqual([])
})

it('works out the name of a download only when its known names are not on the reader', async () => {
  const destinationName = vi.fn(async () => null)
  await booksOnReader({ files: [{ name: 'Known.epub', size: 1, folder: '/' }], prefs, books: [{ name: 'Known.epub', size: 1 }, { name: 'Other.epub', size: 2 }], destinationName, readHistory: () => ({}) })
  expect(destinationName.mock.calls.map(([name]) => name)).toEqual(['Other.epub'])
})

it('lists the books in all folders of the reader, without its own files', async () => {
  const folder = name => ({ name, isDirectory: true })
  const file = name => ({ name, size: 1 })
  const card = {
    '/': [folder('Books'), folder('.crosspoint'), folder('.Trashes'), folder('fonts'), file('Zebra.txt'), file('crash_report.txt'), file('My Clippings.txt'), file('sleep.bmp'), file('._Emma.epub')],
    '/Books': [folder('Austen'), file('Comic.xtch')],
    '/Books/Austen': [file('Emma.epub')],
    '/.crosspoint': [file('inside.epub')], '/.Trashes': [file('Old.epub')], '/fonts': [file('OFL.txt')],
  }
  const books = readableFiles(await filesOnReader('http://reader', async (_, path) => card[path]))
  expect(books.map(({ folder, name }) => [folder, name])).toEqual([['/Books', 'Comic.xtch'], ['/Books/Austen', 'Emma.epub'], ['/', 'Zebra.txt']])
})
