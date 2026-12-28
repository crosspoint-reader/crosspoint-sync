// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { savedPlace, syncPlace } from './position.js'
import { usePosition } from './usePosition.js'

vi.mock('./position.js', async original => ({ ...await original(), syncPlace: vi.fn() }))

const at = (progress, percentage) => ({ progress, percentage, timestamp: 1 })
const [first, second, remote] = [at('/body/DocFragment[1]/a', 0.1), at('/body/DocFragment[1]/b', 0.2), at('/body/DocFragment[1]/c', 0.5)]
const setTarget = vi.fn(), warn = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  syncPlace.mockResolvedValue({})
  localStorage.setItem('place', JSON.stringify(first))
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear() })

const full = () => vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('full') })
async function open(session = {}) {
  const book = { state: { key: 'place', session }, initial: first, ends: [1] }
  const hook = renderHook(() => usePosition(book, setTarget, warn))
  await act(async () => {})
  return hook
}
const online = () => act(async () => { window.dispatchEvent(new Event('online')) })

it('stays on the page when storage is full and saves it once there is room', async () => {
  const { result } = await open()
  const storage = full()
  act(() => result.current.save(second))
  expect(result.current.status).toBe('Sync failed · Retry')
  expect(warn).toHaveBeenCalledWith('Could not save your place. Check available storage.')
  expect(result.current.place.current).toMatchObject({ progress: second.progress })

  // The server only knows the page before this one.
  syncPlace.mockResolvedValue({ position: first })
  await online()
  expect(setTarget).not.toHaveBeenCalled()
  expect(result.current.status).toBe('Sync failed · Retry')

  storage.mockRestore()
  syncPlace.mockResolvedValue({})
  await online()
  expect(savedPlace('place')).toMatchObject({ progress: second.progress, pending: true })
  expect(result.current.status).toBe('Synced')
})

it('stays on a page turned during a sync that could not be saved', async () => {
  const { result } = await open()
  let answer
  syncPlace.mockReturnValue(new Promise(resolve => { answer = resolve }))
  await online()
  full()
  act(() => result.current.save(second))
  await act(async () => answer({ position: first }))
  expect(setTarget).not.toHaveBeenCalled()
})

it('saves the last page of a book without an account on closing', async () => {
  const { result, unmount } = await open(null)
  const storage = full()
  act(() => result.current.save(second))
  storage.mockRestore()
  unmount()
  expect(savedPlace('place')).toMatchObject({ progress: second.progress })
})

it.each([['the other device', true, remote], ['this device', false, first]])('asks again until the place of %s is saved', async (_, choice, chosen) => {
  syncPlace.mockResolvedValue({ conflict: remote })
  const { result } = await open()
  const storage = full()
  act(() => { try { result.current.resolve(choice) } catch { /* what a tap would report */ } })
  expect(result.current.conflict).toEqual(remote)
  expect(warn).toHaveBeenCalled()

  storage.mockRestore()
  syncPlace.mockResolvedValue({})
  await act(async () => result.current.resolve(choice))
  expect(result.current.conflict).toBeFalsy()
  expect(result.current.status).toBe('Synced')
  expect(savedPlace('place')).toMatchObject({ progress: chosen.progress })
})

it('reading on after resuming at another device keeps where that came from', async () => {
  const chosen = { ...remote, device_id: 'abs', timestamp: 9 }
  syncPlace.mockResolvedValue({ conflict: chosen })
  const { result } = await open()
  act(() => result.current.resolve(true))
  act(() => result.current.save(second))
  expect(savedPlace('place')).toMatchObject({ progress: second.progress, pending: true, from: 'abs:9' })
  act(() => result.current.save(first)) // and the page after that
  expect(savedPlace('place')).toMatchObject({ progress: first.progress, from: 'abs:9' })
})
