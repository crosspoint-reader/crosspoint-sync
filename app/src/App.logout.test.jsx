// @vitest-environment jsdom
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const settingsCallbacks = vi.hoisted(() => ({ onSession: null, onLogout: null }))

vi.mock('./api.js', () => ({
  DEFAULT_SERVER: 'https://sync.test', isApp: false, hostedServer: null,
  loadSession: vi.fn(), lastServer: vi.fn(() => 'https://sync.test'),
  login: vi.fn(), register: vi.fn(), logout: vi.fn(), saveSession: vi.fn(), syncShortcutsCache: vi.fn(),
  offline: new EventTarget(),
  api: { books: vi.fn(), summary: vi.fn(), activity: vi.fn(), readingGoals: vi.fn() },
  cached: { books: () => [], summary: () => null, activity: () => null, activityUpdatedAt: () => null, readingGoals: () => null },
}))
vi.mock('./theme.js', () => ({ useTheme: () => ['system', vi.fn()] }))
vi.mock('./widget.js', () => ({ clearWidget: vi.fn(), updateWidget: vi.fn() }))
vi.mock('./tabbar.js', () => ({ nativeTabBar: false, mountTabBar: vi.fn(), selectNativeTab: vi.fn(), useNativeButton: vi.fn(), useNativeSearch: vi.fn(), useNativeBack: vi.fn(), useSheet: vi.fn() }))
vi.mock('./Settings.jsx', () => ({ SETTINGS_PAGES: [], default: ({ onLogout, onSession }) => {
  settingsCallbacks.onSession = onSession
  settingsCallbacks.onLogout = onLogout
  return <button onClick={onLogout}>Sign out</button>
}, Matches: () => null }))
vi.mock('./Library.jsx', () => ({ default: () => null }))
vi.mock('./Book.jsx', () => ({ default: ({ onChange }) => <button onClick={onChange}>Update book</button> }))
vi.mock('./Stats.jsx', () => ({ default: () => null }))
vi.mock('./Send.jsx', () => ({ default: () => null }))
vi.mock('./Wallpaper.jsx', () => ({ default: () => null }))
vi.mock('./Browse.jsx', () => ({ default: () => null }))
vi.mock('./Clippings.jsx', () => ({ default: () => null }))
const { api, loadSession, login, logout, saveSession } = await import('./api.js')
const { default: App } = await import('./App.jsx')

beforeEach(() => {
  location.hash = '#/settings'
  loadSession.mockReturnValue({ server: 'https://sync.test', username: 'reader', key: 'secret' })
  api.books.mockReset().mockResolvedValue([])
  api.summary.mockReset().mockResolvedValue({})
  api.activity.mockReset().mockResolvedValue([])
  logout.mockReset().mockResolvedValue()
  saveSession.mockClear()
})
afterEach(cleanup)

it('shows the sign-in form only after logout confirms native removal', async () => {
  let finish
  logout.mockReturnValueOnce(new Promise((r) => { finish = r }))
  render(<App />)
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
  expect(screen.queryByRole('heading', { name: 'Sign in' })).toBeNull()
  expect(screen.getByText('Signing out…')).toBeTruthy()
  await act(async () => { finish() })
  expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy()
})

it('surfaces native removal errors and lets the user retry before signing out', async () => {
  logout.mockRejectedValueOnce(new Error('disk unavailable')).mockResolvedValueOnce()
  render(<App />)
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
  const retry = await screen.findByRole('button', { name: 'Retry sign out' })
  expect(screen.queryByRole('heading', { name: 'Sign in' })).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('disk unavailable')
  fireEvent.click(retry)
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy())
  expect(logout).toHaveBeenCalledTimes(2)
})

it('also waits for native removal when an expired session triggers logout', async () => {
  let finish
  logout.mockReturnValueOnce(new Promise((r) => { finish = r }))
  api.activity.mockRejectedValueOnce(Object.assign(new Error('Signed out'), { status: 401 }))
  render(<App />)
  await screen.findByText('Signing out…')
  expect(screen.queryByRole('heading', { name: 'Sign in' })).toBeNull()
  await act(async () => { finish() })
  expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy()
})

