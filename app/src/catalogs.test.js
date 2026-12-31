// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'
import { download, feed, getDownloadGeneration, image, moveCatalog, needsAuthedImage, plannedDownloadName, readable, rememberReaderConnection, removeDownload, search, sendBook, sendDownload, sendFile, storedCover } from './catalogs.js'
import SparkMD5 from 'spark-md5'
import { invoke } from '@tauri-apps/api/core'
import { connect, readBytes as residentBytes } from './device.js'
import { forgetImport, fulfillAcsm, previousJob } from './protectedContent.js'
import { optimizeEpub } from './epub/optimize.js'
import { repairEpub } from './epub/repair.js'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), Channel: class {} }))
vi.mock('./device.js', async original => ({ ...await original(), connect: vi.fn(), readBytes: vi.fn() }))
vi.mock('./protectedContent.js', async original => ({ ...await original(), previousJob: vi.fn(), forgetImport: vi.fn(), fulfillAcsm: vi.fn() }))
vi.mock('./epub/optimize.js', () => ({ optimizeEpub: vi.fn(), DEFAULT_QUALITY: 85 }))
vi.mock('./epub/repair.js', () => ({ repairEpub: vi.fn() }))
vi.mock('./api.js', () => ({ fileBytes: async (file) => new Uint8Array(await readBytes(file)), ipcBytes: async (file) => new Uint8Array(await readBytes(file)) }))

function readBytes(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(file)
  })
}

let attempt = 0
let prefs
beforeEach(() => {
  vi.clearAllMocks()
  previousJob.mockReset()
  prefs = { host: `reader-${attempt++}.local`, folder: '/Books', optimize: true, quality: 85, renameFromMetadata: true }
  connect.mockResolvedValue({ base: 'http://192.0.2.1', status: { device: 'X3' } })
  invoke.mockResolvedValue('Title - Author.epub')
  optimizeEpub.mockImplementation(async (file, options) => {
    options.onProgress({ stage: 'optimizing', done: 50, total: 100 })
    return new File(['optimized'], file.name)
  })
})

it('moves a catalog to where another one is', () => {
  const list = ['a', 'b', 'c', 'd'].map((id) => ({ id }))
  const ids = (l) => l.map((c) => c.id).join('')
  expect(ids(moveCatalog(list, 'a', 'c'))).toBe('bcad') // down
  expect(ids(moveCatalog(list, 'd', 'b'))).toBe('adbc') // up
  expect(ids(list)).toBe('abcd') // untouched
})

it('optimizes a picked EPUB using the detected screen, then uploads only the result', async () => {
  const file = new File(['original'], 'Book.EPUB')
  const progress = vi.fn()
  expect(await sendFile(file, prefs, progress)).toBe('Title - Author.epub')
  expect(optimizeEpub).toHaveBeenCalledWith(file, { device: 'X3', quality: 85, onProgress: progress, originalId: SparkMD5.hash('original') })
  const [command, bytes, options] = invoke.mock.calls[0]
  expect(command).toBe('send_bytes')
  expect(new TextDecoder().decode(bytes)).toBe('optimized')
  expect(options).toEqual({
    headers: { 'x-name': 'Book.EPUB', 'x-base': 'http%3A%2F%2F192.0.2.1', 'x-folder': '%2FBooks', 'x-rename': '1' },
  })
  expect(progress.mock.calls.map(([p]) => p.stage)).toEqual(['optimizing', 'uploading'])
  expect(JSON.parse(localStorage.getItem(`crosspoint-book-sync:${prefs.host}`))?.['manual:Book.EPUB']).toBeUndefined()
})

it('records the reader filename for a manually sent download', async () => {
  await sendDownload('book.epub', { ...prefs, optimize: false })
  expect(JSON.parse(localStorage.getItem(`crosspoint-book-sync:${prefs.host}`))['manual:book.epub']).toEqual(expect.objectContaining({ name: 'Title - Author.epub' }))
})

it('records a manual send for the connected device ID', async () => {
  connect.mockResolvedValue({ base: 'http://192.0.2.1', status: { device: 'X3', deviceId: 'reader-a' } })
  await sendDownload('book.epub', { ...prefs, optimize: false })
  expect(JSON.parse(localStorage.getItem('crosspoint-book-sync:reader-a'))['manual:book.epub'].name).toBe('Title - Author.epub')
})

