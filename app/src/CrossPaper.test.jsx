// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('./api.js', () => ({
  isApp: false,
  api: { crossPaper: vi.fn(), refreshCrossPaper: vi.fn(), removeArticle: vi.fn() },
}))
import CrossPaper from './CrossPaper.jsx'
import { api } from './api.js'

const session = { server: 'https://sync.test', username: 'reader', key: 'secret' }

beforeEach(() => {
  vi.resetAllMocks()
  api.crossPaper.mockResolvedValue({
    feeds: [], kagi: null,
    articles: [
      { id: 'kagi-2026-11-29-0', issue: null, title: 'Kagi story', section: 'Kagi News', removable: false },
      { id: 7, issue: null, title: 'Saved story', section: 'Saved pages' },
    ],
  })
  api.refreshCrossPaper.mockResolvedValue({ ok: true })
})
afterEach(() => cleanup())

it('offers removal for saved articles but not immutable Kagi stories', async () => {
  render(<CrossPaper session={session} />)
  await screen.findByText('Kagi story')
  expect(screen.queryByRole('button', { name: 'Remove Kagi story' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Remove Saved story' })).toBeTruthy()
})
