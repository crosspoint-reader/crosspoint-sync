// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }))
vi.mock('./api.js', () => ({ http: vi.fn(), ipcBytes: vi.fn(), isApp: false, loadSession: vi.fn() }))

const { loadSession } = await import('./api.js')
const { loadImage } = await import('./shareCard.js')

const session = { server: 'https://sync.test', username: 'reader', key: 'key' }
const cover = 'https://assets.hardcover.app/edition/cover.jpg'
const bitmap = { width: 240, height: 360, close: vi.fn() }

beforeEach(() => {
  vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap))
  loadSession.mockReturnValue(session)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('uses a cover directly when the browser can read its bytes', async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response('jpeg'))
  vi.stubGlobal('fetch', fetchMock)

  expect(await loadImage(cover, false)).toBe(bitmap)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(fetchMock).toHaveBeenCalledWith(cover)
})

it('uses the sync server when CORS keeps a displayed cover unreadable', async () => {
  const fetchMock = vi.fn((url) => {
    if (url === cover) return Promise.reject(new TypeError('Load failed'))
    return Promise.resolve(new Response('jpeg'))
  })
  vi.stubGlobal('fetch', fetchMock)

  expect(await loadImage(cover, false)).toBe(bitmap)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(fetchMock.mock.calls[1]).toEqual([
    `${session.server}/api/v1/cover-image?url=${encodeURIComponent(cover)}`,
    {
      credentials: 'omit',
      headers: { 'x-auth-user': session.username, 'x-auth-key': session.key },
    },
  ])
})

it('keeps the placeholder when there is no signed-in server to ask', async () => {
  loadSession.mockReturnValue(null)
  const fetchMock = vi.fn().mockRejectedValue(new TypeError('Load failed'))
  vi.stubGlobal('fetch', fetchMock)

  expect(await loadImage(cover, false)).toBeNull()
  expect(fetchMock).toHaveBeenCalledTimes(1)
})
