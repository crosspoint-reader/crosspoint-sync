// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { JSDOM } from 'jsdom'

// Node's experimental localStorage can shadow jsdom's storage in Vitest.
vi.stubGlobal('localStorage', new JSDOM('', { url: 'https://app.test' }).window.localStorage)

vi.mock('@tauri-apps/api/core', async (original) => ({ ...await original(), invoke: vi.fn(async () => {}) }))
vi.mock('./api.js', () => ({
  DEFAULT_SERVER: 'https://sync.test', isApp: true, hostedServer: null,
  loadSession: vi.fn(() => null), lastServer: vi.fn(() => 'https://sync.test'),
  login: vi.fn(), register: vi.fn(), logout: vi.fn(async () => {}), saveSession: vi.fn(), syncShortcutsCache: vi.fn(),
  offline: new EventTarget(), api: {}, cached: {},
}))
vi.mock('./importQueue.js', async original => ({ ...await original(), watchImports: vi.fn(), readImport: vi.fn() }))
vi.mock('./ReadBook.jsx', async () => {
  const { useState } = await import('react')
  return { ReaderSheet: ({ file }) => {
    const [opened] = useState(() => file.marker)
    return <div role="dialog" aria-label="EPUB reader">{opened}</div>
  } }
})
vi.mock('./theme.js', () => ({ useTheme: () => ['system', vi.fn()] }))
vi.mock('./widget.js', () => ({ clearWidget: vi.fn(), updateWidget: vi.fn() }))
vi.mock('./tabbar.js', () => ({ nativeTabBar: false, mountTabBar: vi.fn(), selectNativeTab: vi.fn(), useNativeButton: vi.fn(), useNativeSearch: vi.fn(), useNativeBack: vi.fn(), useSheet: vi.fn() }))
vi.mock('./Settings.jsx', () => ({ SETTINGS_PAGES: [], default: ({ session, onSignIn }) => (session ? null : <button onClick={onSignIn}>Guest settings</button>), Matches: () => null }))
vi.mock('./Browse.jsx', () => ({ default: () => <p>Browse page</p> }))
vi.mock('./Send.jsx', () => ({ default: () => <p>Send page</p> }))
vi.mock('./Library.jsx', () => ({ default: () => null }))
vi.mock('./Book.jsx', () => ({ default: () => null }))
vi.mock('./Stats.jsx', () => ({ default: () => null }))
vi.mock('./Clippings.jsx', () => ({ default: () => null }))
const { invoke } = await import('@tauri-apps/api/core')
const { watchImports, readImport } = await import('./importQueue.js')
const { default: App } = await import('./App.jsx')
let incoming
beforeEach(() => {
  watchImports.mockImplementation(onIncoming => { incoming = onIncoming; return () => {} })
  readImport.mockImplementation(async entry => Object.assign(new File([entry.id], entry.name), { marker: entry.id }))
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  delete window.CrossPointRefresh
  vi.clearAllMocks()
})

it('opens a shared EPUB in Guest mode', async () => {
  location.hash = ''
  render(<App />)
  await act(async () => {})
  fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }))

  await act(async () => { incoming([{ id: 'guest-book', name: 'Guest.epub', size: 10 }]) })
  expect(screen.getByRole('dialog', { name: 'EPUB reader' }).textContent).toBe('guest-book')
})

it('opens a fresh reader when another shared EPUB has the same filename', async () => {
  location.hash = ''
  render(<App />)
  await act(async () => {})
  fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }))

  await act(async () => { incoming([{ id: 'first', name: 'Same.epub', size: 5 }]) })
  expect(screen.getByRole('dialog', { name: 'EPUB reader' }).textContent).toBe('first')
  await act(async () => { incoming([{ id: 'second', name: 'Same.epub', size: 6 }]) })
  expect(screen.getByRole('dialog', { name: 'EPUB reader' }).textContent).toBe('second')
})

it('skips sign-in to the catalogs, Reader and Settings, and remembers it until signing in', async () => {
  location.hash = ''
  render(<App />)
  await act(async () => {})
  fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }))
  expect(screen.getByText('Browse page')).toBeTruthy()
  expect(screen.getAllByRole('link').map((a) => a.textContent).filter((t) => ['Library', 'Reader', 'Settings', 'Clippings', 'Stats'].includes(t))).toEqual(['Library', 'Reader', 'Settings', 'Library', 'Reader', 'Settings'])

  cleanup()
  render(<App />)
  await act(async () => {})
  expect(screen.getByText('Browse page')).toBeTruthy()

  await act(async () => { location.hash = '#/settings'; dispatchEvent(new HashChangeEvent('hashchange')) })
  fireEvent.click(screen.getByRole('button', { name: 'Guest settings' }))
  expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy()
  expect(localStorage.getItem('crosspoint-guest')).toBeNull()
})

it('stops pull to refresh on the sign-in screen and in Guest mode, where nothing reloads', async () => {
  location.hash = ''
  const done = vi.fn()
  window.CrossPointRefresh = { done }
  const pull = () => {
    done.mockClear()
    invoke.mockClear()
    act(() => { dispatchEvent(new Event('crosspoint-refresh')) })
    expect(done).toHaveBeenCalledOnce() // Android
    expect(invoke).toHaveBeenCalledExactlyOnceWith('end_refresh') // iOS
  }
  render(<App />)
  await act(async () => {})
  pull()
  fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }))
  pull()
})