it('asks the native EPUB metadata parser for the name that a renamed download will use', async () => {
  expect(await plannedDownloadName('book.epub', prefs)).toBe('Title - Author.epub')
  expect(invoke).toHaveBeenCalledExactlyOnceWith('planned_download_name', { name: 'book.epub', rename: true })
  invoke.mockClear()
  expect(await plannedDownloadName('notes.md', prefs)).toBe('notes.md')
  expect(invoke).not.toHaveBeenCalled()
  expect(await plannedDownloadName('book.epub', { ...prefs, fixMetadata: true })).toBeNull()
  expect(invoke).not.toHaveBeenCalled()
})

it('does not use an unrelated picked file as an alias for a downloaded book', async () => {
  await sendFile(new File(['other book'], 'book.epub'), prefs)
  expect(JSON.parse(localStorage.getItem(`crosspoint-book-sync:${prefs.host}`))?.['manual:book.epub']).toBeUndefined()
})

it('shares a downloaded book transfer when manual and automatic sends overlap', async () => {
  const transferPrefs = { ...prefs, optimize: false }
  let finish
  invoke.mockImplementation(async command => command === 'send_download'
    ? new Promise(resolve => { finish = resolve })
    : 'book.epub')
  const automatic = sendDownload('book.epub', transferPrefs)
  const manual = sendDownload('book.epub', transferPrefs)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  expect(invoke.mock.calls.filter(([command]) => command === 'send_download')).toHaveLength(1)
  finish('book.epub')
  expect(await Promise.all([automatic, manual])).toEqual(['book.epub', 'book.epub'])
})

it('records a manual send that joins an automatic transfer', async () => {
  const transferPrefs = { ...prefs, optimize: false }
  let finish
  invoke.mockImplementation(async command => command === 'send_download'
    ? new Promise(resolve => { finish = resolve }) : undefined)
  const automatic = sendDownload('book.epub', transferPrefs, vi.fn(), false)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const manual = sendDownload('book.epub', transferPrefs)
  finish('Renamed.epub')
  await Promise.all([automatic, manual])
  expect(invoke.mock.calls.filter(([command]) => command === 'send_download')).toHaveLength(1)
  expect(JSON.parse(localStorage.getItem(`crosspoint-book-sync:${prefs.host}`))['manual:book.epub'].name).toBe('Renamed.epub')
})

it('does not share an in-flight transfer with a different reader at the same host', async () => {
  const transferPrefs = { ...prefs, optimize: false }
  const finishes = []
  invoke.mockImplementation(async command => command === 'send_download'
    ? new Promise(resolve => { finishes.push(resolve) }) : undefined)
  rememberReaderConnection(transferPrefs, { base: 'http://192.0.2.1', status: { deviceId: 'reader-a' } })
  const first = sendDownload('book.epub', transferPrefs, vi.fn(), false)
  await vi.waitFor(() => expect(finishes).toHaveLength(1))
  rememberReaderConnection(transferPrefs, { base: 'http://192.0.2.2', status: { deviceId: 'reader-b' } })
  const second = sendDownload('book.epub', transferPrefs)
  await vi.waitFor(() => expect(finishes).toHaveLength(2))
  expect(invoke.mock.calls.filter(([command]) => command === 'send_download').map(([, args]) => args.base)).toEqual(['http://192.0.2.1', 'http://192.0.2.2'])
  finishes[0]('A.epub')
  finishes[1]('B.epub')
  await Promise.all([first, second])
  expect(JSON.parse(localStorage.getItem('crosspoint-book-sync:reader-b'))['manual:book.epub'].name).toBe('B.epub')
})

it('keeps an optimized download shared until the upload finishes', async () => {
  const finishes = []
  invoke.mockImplementation(async command => {
    if (command === 'read_download') return [1, 2, 3]
    if (command === 'send_bytes') return new Promise(resolve => { finishes.push(resolve) })
    return 'book.epub'
  })
  const first = sendDownload('book.epub', prefs)
  await vi.waitFor(() => expect(finishes).toHaveLength(1))
  const second = sendDownload('book.epub', prefs)
  await new Promise(resolve => setTimeout(resolve, 0))
  const uploads = invoke.mock.calls.filter(([command]) => command === 'send_bytes').length
  for (const finish of finishes) finish('book.epub')
  expect(uploads).toBe(1)
  expect(await Promise.all([first, second])).toEqual(['book.epub', 'book.epub'])
})

