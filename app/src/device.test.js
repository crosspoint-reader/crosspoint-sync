import { beforeEach, expect, it, vi } from 'vitest'

vi.mock('./api.js', () => ({ http: vi.fn(), isApp: false }))
import { http } from './api.js'
import { connect, listFiles } from './device.js'

beforeEach(() => {
  http.mockReset()
  http.mockResolvedValue({ ok: true, json: async () => [
    { name: '.Books', isDirectory: true },
    { name: 'Visible.epub', isDirectory: false },
  ] })
})

it('hides dotfiles in the file manager but includes them in a sync scan', async () => {
  expect((await listFiles('http://reader')).map(file => file.name)).toEqual(['Visible.epub'])
  expect((await listFiles('http://reader', '/', true)).map(file => file.name)).toEqual(['.Books', 'Visible.epub'])
})

it('asks the reader for its stable app-specific identity', async () => {
  const status = { device: 'X4', deviceId: 'reader-123' }
  http.mockResolvedValueOnce({ ok: true, json: async () => status })
  expect(await connect('reader.local')).toEqual({ base: 'http://reader.local', status })
  expect(http).toHaveBeenCalledWith('http://reader.local/api/status?plugin=crosspoint-sync', expect.any(Object))
})
