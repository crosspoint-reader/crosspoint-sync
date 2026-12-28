// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import { api, loadSession, readerKey } from '../api.js'
import { matchBook, origin, readerState, reconcile, retryPositions, savedPlace, syncPlace } from './position.js'
import { itemId, editMark, marks, syncMarks, syncTime } from './annotations.js'

vi.mock('../api.js', async original => ({
  ...await original(), loadSession: vi.fn(),
  api: { readerPositions: vi.fn(), savePosition: vi.fn(), readerChanges: vi.fn(), saveReaderItems: vi.fn(), saveReadingTime: vi.fn() },
}))
const session = { username: 'reader', server: 'https://test.local', key: 'private' }
const state = readerState(session, 'Harbour.epub', { title: 'Crossing' }, [])
const { key, document } = state
const place = (percentage, timestamp) => ({ percentage, timestamp, progress: 'p' + percentage })
const save = value => localStorage.setItem(key, JSON.stringify(value))
beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('localStorage', new JSDOM('', { url: 'https://local.test' }).window.localStorage)
  loadSession.mockReturnValue(session)
  api.readerPositions.mockResolvedValue({ devices: [] })
  api.savePosition.mockResolvedValue({ document, timestamp: 20 })
})

it('uses firmware filename hashes and only unambiguous library matches', () => {
  expect(document).toBe('01f2ce024caa5f57c1665a0e9514f2ff')
  const file = { name: 'different.epub', title: 'Test', author: 'Author' }
  const book = { title: 'test', author: 'Author', document: 'other' }
  expect(matchBook([book], file)).toEqual(book)
  expect(matchBook([book, book], file)).toBeNull()
  expect(matchBook([{ ...book, author: 'Other' }], file)).toBeNull()
  expect(matchBook([{ ...book, author: null }], { ...file, author: undefined })).toEqual({ ...book, author: null })
  expect(matchBook([{ ...book, author: null }], file)).toBeNull()
  expect(matchBook([{ ...book, title: '', author: null }], { name: 'x.epub' })).toBeNull()
  expect(readerKey({ ...session, username: 'other' }, document)).not.toBe(key)
})

it.each([
  [null, null, 'keep'], [null, place(.5, 10), 'pull'], [null, place(.3), 'pull'],
  [place(.5, 10), null, 'keep'], [place(.5, 10), place(.7, 11), 'pull'],
  [place(.5, 10), place(.7, 9), 'keep'], [place(.5, 10), place(.4, 11), 'choose'],
  [place(.5, 10), place(.7, 10), 'choose'], [place(.5, 10), place(.4), 'choose'],
  [place(.5), place(.3, 10), 'choose'], [place(.4), place(.5), 'choose'],
  [place(.6, 8), place(0, 10), 'choose'],
  [{ ...place(0, 11), pending: true }, place(.7, 10), 'choose'],
  [{ ...place(.6, 11), pending: true }, place(.5, 10), 'push'],
  [{ ...place(.6, 11), pending: true }, place(.7, 11), 'choose'],
  [{ ...place(.6, 11), pending: true }, place(.7, 12), 'choose'],
  [{ ...place(.6, 11), pending: true }, place(.7), 'choose'],
  // Read on from the audiobook's place: only a new one from it is a conflict.
  [{ ...place(.6, 11), pending: true, from: 'abs:10' }, { ...place(.7, 10), device_id: 'abs' }, 'push'],
  [{ ...place(.6, 11), pending: true, from: 'abs:10' }, { ...place(.7, 12), device_id: 'abs' }, 'choose'],
  [{ ...place(.6, 11), pending: true, from: 'abs:10' }, { ...place(.7, 10), device_id: 'x4' }, 'choose'],
])('orders reader %j against server %j', (local, remote, expected) => {
  expect(reconcile(local, remote, 'phone')).toBe(expected)
})

it('a fresh reader only pulls and never registers a position at the cover', async () => {
  await syncPlace(state)
  expect(savedPlace(key)).toBeNull()
  api.readerPositions.mockResolvedValue({ devices: [place(.6, 14)] })
  await syncPlace(state)
  expect(savedPlace(key)).toEqual(place(.6, 14))
  expect(api.savePosition).not.toHaveBeenCalled()
})

it('remembers which place it pulled', async () => {
  const remote = { ...place(.6, 14), device_id: 'abs' }
  api.readerPositions.mockResolvedValue({ devices: [remote] })
  await syncPlace(state)
  expect(origin(savedPlace(key))).toBe(origin(remote))
})

