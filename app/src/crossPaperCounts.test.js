// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { countFinishedBooks, includeCrossPaperInFinishedBooks, setIncludeCrossPaperInFinishedBooks, syncCrossPaperFinishedPreference } from './crossPaperCounts.js'

afterEach(() => localStorage.clear())

const books = [
  { title: 'CrossPaper Nov 16 2026', status: 'finished' },
  { title: 'A novel', status: 'finished' },
  { title: 'CrossPaper Nov 17 2026', status: 'reading' },
  { title: 'CrossPaper companion', status: 'finished' },
  { title: 'Today’s paper', filename: 'CrossPaper Nov 18 2026.epub', status: 'finished' },
]

it('excludes finished CrossPaper editions by default', () => {
  expect(includeCrossPaperInFinishedBooks()).toBe(false)
  expect(countFinishedBooks(books)).toBe(2)
})

it('includes finished editions when enabled', () => {
  localStorage.setItem('crosspoint-count-crosspaper-finished', '1')
  expect(countFinishedBooks(books)).toBe(4)
})

it('keeps the setting separate for each sync account', () => {
  const a = { username: 'a', server: 'https://sync.test' }
  const b = { username: 'b', server: 'https://sync.test' }
  setIncludeCrossPaperInFinishedBooks(true, a)
  expect(includeCrossPaperInFinishedBooks(a)).toBe(true)
  expect(includeCrossPaperInFinishedBooks(b)).toBe(false)
})

it('ignores an older account read after the setting has been saved', async () => {
  const session = { username: 'reader', server: 'https://sync.test' }
  let resolve
  const pending = syncCrossPaperFinishedPreference(session, () => new Promise(r => { resolve = r }))
  setIncludeCrossPaperInFinishedBooks(true, session)
  resolve({ include_finished: false })
  await pending
  expect(includeCrossPaperInFinishedBooks(session)).toBe(true)
})
