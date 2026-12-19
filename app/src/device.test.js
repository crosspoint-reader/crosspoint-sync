import { beforeEach, expect, it, vi } from 'vitest'

vi.mock('./api.js', () => ({ http: vi.fn(), isApp: false }))
import { http } from './api.js'
import { listFiles } from './device.js'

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