it('keeps a page turn made during a pull and queues a later push behind a waiting one', async () => {
  const pull = Promise.withResolvers()
  api.readerPositions.mockReturnValueOnce(pull.promise)
  const opening = syncPlace(state)
  await vi.waitFor(() => expect(api.readerPositions).toHaveBeenCalled())
  save({ ...place(.3, 10), pending: true })
  pull.resolve({ devices: [place(.6, 14)] })
  expect(await opening).toBeUndefined()
  const put = Promise.withResolvers()
  api.savePosition.mockReturnValueOnce(put.promise)
  const first = syncPlace(state)
  await vi.waitFor(() => expect(api.savePosition).toHaveBeenCalled())
  save({ ...place(.8, 20), pending: true })
  const second = syncPlace(state)
  expect(api.savePosition).toHaveBeenCalledTimes(1)
  put.resolve({ document, timestamp: 10 })
  await first
  await second
  expect(savedPlace(key)).toEqual(place(.8, 20))
  expect(api.savePosition).toHaveBeenCalledTimes(2)
})

it('retains offline time and retries only the signed-in account on reconnect', async () => {
  save({ ...place(.5, 18), pending: true, metadata: state.metadata })
  api.savePosition.mockRejectedValueOnce(Error('offline'))
  await expect(syncPlace(state)).rejects.toThrow('offline')
  await retryPositions({ ...session, username: 'other' })
  expect(savedPlace(key).pending).toBe(true)
  await retryPositions(session)
  expect(api.savePosition).toHaveBeenLastCalledWith(session, expect.objectContaining({ timestamp: 18, metadata: state.metadata }))
  expect(savedPlace(key).pending).toBeUndefined()
})

it('leaves the place of a removed book for when it is opened again', async () => {
  save({ ...place(.5, 18), pending: true, removed: true })
  await retryPositions(session)
  expect(api.savePosition).not.toHaveBeenCalled()
  await syncPlace(state)
  expect(api.savePosition).toHaveBeenCalledWith(session, expect.objectContaining({ timestamp: 18, metadata: state.metadata }))
  expect(savedPlace(key)).toEqual({ progress: 'p0.5', percentage: .5, timestamp: 20 })
})

it('publishes the identity of the reader that saved a new place', async () => {
  localStorage.setItem('crosspoint-reader-id', 'phone')
  save({ ...place(.5, 18), pending: true })
  const event = vi.fn()
  window.addEventListener('crosspoint-position-saved', event, { once: true })
  await syncPlace(state)
  expect(event.mock.calls[0][0].detail).toMatchObject({ device: 'CrossPoint Sync', device_id: 'phone' })
})

it('keeps edits to a bookmark made while an acknowledgement is pending', async () => {
  const k = key + ':bookmarks'
  const id = await itemId('/body/DocFragment[1]/body/p[16]/text()[1].69')
  expect(id).toBe('96e0c0da9ca96a9e')
  editMark(k, { id, name: 'First' })
  api.readerChanges.mockResolvedValue({ sync_version: 2, items: [{ id, name: 'First' }] })
  api.saveReaderItems.mockImplementationOnce(() => {
    editMark(k, { id, name: 'Second' })
    return { accepted: 1 }
  })
  await syncMarks(state, 'bookmarks')
  expect(marks(k)).toEqual([{ id, name: 'Second', pending: true }])
})

it('sends a newer edit only after the one on its way', async () => {
  const k = key + ':clippings'
  let finish
  api.readerChanges.mockResolvedValue({ sync_version: 2, items: [] })
  api.saveReaderItems.mockImplementationOnce(() => new Promise(done => { finish = () => done({ accepted: 1 }) })).mockResolvedValue({ accepted: 1 })
  editMark(k, { id: 'c1', note: 'A' })
  const first = syncMarks(state, 'clippings')
  await vi.waitFor(() => expect(finish).toBeTruthy())
  editMark(k, { id: 'c1', note: 'B' })
  const second = syncMarks(state, 'clippings')
  await new Promise(done => setTimeout(done))
  expect(api.saveReaderItems).toHaveBeenCalledTimes(1)
  finish()
  await Promise.all([first, second])
  expect(api.saveReaderItems.mock.calls.map(call => call[3][0].note)).toEqual(['A', 'B'])
})

