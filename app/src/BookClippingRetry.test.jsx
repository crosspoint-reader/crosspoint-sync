// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

vi.hoisted(() => {
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
vi.mock('./api.js', () => ({
  isApp: false,
  untitled: (book) => !book.title && !book.filename,
  api: {
    clippings: vi.fn(),
    bookStats: vi.fn().mockResolvedValue(null),
    about: vi.fn().mockResolvedValue(null),
    bookMatches: vi.fn().mockResolvedValue([]),
    connectors: vi.fn().mockResolvedValue({ connectors: [] }),
  },
}))
vi.mock('./tabbar.js', () => ({ useSheet() {}, useNativeBack() {}, useNativeButton() {} }))
vi.mock('./SpotifyCard.jsx', () => ({ default: () => null }))
vi.mock('./AbsCard.jsx', () => ({ default: () => null }))
import Book from './Book.jsx'
import { api } from './api.js'
import { LoadCacheProvider } from './ui.jsx'

afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks() })

it('reloads a book clipping list after a note save invalidates its first read', async () => {
  vi.useFakeTimers()
  const stale = Object.assign(new Error('Reading data changed while loading'), { stale: true })
  api.clippings.mockRejectedValueOnce(stale)
    .mockResolvedValueOnce([{ id: 'one', text: 'Fresh book passage', created_at: 1 }])
  const book = { document: 'book', title: 'Test book', status: 'reading', percentage: 0.4, timestamp: 1, cover_url: '/cover.jpg' }
  render(<LoadCacheProvider><Book session={{ server: 'https://sync.test', username: 'reader' }} book={book} books={[book]} onChange={() => {}} /></LoadCacheProvider>)
  await act(async () => {})
  expect(screen.getByText('Reading data changed while loading')).toBeTruthy()
  await act(async () => vi.advanceTimersByTimeAsync(1000))
  expect(screen.getByText('Fresh book passage')).toBeTruthy()
  expect(screen.queryByText('Reading data changed while loading')).toBeNull()
})
