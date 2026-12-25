// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('./api.js', () => ({ ipcBytes: async () => new Uint8Array([1, 2]) }))
import { invoke } from '@tauri-apps/api/core'
import { addImport, clearQueuedCrossPaper, readImport, trackQueuedCrossPaper, watchImports, newEpub } from './importQueue.js'
let stop
beforeEach(() => { vi.useFakeTimers(); invoke.mockReset(); localStorage.clear() })
afterEach(() => { stop?.(); vi.useRealTimers() })
it('discovers cold-start imports and later incoming files without navigating for removals', async () => {
  let entries = [{ id: 'one', name: 'Book.acsm', size: 2 }]
  invoke.mockImplementation(async command => { if (command === 'list_imports') return entries; throw Error(command) })
  const incoming = vi.fn(), error = vi.fn(), changed = vi.fn()
  window.addEventListener('crosspoint-imports-changed', changed)
  stop = watchImports(incoming, error)
  await vi.advanceTimersByTimeAsync(0)
  expect(incoming).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1500)
  expect(incoming).toHaveBeenCalledTimes(1)
  entries = [...entries, { id: 'two', name: 'Notes.md', size: 2 }]
  await vi.advanceTimersByTimeAsync(1500)
  expect(incoming).toHaveBeenCalledTimes(2)
  entries = []
  await vi.advanceTimersByTimeAsync(1500)
  expect(incoming).toHaveBeenCalledTimes(2)
  expect(changed).toHaveBeenCalledTimes(3)
  expect(error).not.toHaveBeenCalled()
  window.removeEventListener('crosspoint-imports-changed', changed)
})
it('ignores a pending poll after the observer unmounts', async () => {
  let resolve
  invoke.mockImplementation(() => new Promise(done => { resolve = done }))
  const incoming = vi.fn()
  stop = watchImports(incoming, vi.fn())
  stop()
  resolve([{ id: 'late', name: 'Late.txt', size: 2 }])
  await vi.advanceTimersByTimeAsync(0)
  expect(incoming).not.toHaveBeenCalled()
})
it.each([new Uint8Array([1, 2]).buffer, [1, 2]])('reads raw and JSON native byte responses into a named file', async bytes => {
  invoke.mockResolvedValue(bytes)
  const file = await readImport({ id: 'one', name: 'Shared.epub' })
  expect(file.name).toBe('Shared.epub')
  expect(file.size).toBe(2)
})

it('clears only app-created queued editions after confirmed delivery', async () => {
  const session = { server: 'https://sync.test', username: 'reader' }
  const name = 'CrossPaper Dec 18 2026.epub'
  localStorage.removeItem('crosspoint-queued-crosspaper')
  trackQueuedCrossPaper(session, name, 'app-paper')
  invoke.mockImplementation(async command => command === 'list_imports'
    ? [{ id: 'app-paper', name }, { id: 'user-file', name }] : undefined)
  expect(await clearQueuedCrossPaper({ ...session, username: 'other' }, name)).toBe(0)
  expect(await clearQueuedCrossPaper(session, name)).toBe(1)
  expect(invoke.mock.calls.filter(([command]) => command === 'remove_import')).toEqual([['remove_import', { id: 'app-paper' }]])
  expect(await clearQueuedCrossPaper(session, name)).toBe(0)
})

it('retains a queued edition marker when removing the import fails', async () => {
  const session = { server: 'https://sync.test', username: 'reader' }
  const name = 'CrossPaper Dec 18 2026.epub'
  localStorage.removeItem('crosspoint-queued-crosspaper')
  trackQueuedCrossPaper(session, name, 'app-paper')
  let fail = true
  invoke.mockImplementation(async command => {
    if (command === 'list_imports') return [{ id: 'app-paper', name }]
    if (command === 'remove_import' && fail) throw new Error('busy')
  })
  await expect(clearQueuedCrossPaper(session, name)).rejects.toThrow('busy')
  fail = false
  expect(await clearQueuedCrossPaper(session, name)).toBe(1)
})

it('keeps an edition queued while an earlier cleanup is in progress', async () => {
  const session = { server: 'https://sync.test', username: 'reader' }
  const name = 'CrossPaper Dec 18 2026.epub'
  localStorage.removeItem('crosspoint-queued-crosspaper')
  trackQueuedCrossPaper(session, name, 'first')
  let finishListing
  invoke.mockImplementation(async command => command === 'list_imports'
    ? new Promise(resolve => { finishListing = resolve }) : undefined)
  const cleaning = clearQueuedCrossPaper(session, name)
  await vi.waitFor(() => expect(finishListing).toBeTypeOf('function'))
  trackQueuedCrossPaper(session, name, 'second')
  finishListing([{ id: 'first', name }])
  expect(await cleaning).toBe(1)
  invoke.mockImplementation(async command => command === 'list_imports' ? [{ id: 'second', name }] : undefined)
  expect(await clearQueuedCrossPaper(session, name)).toBe(1)
})

it('does not take a file still waiting from an earlier launch as incoming', async () => {
  let entries = [{ id: 'one', name: 'Book.epub', size: 2 }]
  invoke.mockImplementation(async () => entries)
  const launch = async () => {
    stop?.()
    const incoming = vi.fn()
    stop = watchImports(incoming, vi.fn())
    await vi.advanceTimersByTimeAsync(0)
    return incoming.mock.calls.flat(2).map(e => e.id)
  }
  expect(await launch()).toEqual(['one'])
  expect(await launch()).toEqual([])
  entries = [...entries, { id: 'two', name: 'New.epub', size: 2 }]
  expect(await launch()).toEqual(['two'])
})

it('reads an EPUB that came in alone', () => {
  expect(newEpub([{ id: 'a', name: 'Harbour.epub' }])).toEqual({ id: 'a', name: 'Harbour.epub' })
  expect(newEpub([{ id: 'b', name: 'Notes.md' }])).toBe(null)
  expect(newEpub([{ id: 'c', name: 'One.epub' }, { id: 'd', name: 'Two.epub' }])).toBe(null)
})

it('does not take a file added in the app as incoming, also when it is listed before its id is known', async () => {
  let entries = [], finish
  invoke.mockImplementation(command => command === 'add_import' ? new Promise(resolve => { finish = resolve }) : Promise.resolve(entries))
  const incoming = vi.fn()
  stop = watchImports(incoming, vi.fn())
  await vi.advanceTimersByTimeAsync(0)
  const added = addImport(new File(['book'], 'Mine.epub'))
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  entries = [{ id: 'mine', name: 'Mine.epub', size: 4 }]
  await vi.advanceTimersByTimeAsync(3000)
  finish(entries[0])
  await added
  await vi.advanceTimersByTimeAsync(3000)
  expect(incoming).not.toHaveBeenCalled()
  entries = [...entries, { id: 'shared', name: 'Shared.epub', size: 4 }]
  await vi.advanceTimersByTimeAsync(3000)
  expect(incoming).toHaveBeenCalledExactlyOnceWith([entries[1]])
})

it('does not take a file added in the app as incoming after a restart before the next check', async () => {
  const entry = { id: 'mine', name: 'Mine.epub', size: 4 }
  invoke.mockImplementation(async command => command === 'add_import' ? entry : [entry])
  await addImport(new File(['book'], 'Mine.epub'))
  vi.resetModules() // a new launch remembers only what was stored
  const incoming = vi.fn()
  stop = (await import('./importQueue.js')).watchImports(incoming, vi.fn())
  await vi.advanceTimersByTimeAsync(0)
  expect(invoke).toHaveBeenLastCalledWith('list_imports')
  expect(incoming).not.toHaveBeenCalled()
})