it('does not restore a deleted download alias or share its old transfer with a replacement', async () => {
  const transferPrefs = { ...prefs, optimize: false }
  const finishes = []
  invoke.mockImplementation(async command => command === 'send_download'
    ? new Promise(resolve => { finishes.push(resolve) })
    : undefined)
  const old = sendDownload('book.epub', transferPrefs)
  await vi.waitFor(() => expect(finishes).toHaveLength(1))
  await removeDownload('book.epub')
  const replacement = sendDownload('book.epub', transferPrefs)
  await vi.waitFor(() => expect(finishes).toHaveLength(2))
  finishes[0]('Old title.epub')
  await old
  expect(JSON.parse(localStorage.getItem(`crosspoint-book-sync:${prefs.host}`))?.['manual:book.epub']).toBeUndefined()
  finishes[1]('New title.epub')
  await replacement
  expect(JSON.parse(localStorage.getItem(`crosspoint-book-sync:${prefs.host}`))['manual:book.epub']).toEqual(expect.objectContaining({ name: 'New title.epub' }))
})

it('clears a manual filename alias when its download is removed', async () => {
  await sendDownload('book.epub', { ...prefs, optimize: false })
  const other = { ...prefs, host: 'another-reader.local', optimize: false }
  await sendDownload('book.epub', other)
  await removeDownload('book.epub')
  expect(JSON.parse(localStorage.getItem(`crosspoint-book-sync:${prefs.host}`))['manual:book.epub']).toBeUndefined()
  expect(JSON.parse(localStorage.getItem(`crosspoint-book-sync:${other.host}`))['manual:book.epub']).toBeUndefined()
})

it('clears a deleted book alias when index writing fails after file removal', async () => {
  const transferPrefs = { ...prefs, optimize: false }
  await sendDownload('book.epub', transferPrefs)
  const generation = getDownloadGeneration('book.epub')
  invoke.mockImplementation(async command => {
    if (command === 'delete_download') throw new Error('index write failed')
    if (command === 'list_downloads') return []
  })
  await expect(removeDownload('book.epub')).rejects.toThrow('index write failed')
  expect(JSON.parse(localStorage.getItem(`crosspoint-book-sync:${prefs.host}`))['manual:book.epub']).toBeUndefined()
  expect(getDownloadGeneration('book.epub')).toBe(generation + 1)
})

it('keeps the book alias when deletion fails and the download remains', async () => {
  const transferPrefs = { ...prefs, optimize: false }
  await sendDownload('book.epub', transferPrefs)
  const generation = getDownloadGeneration('book.epub')
  invoke.mockImplementation(async command => {
    if (command === 'delete_download') throw new Error('file busy')
    if (command === 'list_downloads') return [{ name: 'book.epub' }]
  })
  await expect(removeDownload('book.epub')).rejects.toThrow('file busy')
  expect(JSON.parse(localStorage.getItem(`crosspoint-book-sync:${prefs.host}`))['manual:book.epub']).toBeDefined()
  expect(getDownloadGeneration('book.epub')).toBe(generation)
})

it.each([{ bytes: new Uint8Array([1, 2, 3]).buffer }, { bytes: [1, 2, 3] }])('reads downloads through IPC and uses the same optimizer without changing the saved original (%j)', async ({ bytes }) => {
  invoke.mockImplementation(async (command) => command === 'read_download' ? bytes : 'book.epub')
  await sendDownload('book.epub', prefs)
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(['read_download', 'send_bytes'])
  const [file, options] = optimizeEpub.mock.calls[0]
  expect(file.name).toBe('book.epub')
  expect([...new Uint8Array(await readBytes(file))]).toEqual([1, 2, 3])
  expect(options.device).toBe('X3')
  expect(JSON.parse(localStorage.getItem(`crosspoint-book-sync:${prefs.host}`))['manual:book.epub']).toEqual(expect.objectContaining({ name: 'book.epub' }))
})

