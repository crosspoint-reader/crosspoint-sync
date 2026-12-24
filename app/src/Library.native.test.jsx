// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'

vi.hoisted(() => { window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./nativeSheet.testing.js')).invoke }))
vi.mock('./api.js', async (original) => ({ ...await original(), api: { setRating: vi.fn(), rate: vi.fn(), setInfo: vi.fn() } }))
import { fire, row, setNative } from './nativeSheet.testing.js'
import { api } from './api.js'
import { NativeRatingSheet } from './Library.jsx'

beforeEach(() => setNative(true))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  setNative(false)
})

it('takes a rating back when saving it fails, and says so in the sheet', async () => {
  for (const save of Object.values(api)) save.mockRejectedValue(new Error('Server down'))
  render(<NativeRatingSheet session={{ token: 't' }} book={{ document: 'b', user_rating: 2 }} title="Circe" onChange={vi.fn()} onClose={vi.fn()} />)
  await waitFor(() => expect(row('rating').value).toBe('2'))
  fire('onField', 'rating', '4')
  await waitFor(() => expect(row('error').label).toBe("Couldn't save your rating: Server down"))
  expect(row('rating').value).toBe('2')
})

it('says the exact rating of an imported half star', async () => {
  render(<NativeRatingSheet session={{ token: 't' }} book={{ document: 'c', user_rating: 3.5 }} title="Circe" onChange={vi.fn()} onClose={vi.fn()} />)
  await waitFor(() => expect(row('rating')).toMatchObject({ value: '3', detail: expect.stringMatching(/^3\.5 of 5 · /) }))
})
