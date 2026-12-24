// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const platform = vi.hoisted(() => ({ android: true }))
vi.mock('./navIcons.js', () => ({ get android() { return platform.android } }))
vi.mock('./tabbar.js', () => ({ useSheet: () => {} }))
const { default: Splash } = await import('./Splash.jsx')

let dark
const splash = () => document.querySelector('.splash')
const open = (type = 'navigate') => {
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type }])
  render(<Splash />)
}
const pass = (ms) => act(async () => { vi.advanceTimersByTime(ms) })
beforeEach(() => {
  vi.useFakeTimers()
  dark = false
  vi.stubGlobal('matchMedia', () => ({ matches: dark }))
  platform.android = true
  history.replaceState(null, '', '/')
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('shows on a cold start, hidden from screen readers, and is gone within a second', async () => {
  open()
  expect(splash().getAttribute('aria-hidden')).toBe('true')
  await pass(600)
  await pass(250)
  expect(splash()).toBeNull()
})
it('follows the system appearance, like the launch screen before it', () => {
  dark = true
  document.documentElement.dataset.theme = 'light'
  open()
  expect(splash().className).toContain('splash-dark')
})
it('stays away on a reload, on another screen and outside Android', () => {
  open('reload')
  expect(splash()).toBeNull()
  cleanup()
  history.replaceState(null, '', '/#/stats')
  open()
  expect(splash()).toBeNull()
  cleanup()
  history.replaceState(null, '', '/')
  platform.android = false
  open()
  expect(splash()).toBeNull()
})
// A widget, link or shared file opens its screen by changing the hash.
it.each(['pointerup', 'keydown', 'hashchange'])('makes way at once on %s', async (event) => {
  open()
  await act(async () => { window.dispatchEvent(new Event(event)) })
  expect(splash().className).toContain('splash-leaving')
  await pass(250)
  expect(splash()).toBeNull()
})