describe('pull to refresh', () => {
  const done = vi.fn(), pull = () => act(() => { dispatchEvent(new Event('crosspoint-refresh')) })
  beforeEach(() => {
    done.mockClear()
    vi.stubGlobal('CrossPointRefresh', { done })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('stops when the reload finds an expired session, and while signing out', async () => {
    let finish
    logout.mockReturnValueOnce(new Promise((r) => { finish = r }))
    render(<App />)
    await act(async () => {})
    done.mockClear()
    api.books.mockReturnValue(new Promise(() => {}))
    api.activity.mockRejectedValueOnce(Object.assign(new Error('Signed out'), { status: 401 }))
    pull()
    expect(done).not.toHaveBeenCalled()
    await screen.findByText('Signing out…')
    await waitFor(() => expect(done).toHaveBeenCalled())
    done.mockClear()
    pull()
    expect(done).toHaveBeenCalledOnce()
    await act(async () => { finish() })
  })

  it('waits for the books after signing in', async () => {
    loadSession.mockReturnValue(null)
    login.mockResolvedValue({ server: 'https://sync.test', username: 'reader', key: 'secret' })
    render(<App />)
    await act(async () => {})
    fireEvent.change(screen.getByPlaceholderText('Username'), { target: { value: 'reader' } })
    fireEvent.change(screen.getByPlaceholderText('Password'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await screen.findByRole('button', { name: 'Sign out' })
    await act(async () => {})
    let load
    api.books.mockReturnValue(new Promise((r) => { load = r }))
    done.mockClear()
    pull()
    await act(async () => {})
    expect(done).not.toHaveBeenCalled()
    await act(async () => { load([]) })
    expect(done).toHaveBeenCalledOnce()
  })
})

it.each(['pending', 'complete'])('ignores a stale password-change callback when logout is %s', async (phase) => {
  let finish
  logout.mockReturnValueOnce(new Promise((r) => { finish = r }))
  render(<App />)
  const oldSessionCallback = settingsCallbacks.onSession
  const oldLogoutCallback = settingsCallbacks.onLogout
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
  if (phase === 'complete') await act(async () => { finish() })
  await act(async () => { oldSessionCallback({ server: 'https://sync.test', username: 'reader', key: 'new-password-key' }) })
  expect(saveSession).not.toHaveBeenCalled()
  if (phase === 'pending') await act(async () => { finish() })
  expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy()
  await act(async () => { await oldLogoutCallback() })
  expect(logout).toHaveBeenCalledOnce()
})

it('continues accepting password updates for the active session', async () => {
  render(<App />)
  const updated = { server: 'https://sync.test', username: 'reader', key: 'new-password-key' }
  await act(async () => { settingsCallbacks.onSession(updated) })
  expect(saveSession).toHaveBeenCalledWith(updated)
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy()
})

it('waits for startup cleanup before showing sign-in when no session is saved', async () => {
  loadSession.mockReturnValue(null)
  let finish
  logout.mockReturnValueOnce(new Promise((r) => { finish = r }))
  render(<App />)
  expect(screen.queryByRole('heading', { name: 'Sign in' })).toBeNull()
  expect(screen.getByText('Signing out…')).toBeTruthy()
  await act(async () => { finish() })
  expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy()
  expect(logout).toHaveBeenCalledOnce()
})

it('offers startup cleanup retry rather than sign-in when native removal fails', async () => {
  loadSession.mockReturnValue(null)
  logout.mockRejectedValueOnce(new Error('disk unavailable')).mockResolvedValueOnce()
  render(<App />)
  const retry = await screen.findByRole('button', { name: 'Retry sign out' })
  expect(screen.queryByRole('heading', { name: 'Sign in' })).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('disk unavailable')
  fireEvent.click(retry)
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy())
  expect(logout).toHaveBeenCalledTimes(2)
})

it('shares startup cleanup across StrictMode effect replays', async () => {
  loadSession.mockReturnValue(null)
  let finish
  logout.mockReturnValueOnce(new Promise((r) => { finish = r }))
  render(<StrictMode><App /></StrictMode>)
  expect(logout).toHaveBeenCalledOnce()
  expect(screen.queryByRole('heading', { name: 'Sign in' })).toBeNull()
  await act(async () => { finish() })
  expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy()
})

it('refreshes annual goal progress for Stats and widgets after a book changes', async () => {
  location.hash = '#/book/imported.101'
  api.activity.mockResolvedValue({ books: [] })
  const year = new Date().getFullYear()
  api.readingGoals.mockReset().mockResolvedValue({ year, goals: [{ year, target: 12, completed: 1 }] })
  const { updateWidget } = await import('./widget.js')
  updateWidget.mockClear()
  render(<App />)
  await waitFor(() => expect(updateWidget.mock.calls.some(([data]) => data.goals?.goals[0]?.completed === 1)).toBe(true))
  api.readingGoals.mockResolvedValue({ year, goals: [{ year, target: 12, completed: 2 }] })
  fireEvent.click(screen.getByRole('button', { name: 'Update book' }))
  await waitFor(() => expect(updateWidget.mock.calls.some(([data]) => data.goals?.goals[0]?.completed === 2)).toBe(true))
})