it('keeps disabled optimization and non-EPUB downloads on the native send path', async () => {
  await sendDownload('book.epub', { ...prefs, optimize: false })
  await sendDownload('notes.md', prefs)
  expect(optimizeEpub).not.toHaveBeenCalled()
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(['send_download', 'send_download'])
  expect(invoke.mock.calls[0][1]).not.toHaveProperty('quality')
})

it('sends through the connection just verified by the Send screen', async () => {
  rememberReaderConnection(prefs, { base: 'http://192.0.2.9', status: { device: 'X4' } })
  await sendDownload('book.epub', { ...prefs, optimize: false })
  expect(connect).not.toHaveBeenCalled()
  expect(invoke).toHaveBeenCalledWith('send_download', expect.objectContaining({ base: 'http://192.0.2.9' }))
})

it('keeps an automatic download bound to the reader scanned before a connection change', async () => {
  const scanned = { base: 'http://192.0.2.1', status: { device: 'X3', deviceId: 'reader-a' } }
  rememberReaderConnection(prefs, { base: 'http://192.0.2.2', status: { device: 'X4', deviceId: 'reader-b' } })
  await sendBook('book.epub', { ...prefs, optimize: false }, vi.fn(), undefined, false, scanned)
  expect(invoke).toHaveBeenCalledWith('send_download', expect.objectContaining({ base: scanned.base }))
  expect(JSON.parse(localStorage.getItem('crosspoint-book-sync:reader-a') ?? '{}')['manual:book.epub']).toBeUndefined()
})

it('keeps a picked CrossPaper upload bound to its identity lookup', async () => {
  const checked = { base: 'http://192.0.2.1', status: { device: 'X3', deviceId: 'reader-a' } }
  rememberReaderConnection(prefs, { base: 'http://192.0.2.2', status: { device: 'X4', deviceId: 'reader-b' } })
  await sendFile(new File(['paper'], 'CrossPaper.epub'), { ...prefs, optimize: false }, vi.fn(), checked)
  expect(invoke.mock.calls[0][2].headers['x-base']).toBe(encodeURIComponent(checked.base))
})

it('reports a reader connection failure as a disconnection', async () => {
  connect.mockRejectedValueOnce(new Error('status timed out'))
  await expect(sendDownload('book.epub', { ...prefs, optimize: false })).rejects.toThrow("Couldn't reach your reader: status timed out")
  expect(invoke).not.toHaveBeenCalled()
})

it('sends picked non-EPUBs and disabled EPUBs unchanged', async () => {
  await sendFile(new File(['text'], 'notes.txt'), prefs)
  await sendFile(new File(['original'], 'book.epub'), { ...prefs, optimize: false })
  expect(optimizeEpub).not.toHaveBeenCalled()
  expect(invoke.mock.calls.map(([, bytes]) => new TextDecoder().decode(bytes))).toEqual(['text', 'original'])
})

it('does not silently upload the original when optimization fails', async () => {
  optimizeEpub.mockRejectedValue(new Error('Broken EPUB'))
  await expect(sendFile(new File(['bad'], 'book.epub'), prefs)).rejects.toThrow('Broken EPUB')
  expect(invoke).not.toHaveBeenCalled()
})

it('fetches covers through the app only for catalogs behind a login', () => {
  const open = { auth: { kind: 'none' } }
  const basic = { auth: { kind: 'basic', username: 'u', password: 'p' } }
  expect(needsAuthedImage(open, 'https://x.org/c.jpg')).toBe(false)
  expect(needsAuthedImage({}, 'https://x.org/c.jpg')).toBe(false)
  expect(needsAuthedImage(basic, 'https://x.org/c.jpg')).toBe(true)
  expect(needsAuthedImage(basic, 'data:image/png;base64,AAAA')).toBe(false)
  expect(needsAuthedImage(basic, undefined)).toBe(false)
})

