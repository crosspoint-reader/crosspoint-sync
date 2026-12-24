// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('./api.js', () => ({
  isApp: false,
  api: { crossPaper: vi.fn(), refreshCrossPaper: vi.fn(), removeArticle: vi.fn(), crossPaperKagiCategories: vi.fn(), saveCrossPaperKagi: vi.fn() },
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

it('counts Kagi as one feed and shows the saved category count when collapsed', async () => {
  let categories = []
  api.crossPaper.mockImplementation(async () => ({
    feeds: [{ id: 1, title: 'Example feed', url: 'https://example.test/rss' }],
    articles: [],
    kagi: { categories, missing: [] },
  }))
  api.crossPaperKagiCategories.mockResolvedValue({
    categories: [{ id: 'world', name: 'World' }, { id: 'tech', name: 'Technology' }],
  })
  api.saveCrossPaperKagi.mockImplementation(async (_session, selection) => { categories = selection })
  render(<CrossPaper session={session} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Feeds *1$/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Add Kagi News' }))
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Technology' }))
  fireEvent.click(screen.getByRole('button', { name: 'Add to paper' }))
  await screen.findByRole('button', { name: 'Edit categories' })
  expect(screen.getByRole('button', { name: /^Feeds *2$/ })).toBeTruthy()
  expect(screen.getByText('2 categories selected')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Edit categories' }))
  fireEvent.click(screen.getByRole('button', { name: 'Remove from paper' }))
  await screen.findByRole('button', { name: 'Add Kagi News' })
  expect(screen.getByRole('button', { name: /^Feeds *1$/ })).toBeTruthy()
  expect(screen.queryByText('2 categories selected')).toBeNull()
})

it('says on every tab that nothing could be loaded without a connection', async () => {
  const error = Object.assign(new Error('Can’t connect.'), { unreachable: true })
  api.crossPaper.mockRejectedValue(error)
  api.refreshCrossPaper.mockRejectedValue(error)
  render(<CrossPaper session={session} />)
  await screen.findByRole('alert')
  for (const tab of ['Feeds', 'Editions']) {
    fireEvent.click(screen.getByRole('button', { name: tab }))
    expect(screen.getByRole('alert').textContent).toBe('Can’t connect. Nothing is saved here yet.')
  }
  expect(screen.queryByText(/No past editions yet/)).toBeNull()
})
