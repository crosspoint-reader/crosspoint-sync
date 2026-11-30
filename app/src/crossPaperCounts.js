import { useEffect, useState } from 'react'

const KEY = 'crosspoint-count-crosspaper-finished'
const CHANGED = 'crosspoint-count-crosspaper-changed'
const EDITION = /^CrossPaper (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:[1-9]|[12]\d|3[01]) \d{4}$/
const revisions = new Map()

export function isCrossPaperEdition(book) {
  return EDITION.test(book.title || '') || EDITION.test(book.filename?.replace(/\.epub$/i, '') || '')
}

const preferenceKey = (session) => session ? `${KEY}:${session.username}@${session.server}` : KEY

export function includeCrossPaperInFinishedBooks(session) {
  try { return localStorage.getItem(preferenceKey(session)) === '1' } catch { return false }
}

export function setIncludeCrossPaperInFinishedBooks(on, session) {
  const key = preferenceKey(session)
  try {
    if (on) localStorage.setItem(key, '1')
    else localStorage.removeItem(key)
  } catch { /* this session only */ }
  revisions.set(key, (revisions.get(key) ?? 0) + 1)
  dispatchEvent(new Event(CHANGED))
}

export async function syncCrossPaperFinishedPreference(session, read) {
  const key = preferenceKey(session)
  const revision = revisions.get(key) ?? 0
  const { include_finished } = await read(session)
  if ((revisions.get(key) ?? 0) === revision) setIncludeCrossPaperInFinishedBooks(include_finished, session)
}

export function useIncludeCrossPaperInFinishedBooks(session) {
  const [on, setOn] = useState(() => includeCrossPaperInFinishedBooks(session))
  useEffect(() => {
    const update = () => setOn(includeCrossPaperInFinishedBooks(session))
    update()
    addEventListener(CHANGED, update)
    return () => removeEventListener(CHANGED, update)
  }, [session?.username, session?.server])
  return on
}

export const includeInFinishedBooks = (book, include) => include || !isCrossPaperEdition(book)
export const countFinishedBooks = (books, include = includeCrossPaperInFinishedBooks()) =>
  books.filter((book) => book.status === 'finished' && includeInFinishedBooks(book, include)).length
