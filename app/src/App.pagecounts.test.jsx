// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

vi.mock('./api.js', () => ({
  DEFAULT_SERVER: 'https://sync.test', isApp: false, hostedServer: null,
  loadSession: vi.fn(), lastServer: vi.fn(() => 'https://sync.test'),
  login: vi.fn(), register: vi.fn(), logout: vi.fn(), saveSession: vi.fn(), syncShortcutsCache: vi.fn(),
  offline: new EventTarget(),
  applySavedPosition: (books, position) => books.map((book) => book.document === position.document ? { ...book, ...position } : book),
  api: { books: vi.fn(), summary: vi.fn(), activity: vi.fn(), readingGoals: vi.fn() },
  cached: { books: () => [], summary: () => null, activity: () => null, activityUpdatedAt: () => null, readingGoals: () => null },
}))
vi.mock('./theme.js', () => ({ useTheme: () => ['system', vi.fn()] }))
vi.mock('./widget.js', () => ({ clearWidget: vi.fn(), updateWidget: vi.fn() }))
vi.mock('./tabbar.js', () => ({ nativeTabBar: false, mountTabBar: vi.fn(), selectNativeTab: vi.fn(), useNativeButton: vi.fn(), useSheet: vi.fn() }))
vi.mock('./Settings.jsx', () => ({ default: () => null, Matches: () => null }))
vi.mock('./Library.jsx', () => ({ default: ({ books }) => <div data-testid="books">{books?.map((b) => `${b.document}:${b.percentage}`).join(',')}</div> }))
vi.mock('./Book.jsx', () => ({ default: ({ onChange }) => <button onClick={onChange}>Update book</button> }))
vi.mock('./Stats.jsx', () => ({ default: () => null }))
vi.mock('./Send.jsx', () => ({ default: () => null }))
vi.mock('./Wallpaper.jsx', () => ({ default: () => null }))
vi.mock('./Browse.jsx', () => ({ default: () => null }))
vi.mock('./Clippings.jsx', () => ({ default: () => null }))
const { api, loadSession } = await import('./api.js')
const { default: App } = await import('./App.jsx')

const pending = (n) => ({ days: [], books: [], pages_total: 0, page_counts_pending: n })
const settle = () => act(() => vi.advanceTimersByTimeAsync(3000))

beforeEach(() => {
  vi.useFakeTimers()
  location.hash = '#/stats'
  loadSession.mockReturnValue({ server: 'https://sync.test', username: 'reader', key: 'secret' })
  api.books.mockReset().mockResolvedValue([])
  api.summary.mockReset().mockResolvedValue({})
  api.readingGoals.mockReset().mockResolvedValue(null)
  api.activity.mockReset()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('keeps asking for page counts after a refresh fails', async () => {
  const down = Object.assign(new Error('offline'), { status: 503 })
  api.activity
    .mockResolvedValueOnce(pending(3))
    .mockRejectedValueOnce(down).mockRejectedValueOnce(down).mockRejectedValueOnce(down)
    .mockResolvedValue(pending(0))
  render(<App />)
  for (let i = 0; i < 6; i++) await settle()
  // First answer, one poll with its two retries, then the poll that gets through.
  expect(api.activity).toHaveBeenCalledTimes(5)
  const calls = api.activity.mock.calls.length
  await settle()
  expect(api.activity).toHaveBeenCalledTimes(calls)
})

it('starts a new minute when a refresh comes in after it gave up', async () => {
  api.activity.mockResolvedValue(pending(2))
  render(<App />)
  for (let i = 0; i < 25; i++) await settle()
  const stopped = api.activity.mock.calls.length
  await settle()
  expect(api.activity).toHaveBeenCalledTimes(stopped)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await settle()
  await settle()
  expect(api.activity.mock.calls.length).toBeGreaterThan(stopped + 1)
})

it('updates a saved EPUB place without fetching the whole library again', async () => {
  location.hash = '#/library'
  api.activity.mockResolvedValue(pending(0))
  api.books.mockResolvedValue([{ document: 'novel', percentage: 0.2, progress: 'old', timestamp: 10 }])
  render(<App />)
  await act(async () => {})
  expect(screen.getByTestId('books').textContent).toBe('novel:0.2')
  await act(async () => {
    window.dispatchEvent(new CustomEvent('crosspoint-position-saved', { detail: {
      server: 'https://sync.test', username: 'reader', document: 'novel',
      progress: 'new', percentage: 0.3, timestamp: 11,
    } }))
  })
  expect(api.books).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('books').textContent).toBe('novel:0.3')
})

it('refreshes server-derived status when a reading book reaches its end', async () => {
  location.hash = '#/library'
  api.activity.mockResolvedValue(pending(0))
  api.books.mockResolvedValueOnce([{ document: 'novel', status: 'reading', percentage: 0.2 }])
    .mockResolvedValueOnce([{ document: 'novel', status: 'finished', percentage: 1 }])
  render(<App />)
  await act(async () => {})
  await act(async () => {
    window.dispatchEvent(new CustomEvent('crosspoint-position-saved', { detail: {
      server: 'https://sync.test', username: 'reader', document: 'novel', progress: 'near end', percentage: 0.97, timestamp: 11,
    } }))
  })
  expect(api.books).toHaveBeenCalledTimes(1)
  await act(async () => {
    window.dispatchEvent(new CustomEvent('crosspoint-position-saved', { detail: {
      server: 'https://sync.test', username: 'reader', document: 'novel', progress: 'end', percentage: 0.99, timestamp: 12,
    } }))
  })
  expect(api.books).toHaveBeenCalledTimes(2)
})
