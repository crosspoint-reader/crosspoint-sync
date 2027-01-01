// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, renderHook } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import { applyTheme, hidePage, usePaper } from './theme.js'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => {}) }))
vi.mock('./api.js', () => ({ isApp: true }))

const theme = () => document.documentElement.dataset.theme
const ios = () => invoke.mock.lastCall[1]

let dark = false
beforeEach(() => {
  dark = false
  vi.useFakeTimers()
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)')
  window.matchMedia = () => ({ matches: dark })
  localStorage.setItem('crosspoint-theme', 'light')
  applyTheme('light')
  invoke.mockClear()
})
afterEach(() => { cleanup(); vi.runAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear() })

it("gives the status bar a book's paper, and the app's own colors when the book closes", () => {
  const { rerender, unmount } = renderHook(({ name }) => usePaper(name), { initialProps: { name: 'Automatic' } })
  expect(invoke).not.toHaveBeenCalled()

  rerender({ name: 'Slate' })
  expect(ios()).toEqual({ pref: 'light', paper: 'dark', page: '#2e3136' })
  // The sheets and menus stay light.
  expect(theme()).toBe('light')
  applyTheme('light')
  expect(ios()).toEqual({ pref: 'light', paper: 'dark', page: '#2e3136' })

  rerender({ name: 'Cream' })
  expect(ios()).toEqual({ pref: 'light', paper: 'light', page: '#faf4e6' })
  unmount()
  expect(ios()).toEqual({ pref: 'light', paper: null, page: '#f6f6f8' })
  expect(localStorage.getItem('crosspoint-theme')).toBe('light')
})

it("keeps the system's brightness, which iOS mixes up with the paper's", () => {
  localStorage.setItem('crosspoint-theme', 'system')
  applyTheme('system')
  const { unmount } = renderHook(() => usePaper('Black'))
  dark = true // iOS now says the paper's
  applyTheme('system')
  expect(theme()).toBe('light')
  unmount()
  expect(theme()).toBe('light')
  expect(ios()).toEqual({ pref: 'system', paper: null, page: '#f6f6f8' })
  // The system went dark while the book was open, so nothing changes when iOS takes the paper's back.
  vi.runAllTimers()
  expect(theme()).toBe('dark')
})

it('follows the system on other devices while a book is open', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 16; Pixel 8)')
  localStorage.setItem('crosspoint-theme', 'system')
  window.CrossPointTheme = { apply: vi.fn() }
  applyTheme('system')
  expect(window.CrossPointTheme.apply).toHaveBeenLastCalledWith('system', false, '#f6f6f8')
  renderHook(() => usePaper('Cream'))
  dark = true
  applyTheme('system')
  expect(theme()).toBe('dark')
  expect(window.CrossPointTheme.apply).toHaveBeenLastCalledWith('system', false, '#faf4e6')
  delete window.CrossPointTheme
})

it("follows the system when it turns dark while a book is open, as told by the app's window", () => {
  const told = detail => window.dispatchEvent(new CustomEvent('crosspoint-appearance', { detail }))
  localStorage.setItem('crosspoint-theme', 'system')
  applyTheme('system')
  told(true) // without a paper the page sees it itself
  expect(theme()).toBe('light')
  const { unmount } = renderHook(() => usePaper('Cream'))
  told(true)
  expect(theme()).toBe('dark')
  expect(ios()).toEqual({ pref: 'system', paper: 'light', page: '#faf4e6' })
  told(false)
  expect(theme()).toBe('light')
  told(true)
  unmount()
  expect(ios()).toEqual({ pref: 'system', paper: null, page: '#000000' })
})

it("has the app's own colors around a sheet that is typed in, as it hides the page", () => {
  applyTheme('dark') // could not be saved, so 'light' is still stored
  renderHook(() => usePaper('Cream'))
  hidePage(true)
  expect(ios()).toEqual({ pref: 'dark', paper: null, page: '#000000' })
  hidePage(false)
  expect(ios()).toEqual({ pref: 'dark', paper: 'light', page: '#faf4e6' })
})

it('follows the system when it changes between two books', () => {
  localStorage.setItem('crosspoint-theme', 'system')
  applyTheme('system')
  renderHook(() => usePaper('Slate')).unmount()
  window.dispatchEvent(new CustomEvent('crosspoint-appearance', { detail: true }))
  renderHook(() => usePaper('Cream'))
  expect(theme()).toBe('dark')
})

it.each([[0, 'Slate', '#2e3136'], [1, 'Cream', '#faf4e6']])('has the paper of the book still open, whichever closes first (%i)', (first, left, page) => {
  const books = ['Cream', 'Slate'].map(name => renderHook(() => usePaper(name)))
  books[first].unmount()
  expect([ios().page, document.documentElement.dataset.page]).toEqual([page, left])
  books[1 - first].unmount()
  expect(ios()).toEqual({ pref: 'light', paper: null, page: '#f6f6f8' })
})

it('gives a book its paper back when the one opened over it closes', () => {
  renderHook(() => usePaper('Cream'))
  const { rerender, unmount } = renderHook(({ name }) => usePaper(name), { initialProps: { name: 'Cream' } })
  rerender({ name: 'Slate' })
  expect(ios()).toEqual({ pref: 'light', paper: 'dark', page: '#2e3136' })
  unmount()
  expect(ios()).toEqual({ pref: 'light', paper: 'light', page: '#faf4e6' })
})