it('fetches a cover once with the catalog credentials', async () => {
  invoke.mockResolvedValue('data:image/jpeg;base64,AAAA')
  const cat = { url: 'https://x.org/opds', auth: { kind: 'basic', username: 'u', password: 'p' } }
  expect(await image(cat, 'https://x.org/opds/cover/1')).toBe('data:image/jpeg;base64,AAAA')
  await image(cat, 'https://x.org/opds/cover/1')
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(invoke).toHaveBeenCalledWith('opds_image', { url: 'https://x.org/opds/cover/1', auth: cat.auth })
})

it('sends a catalog login only to the address of the catalog', async () => {
  const cat = { name: 'Home', url: 'https://x.org/opds', auth: { kind: 'basic', username: 'u', password: 'p' } }
  const entry = { title: 'Dune', authors: [] }
  const sent = () => invoke.mock.lastCall[1].auth
  await feed(cat, 'https://x.org/new')
  expect(sent()).toEqual(cat.auth)
  await download(cat, entry, { href: 'https://x.org/dune.epub' })
  expect(sent()).toEqual(cat.auth)
  for (const other of ['https://evil.org', 'https://x.org.evil.org', 'https://books.x.org', 'https://x.org:8443', 'http://x.org']) {
    await feed(cat, `${other}/new`)
    expect(sent()).toEqual({ kind: 'none' })
    await download(cat, entry, { href: `${other}/dune.epub` })
    expect(sent()).toEqual({ kind: 'none' })
    await image(cat, `${other}/c.jpg`)
    expect(sent()).toEqual({ kind: 'none' })
  }
  // Opened without the login above, so this catalog asks again with its own.
  await feed({ ...cat, url: 'https://books.x.org/opds' }, 'https://books.x.org/new')
  expect(sent()).toEqual(cat.auth)
})

it('keeps a public cover URL as is with a download, and drops a login-only one it cannot fetch', async () => {
  expect(await storedCover({ auth: { kind: 'none' } }, 'https://x.org/c.jpg')).toBe('https://x.org/c.jpg')
  expect(await storedCover({ auth: { kind: 'none' } }, undefined)).toBe(null)
  invoke.mockRejectedValueOnce('401')
  expect(await storedCover({ url: 'https://x.org/opds', auth: { kind: 'bearer', token: 't' } }, 'https://x.org/opds/cover/2')).toBe(null)
})

it('repairs before optimizing when asked, and names a repaired book from its metadata', async () => {
  const fixed = new File(['fixed'], 'repaired.epub')
  repairEpub.mockResolvedValue(fixed)
  await sendFile(new File(['original'], 'book.epub'), { ...prefs, fixMetadata: true, renameFromMetadata: false })
  expect(optimizeEpub.mock.calls[0][0]).toBe(fixed)
  // The ID is of the book the user has in their library, not of the repaired copy.
  expect(optimizeEpub.mock.calls[0][1].originalId).toBe(SparkMD5.hash('original'))
  expect(invoke.mock.calls[0][2].headers['x-rename']).toBe('1')
  expect(JSON.parse(localStorage.getItem(`crosspoint-book-sync:${prefs.host}`))?.['manual:book.epub']).toBeUndefined()
})

it('sends the original, under its own name, when the repair gives up or optimizing is off', async () => {
  repairEpub.mockResolvedValue(null)
  const file = new File(['original'], 'book.epub')
  await sendFile(file, { ...prefs, fixMetadata: true, renameFromMetadata: false })
  expect(optimizeEpub.mock.calls[0][0]).toBe(file)
  expect(invoke.mock.calls[0][2].headers['x-rename']).toBeUndefined()
  await sendFile(file, { ...prefs, optimize: false, fixMetadata: true })
  expect(repairEpub).toHaveBeenCalledTimes(1)
})

it.each(['import', 'shelf'])('checks the resident ACSM file before fetching it from the %s', async source => {
  const token = new TextEncoder().encode('acsm')
  invoke.mockImplementation(async command => {
    if (command === 'read_download') return token
    throw new Error('Already on your reader')
  })
  residentBytes.mockResolvedValueOnce(new Uint8Array([0])).mockResolvedValueOnce(token)
  fulfillAcsm.mockResolvedValue({ title: 'Fetched Book' })
  const name = 'Book.ACSM'
  const book = source === 'shelf' ? name : new File([token], name)
  const send = () => sendBook(book, prefs, vi.fn(), source === 'import' ? 'import-id' : undefined)
  await expect(send()).rejects.toThrow(/different Book.ACSM/)
  expect(fulfillAcsm).not.toHaveBeenCalled()
  expect(await send()).toMatchObject({ name, fetched: 'Fetched Book' })
  expect(fulfillAcsm).toHaveBeenCalledWith(expect.objectContaining({ path: '/Books/Book.ACSM', reader: prefs.host }))
  expect(readable({ acquisitions: [{ href: `https://catalog/${name}?item=1` }] })[0].label).toBe('ACSM')
})

