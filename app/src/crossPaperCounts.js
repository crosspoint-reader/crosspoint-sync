import { useEffect, useState } from 'react'

const KEY = 'crosspoint-count-crosspaper-finished'
const CHANGED = 'crosspoint-count-crosspaper-changed'
const EDITION = /^CrossPaper (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:[1-9]|[12]\d|3[01]) \d{4}$/

export function isCrossPaperEdition(book) {
  return EDITION.test(book.title || '') || EDITION.test(book.filename?.replace(/\.epub$/i, '') || '')
}

export function includeCrossPaperInFinishedBooks() {
  try { return localStorage.getItem(KEY) === '1' } catch { return false }
}

export function setIncludeCrossPaperInFinishedBooks(on) {
  try {
    if (on) localStorage.setItem(KEY, '1')
    else localStorage.removeItem(KEY)
  } catch { /* this session only */ }
  dispatchEvent(new Event(CHANGED))
}

export function useIncludeCrossPaperInFinishedBooks() {
  const [on, setOn] = useState(includeCrossPaperInFinishedBooks)
  useEffect(() => {
    const update = () => setOn(includeCrossPaperInFinishedBooks())
    addEventListener(CHANGED, update)
    return () => removeEventListener(CHANGED, update)
  }, [])
  return on
}

export const includeInFinishedBooks = (book, include) => include || !isCrossPaperEdition(book)
export const countFinishedBooks = (books, include = includeCrossPaperInFinishedBooks()) =>
  books.filter((book) => book.status === 'finished' && includeInFinishedBooks(book, include)).length
