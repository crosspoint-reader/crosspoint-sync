// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { Preferences, preferenceKey, preferences, useFonts } from './preferences.jsx'
vi.mock('../fonts/saved.js', () => ({
  isPrebuilt: () => false,
  savedFonts: async () => [{ family: 'My Font' }],
  readFont: async () => [{ name: 'MyFont-Regular.ttf', data: new ArrayBuffer(1) }],
}))

afterEach(() => { cleanup(); localStorage.clear(); delete navigator.maxTouchPoints; vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('hides inverted portrait on iPhone and ignores a previously saved choice', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)')
  localStorage.setItem(preferenceKey, JSON.stringify({ orientation: 'Inverted portrait' }))
  const prefs = preferences()
  expect(prefs.orientation).toBe('Device')
  render(<Preferences more prefs={prefs} fonts={[]} change={() => {}} />)
  expect([...screen.getByLabelText('Orientation').options].map(option => option.value)).not.toContain('Inverted portrait')
})

it('keeps inverted portrait available on iPad', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPad; CPU OS 26_0 like Mac OS X)')
  render(<Preferences more prefs={preferences()} fonts={[]} change={() => {}} />)
  expect([...screen.getByLabelText('Orientation').options].map(option => option.value)).toContain('Inverted portrait')
})

it('locks the native macOS reader to Device and hides Orientation', () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X)')
  localStorage.setItem(preferenceKey, JSON.stringify({ orientation: 'Landscape' }))
  const prefs = preferences()
  expect(prefs.orientation).toBe('Device')
  render(<Preferences more prefs={prefs} fonts={[]} change={() => {}} />)
  expect(screen.queryByLabelText('Orientation')).toBeNull()
})

it('keeps Orientation on an iPad with a desktop-style user agent', () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X)')
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 })
  render(<Preferences more prefs={preferences()} fonts={[]} change={() => {}} />)
  expect(screen.getByLabelText('Orientation')).toBeTruthy()
})

it('offers two-page landscape reading on iPad and native Mac, but not iPhone', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPad; CPU OS 26_0 like Mac OS X)')
  render(<Preferences more prefs={preferences()} fonts={[]} change={() => {}} />)
  expect(screen.getByRole('switch', { name: 'Two pages in landscape' }).getAttribute('aria-checked')).toBe('false')
  cleanup()

  vi.stubGlobal('__TAURI_INTERNALS__', {})
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X)')
  render(<Preferences more prefs={preferences()} fonts={[]} change={() => {}} />)
  expect(screen.getByRole('switch', { name: 'Two pages in landscape' })).toBeTruthy()
  cleanup()

  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)')
  render(<Preferences more prefs={preferences()} fonts={[]} change={() => {}} />)
  expect(screen.queryByRole('switch', { name: 'Two pages in landscape' })).toBeNull()
})

it('offers two pages on Duo while closed without enabling it on an ordinary iPhone', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)')
  render(<Preferences more prefs={preferences()} fonts={[]} change={() => {}} duo />)
  expect(screen.getByRole('switch', { name: 'Two pages in landscape' }).getAttribute('aria-checked')).toBe('false')
  cleanup()
  render(<Preferences more prefs={preferences()} fonts={[]} change={() => {}} />)
  expect(screen.queryByRole('switch', { name: 'Two pages in landscape' })).toBeNull()
})

it('sets size, font and page layout, with the rest under More options', () => {
  const change = vi.fn()
  const prefs = { ...preferences(), line: 30, margin: 20 }
  function Typography() {
    const [more, setMore] = useState(false)
    return <Preferences prefs={prefs} fonts={['My Font']} change={change} more={more} setMore={setMore} />
  }
  render(<Typography />)
  fireEvent.click(screen.getByRole('radio', { name: 'Lora' }))
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ family: 'Lora' }))
  expect(screen.getByRole('radio', { name: 'My Font' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /^Larger text/ }))
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ size: prefs.size + 2 }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Font size' }), { target: { value: '30' } })
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ size: 30 }))
  fireEvent.click(within(screen.getByRole('group', { name: 'Alignment' })).getByRole('button', { name: 'Left' }))
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ align: 'Left' }))
  expect(screen.queryByRole('group', { name: 'Line spacing' })).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: /^More options/ }))
  expect(screen.getByRole('heading', { name: 'Spacing' })).toBeTruthy()
  // A saved value between steps marks the nearest one: 30% is closer to Normal (20) than Relaxed (45).
  const lines = within(screen.getByRole('group', { name: 'Line spacing' }))
  expect(lines.getByRole('button', { name: 'Normal' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(lines.getByRole('button', { name: 'Relaxed' }))
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ line: 45 }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Margins' }), { target: { value: '30' } })
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ margin: 30 }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Word spacing' }), { target: { value: '125' } })
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ word: 125 }))
  expect(screen.getByRole('combobox', { name: 'Publisher fonts' })).toBeTruthy()
  expect(screen.getByRole('heading', { name: 'Page' })).toBeTruthy()
  expect(screen.getByRole('switch', { name: 'Continuous scroll' })).toBeTruthy()
})

it('reports when an imported font is in use, so the reader can place the page again', async () => {
  const added = []
  vi.stubGlobal('FontFace', class { constructor(family) { this.family = family } async load() {} })
  Object.defineProperty(document, 'fonts', { configurable: true, value: { add: face => added.push(face), delete() {} } })
  const loaded = vi.fn()
  renderHook(() => useFonts('My Font', () => {}, loaded))
  await waitFor(() => expect(loaded).toHaveBeenCalledTimes(1))
  expect(added.map(face => face.family)).toEqual(['My Font'])
})
