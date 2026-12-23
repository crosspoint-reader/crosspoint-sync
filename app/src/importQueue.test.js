// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('./api.js', () => ({ ipcBytes: async () => new Uint8Array([1, 2]) }))
import { invoke } from '@tauri-apps/api/core'
import { clearQueuedCrossPaper, readImport, trackQueuedCrossPaper, watchImports, newEpub } from './importQueue.js'
let stop
beforeEach(() => { vi.useFakeTimers(); invoke.mockReset() })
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

it('reads a newly opened EPUB once, and not files already handled or several at once', () => {
  localStorage.clear()
  expect(newEpub([{ id: 'a', name: 'Harbour.epub' }])).toEqual({ id: 'a', name: 'Harbour.epub' })
  expect(newEpub([{ id: 'a', name: 'Harbour.epub' }])).toBe(null)
  expect(newEpub([{ id: 'b', name: 'Notes.md' }])).toBe(null)
  expect(newEpub([{ id: 'c', name: 'One.epub' }, { id: 'd', name: 'Two.epub' }])).toBe(null)
})
