// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { Preferences, preferenceKey, preferences } from './preferences.jsx'

afterEach(() => { cleanup(); localStorage.clear(); delete navigator.maxTouchPoints; vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('hides inverted portrait on iPhone and ignores a previously saved choice', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)')
  localStorage.setItem(preferenceKey, JSON.stringify({ orientation: 'Inverted portrait' }))
  const prefs = preferences()
  expect(prefs.orientation).toBe('Device')
  render(<Preferences group="Display" prefs={prefs} fonts={[]} change={() => {}} />)
  expect([...screen.getByLabelText('Orientation').options].map(option => option.value)).not.toContain('Inverted portrait')
})

it('keeps inverted portrait available on iPad', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPad; CPU OS 26_0 like Mac OS X)')
  render(<Preferences group="Display" prefs={preferences()} fonts={[]} change={() => {}} />)
  expect([...screen.getByLabelText('Orientation').options].map(option => option.value)).toContain('Inverted portrait')
})

it('locks the native macOS reader to Device and hides Orientation', () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X)')
  localStorage.setItem(preferenceKey, JSON.stringify({ orientation: 'Landscape' }))
  const prefs = preferences()
  expect(prefs.orientation).toBe('Device')
  render(<Preferences group="Display" prefs={prefs} fonts={[]} change={() => {}} />)
  expect(screen.queryByLabelText('Orientation')).toBeNull()
})

it('keeps Orientation on an iPad with a desktop-style user agent', () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X)')
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 })
  render(<Preferences group="Display" prefs={preferences()} fonts={[]} change={() => {}} />)
  expect(screen.getByLabelText('Orientation')).toBeTruthy()
})

it('offers two-page landscape reading on iPad and native Mac, but not iPhone', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPad; CPU OS 26_0 like Mac OS X)')
  render(<Preferences group="Display" prefs={preferences()} fonts={[]} change={() => {}} />)
  expect(screen.getByRole('switch', { name: 'Two pages in landscape' }).getAttribute('aria-checked')).toBe('false')
  cleanup()

  vi.stubGlobal('__TAURI_INTERNALS__', {})
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X)')
  render(<Preferences group="Display" prefs={preferences()} fonts={[]} change={() => {}} />)
  expect(screen.getByRole('switch', { name: 'Two pages in landscape' })).toBeTruthy()
  cleanup()

  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)')
  render(<Preferences group="Display" prefs={preferences()} fonts={[]} change={() => {}} />)
  expect(screen.queryByRole('switch', { name: 'Two pages in landscape' })).toBeNull()
})

it('offers two pages on Duo while closed without enabling it on an ordinary iPhone', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)')
  render(<Preferences group="Display" prefs={preferences()} fonts={[]} change={() => {}} duo />)
  expect(screen.getByRole('switch', { name: 'Two pages in landscape' }).getAttribute('aria-checked')).toBe('false')
  cleanup()
  render(<Preferences group="Display" prefs={preferences()} fonts={[]} change={() => {}} />)
  expect(screen.queryByRole('switch', { name: 'Two pages in landscape' })).toBeNull()
})