it('does not send an accepted clipping again when loading the list fails', async () => {
  const k = key + ':clippings'
  editMark(k, { id: 'c1', note: 'Old' })
  api.readerChanges.mockResolvedValueOnce({ sync_version: 2, items: [] }).mockRejectedValueOnce(Error('offline'))
  api.saveReaderItems.mockResolvedValue({ accepted: 1 })
  await expect(syncMarks(state, 'clippings')).rejects.toThrow('offline')
  expect(marks(k)).toEqual([{ id: 'c1', note: 'Old', draft: 'Old' }])
  api.readerChanges.mockResolvedValue({ sync_version: 2, items: [{ id: 'c1', note: 'New', revision: 2 }] })
  await syncMarks(state, 'clippings')
  expect(api.saveReaderItems).toHaveBeenCalledTimes(1)
  // Both notes are kept, also by later syncs, until one is chosen or the server has this one.
  await syncMarks(state, 'clippings')
  expect(marks(k)).toEqual([{ id: 'c1', note: 'New', revision: 2, draft: 'Old' }])
  api.readerChanges.mockResolvedValue({ sync_version: 2, items: [{ id: 'c1', note: 'Old', revision: 3 }] })
  await syncMarks(state, 'clippings')
  expect(marks(k)).toEqual([{ id: 'c1', note: 'Old', revision: 3 }])
})

it('uploads a clipping with its note and drops one deleted elsewhere', async () => {
  editMark(key + ':clippings', { id: 'c1', text: 'Mine', note: 'My note' })
  const saved = { id: 'c1', text: 'Mine', note: 'My note', revision: 4 }
  api.readerChanges.mockResolvedValueOnce({ sync_version: 2, items: [] })
    .mockResolvedValueOnce({ sync_version: 2, items: [saved, { id: 'c2', deleted: 1 }] })
  api.saveReaderItems.mockResolvedValueOnce({ accepted: 1 })
  await syncMarks(state, 'clippings')
  expect(api.saveReaderItems).toHaveBeenCalledWith(session, 'clippings', state.document, [{ id: 'c1', text: 'Mine', note: 'My note', pending: true }])
  expect(marks(key + ':clippings')).toEqual([saved])
})

it('drops clippings the server no longer has', async () => {
  localStorage.setItem(key + ':clippings', JSON.stringify([{ id: 'c1', text: 'Removed with its book', revision: 4 }]))
  api.readerChanges.mockResolvedValue({ sync_version: 2, items: [] })
  await syncMarks(state, 'clippings')
  expect(marks(key + ':clippings')).toEqual([])
})

it('only drops acknowledged reading sessions', async () => {
  localStorage.setItem('crosspoint-reader-id', 'phone')
  localStorage.setItem(key + ':time', JSON.stringify([{ session_id: '1' }, { session_id: '2' }]))
  api.saveReadingTime.mockResolvedValue({ accepted_session_ids: ['1'] })
  await expect(syncTime(state)).rejects.toThrow()
  expect(marks(key + ':time')).toEqual([{ session_id: '2' }])
})

it('notifies the signed-in account after reading time is uploaded', async () => {
  localStorage.setItem('crosspoint-reader-id', 'phone')
  localStorage.setItem(key + ':time', JSON.stringify([{ session_id: '1' }]))
  api.saveReadingTime.mockResolvedValue({ accepted_session_ids: ['1'] })
  const saved = vi.fn()
  window.addEventListener('crosspoint-reading-time-saved', saved, { once: true })
  await syncTime(state)
  expect(saved).toHaveBeenCalledOnce()
  expect(saved.mock.calls[0][0].detail).toEqual({ server: session.server, username: session.username })
})

it('stops sending reading-time batches after sign-out', async () => {
  localStorage.setItem('crosspoint-reader-id', 'phone')
  localStorage.setItem(key + ':time', JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ session_id: String(i) }))))
  api.saveReadingTime.mockImplementationOnce(async (_, __, batch) => {
    loadSession.mockReturnValue(null)
    return { accepted_session_ids: batch.map(item => item.session_id) }
  })
  await syncTime(state)
  expect(api.saveReadingTime).toHaveBeenCalledTimes(1)
})

it('never applies a conflict choice to another position on retry', async () => {
  save({ ...place(.3, 15), pending: true, confirmed: true })
  const remote = place(.8, 12)
  api.readerPositions.mockResolvedValue({ devices: [remote] })
  expect(await syncPlace(state, place(.6, 10))).toEqual({ conflict: remote })
  expect(api.savePosition).not.toHaveBeenCalled()
  await syncPlace(state, remote)
  expect(api.savePosition).toHaveBeenCalledOnce()
})

it('does not restore marks after logout', async () => {
  api.readerChanges.mockImplementationOnce(() => {
    loadSession.mockReturnValue(null)
    return { sync_version: 2, items: [{ id: 'private' }] }
  })
  await syncMarks(state, 'bookmarks')
  expect(marks(key + ':bookmarks')).toEqual([])
})