it('recognizes an ACSM link without a filename extension', () => {
  for (const mime of ['application/acsm', 'application/vnd.adobe.adept+xml']) {
    expect(readable({ acquisitions: [{ href: '/fulfill', mime: mime + '; charset=utf-8' }] })[0].label).toBe('ACSM')
  }
})

it('checks the original reader path after a failed fetch even when Save to changed', async () => {
  const bytes = new Uint8Array([1, 2])
  const file = new File([bytes], 'Book.acsm')
  previousJob.mockReturnValue({ reader: prefs.host, path: '/Original/Book.acsm', final: { state: 'error' } })
  residentBytes.mockResolvedValueOnce(bytes)
  fulfillAcsm.mockResolvedValue({ title: 'Book' })
  await sendBook(file, prefs, vi.fn(), 'import-id')
  expect(residentBytes).toHaveBeenCalledWith('http://192.0.2.1', '/Original/Book.acsm')
  expect(invoke).not.toHaveBeenCalled()
  expect(fulfillAcsm).toHaveBeenCalledWith(expect.objectContaining({ path: '/Original/Book.acsm' }))
})

it('refuses to resume a pending path-only job after the reader copy was replaced', async () => {
  previousJob.mockReturnValue({ reader: prefs.host, path: '/Original/Book.acsm', id: 7, final: null })
  residentBytes.mockResolvedValueOnce(new Uint8Array([2]))
  await expect(sendBook(new File([new Uint8Array([1])], 'Book.acsm'), prefs, vi.fn(), 'import-id')).rejects.toThrow(/different Book.acsm/)
  expect(fulfillAcsm).not.toHaveBeenCalled()
})

it('reuses a shelf completion only while the downloaded bytes match', async () => {
  const name = 'Book.acsm'
  let bytes = new Uint8Array([1])
  invoke.mockImplementation(async command => command === 'read_download' ? bytes : name)
  fulfillAcsm.mockResolvedValue({ title: 'Book' })
  await sendBook(name, prefs)
  const first = fulfillAcsm.mock.calls[0][0]
  previousJob.mockReturnValue({ ...first, id: 5, final: { state: 'done' } })
  await sendBook(name, prefs)
  expect(invoke.mock.calls.filter(([command]) => command === 'send_bytes')).toHaveLength(1)
  bytes = new Uint8Array([2])
  await sendBook(name, prefs)
  expect(invoke.mock.calls.filter(([command]) => command === 'send_bytes')).toHaveLength(2)
  expect(fulfillAcsm.mock.calls[2][0].fingerprint).not.toBe(first.fingerprint)
  expect(forgetImport).toHaveBeenCalledWith(first.owner)
})

it('recovers a pending Browse download after relaunch and forgets a removed shelf file', async () => {
  const first = await import('./catalogs.js')
  const key = first.browseRetryKey('catalog', 'entry', '/fulfill?ticket=example')
  first.rememberBrowseCopy('Book.acsm', key)
  vi.resetModules()
  const reopened = await import('./catalogs.js')
  expect(reopened.pendingBrowseCopy(key)).toBe('Book.acsm')
  await reopened.removeDownload('Book.acsm')
  vi.resetModules()
  expect((await import('./catalogs.js')).pendingBrowseCopy(key)).toBeUndefined()
})

it("sends the next search straight to the catalog's search address", async () => {
  const cat = { url: 'https://library.example/opds', auth: { kind: 'none' } }
  const template = 'https://library.example/opds/search{?query}'
  invoke.mockResolvedValue({ entries: [], search_template: template })
  await search(cat, 'dune')
  await search(cat, 'emma')
  expect(invoke.mock.calls.map(([, args]) => args.template)).toEqual([null, template])
})
