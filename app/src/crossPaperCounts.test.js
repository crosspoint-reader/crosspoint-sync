// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { countFinishedBooks, includeCrossPaperInFinishedBooks } from './crossPaperCounts.js'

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
