// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { marks, syncTime } from './annotations.js'
import { useReadingTime } from './platform.js'

vi.mock('./annotations.js', async original => ({ ...await original(), syncTime: vi.fn(async () => {}) }))

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear() })

it('keeps the reading time for later and closes the book when storage is full', () => {
  vi.useFakeTimers()
  syncTime.mockResolvedValue()
  const state = { key: 'book', session: {}, document: 'a'.repeat(32) }
  const { unmount } = renderHook(() => useReadingTime(state, { current: true }))
  const flush = () => window.dispatchEvent(new Event('reader-time-flush'))
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('full') })
  vi.advanceTimersByTime(20_000)
  flush()
  storage.mockRestore()
  flush()
  expect(marks('book:time')).toMatchObject([{ seconds: 20 }])

  window.dispatchEvent(new Event('reader-active'))
  vi.advanceTimersByTime(20_000)
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('full') })
  expect(unmount).not.toThrow()
})
