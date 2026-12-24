// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

vi.hoisted(() => {
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
vi.mock('./api.js', () => ({ isApp: false, untitled: (b) => !b.title && !b.filename, api: { setStatus: vi.fn(), setRating: vi.fn(), merge: vi.fn(), unmerge: vi.fn(), removeBook: vi.fn(), syncBook: vi.fn(), searchConnector: vi.fn(), setMatch: vi.fn(), clearMatch: vi.fn(), setInfo: vi.fn(), saveClippingNote: vi.fn(), connectors: vi.fn().mockResolvedValue({ connectors: [] }) } }))
const loads = vi.hoisted(() => ({}))
const loadActions = vi.hoisted(() => ({ updates: {}, reloads: {}, cacheUpdate: null }))
vi.mock('./ui.jsx', async (original) => ({ ...await original(), useLoad: (fn, deps, memo) => [loads[memo] ?? null, null, loadActions.reloads[memo] ?? vi.fn(), false, null, loadActions.updates[memo] ?? vi.fn(), loadActions.cacheUpdate ?? vi.fn()] }))
vi.mock('./tabbar.js', () => ({ useSheet() {}, useNativeBack() {}, useNativeButton() {} }))
vi.mock('./SpotifyCard.jsx', () => ({ default: () => null }))
import Book, { ClipShare } from './Book.jsx'
import { api } from './api.js'

const book = { document: 'book', title: 'Middlemarch', status: 'reading', percentage: 0.62, cover_url: '/cover.jpg' }
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks() })

it('opens the note editor from a book clipping and saves to that book', async () => {
  loads['clips:book'] = [{ id: 'one', text: 'A passage', note: null, revision: 4, created_at: 1 }]
  api.saveClippingNote.mockResolvedValue({ note: 'My note', revision: 5 })
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Add note' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('textbox', { name: 'Your note' }).closest('article')).toBeTruthy()
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'My note' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  await waitFor(() => expect(api.saveClippingNote).toHaveBeenCalledWith({}, 'book', 'one', 'My note', 4))
  delete loads['clips:book']
})

it('does not apply a saved note to another book with the same clipping ID', async () => {
  const otherBook = { ...book, document: 'other', title: 'Other' }
  loads['clips:book'] = [{ id: 'one', text: 'A passage', note: 'Old', revision: 1, created_at: 1 }]
  loads['clips:other'] = [{ id: 'one', text: 'Other passage', note: 'Other', revision: 1, created_at: 1 }]
  const updateOther = vi.fn()
  loadActions.updates['clips:other'] = updateOther
  const cacheUpdate = vi.fn()
  loadActions.cacheUpdate = cacheUpdate
  api.connectors.mockResolvedValue({ connectors: [] })
  let finish
  api.saveClippingNote.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  const view = render(<Book session={{}} book={book} books={[book, otherBook]} onChange={vi.fn()} />)
  const pencil = screen.getByRole('button', { name: 'Edit note' })
  fireEvent.click(pencil)
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'Saved for A' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  view.rerender(<Book session={{}} book={otherBook} books={[book, otherBook]} onChange={vi.fn()} />)
  await act(async () => finish({ note: 'Saved for A', revision: 2 }))
  await waitFor(() => expect(api.saveClippingNote).toHaveBeenCalledOnce())
  expect(updateOther).not.toHaveBeenCalled()
  expect(cacheUpdate).toHaveBeenCalledWith('clips:book', expect.any(Function))
  expect(cacheUpdate.mock.calls[0][1](loads['clips:book'])[0]).toMatchObject({ note: 'Saved for A', revision: 2 })
  delete loads['clips:book']; delete loads['clips:other']; delete loadActions.updates['clips:other']; loadActions.cacheUpdate = null
})

it('refreshes the saved book after returning to it during a pending save', async () => {
  const otherBook = { ...book, document: 'other', title: 'Other' }
  loads['clips:book'] = [{ id: 'one', text: 'A passage', note: 'Old', revision: 1, created_at: 1 }]
  loads['clips:other'] = [{ id: 'two', text: 'Other passage', revision: 1, created_at: 1 }]
  const reloadBook = vi.fn()
  loadActions.reloads['clips:book'] = reloadBook
  const cacheUpdate = vi.fn()
  loadActions.cacheUpdate = cacheUpdate
  api.connectors.mockResolvedValue({ connectors: [] })
  let finish
  api.saveClippingNote.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  const view = render(<Book session={{}} book={book} books={[book, otherBook]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Edit note' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'Saved for A' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  view.rerender(<Book session={{}} book={otherBook} books={[book, otherBook]} onChange={vi.fn()} />)
  view.rerender(<Book session={{}} book={book} books={[book, otherBook]} onChange={vi.fn()} />)
  finish({ note: 'Saved for A', revision: 2 })
  await waitFor(() => expect(reloadBook).toHaveBeenCalledOnce())
  expect(cacheUpdate).toHaveBeenCalledWith('clips:book', expect.any(Function))
  delete loads['clips:book']; delete loads['clips:other']; delete loadActions.reloads['clips:book']; loadActions.cacheUpdate = null
})

it('keeps a second inline note editor open when the first save completes', async () => {
  loads['clips:book'] = [
    { id: 'one', text: 'First passage', note: 'First note', revision: 1, created_at: 1 },
    { id: 'two', text: 'Second passage', note: 'Second note', revision: 1, created_at: 1 },
  ]
  let finish
  api.saveClippingNote.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getAllByRole('button', { name: 'Edit note' })[0])
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'Saved first' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  fireEvent.click(screen.getByRole('button', { name: 'Edit note' }))
  const second = screen.getByRole('textbox', { name: 'Your note' })
  expect(second.value).toBe('Second note')
  await act(async () => finish({ note: 'Saved first', revision: 2 }))
  expect(screen.getByRole('textbox', { name: 'Your note' }).value).toBe('Second note')
  delete loads['clips:book']
})

it('keeps a reopened editor for the same clipping when an earlier save completes', async () => {
  loads['clips:book'] = [
    { id: 'one', text: 'First passage', note: 'First note', revision: 1, created_at: 1 },
    { id: 'two', text: 'Second passage', note: 'Second note', revision: 1, created_at: 1 },
  ]
  let finish
  api.saveClippingNote.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getAllByRole('button', { name: 'Edit note' })[0])
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'Saved first' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  fireEvent.click(screen.getByRole('button', { name: 'Edit note' }))
  fireEvent.click(screen.getByRole('button', { name: 'Edit note' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'New draft' } })
  await act(async () => finish({ note: 'Saved first', revision: 2 }))
  expect(screen.getByRole('textbox', { name: 'Your note' }).value).toBe('New draft')
  delete loads['clips:book']
})

it('shows a clipping note below its attribution on the book page', () => {
  loads['clips:book'] = [{ id: 'one', text: 'A passage', note: 'My note', revision: 4, created_at: 1,
    source: { kind: 'article', title: 'Harbour watch', feed: 'Harbour Journal' } }]
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  const credit = screen.getByText(/Harbour watch — Harbour Journal · via CrossPaper/)
  expect(credit.compareDocumentPosition(screen.getByText('My note')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  const pencil = screen.getByRole('button', { name: 'Edit note' })
  expect(screen.getByText('My note').closest('div').contains(pencil)).toBe(true)
  delete loads['clips:book']
})

it('offers the note as an option when sharing a clipping that has one', () => {
  render(<ClipShare session={{}} book={book} clip={{ id: 'one', text: 'A passage', note: 'My note' }} onClose={vi.fn()} />)
  expect(screen.getByRole('button', { name: 'Include note' })).toBeTruthy()
})

it('syncs just this book, disables repeat clicks and refreshes its details', async () => {
  loads['matches book'] = [{ id: 'bookorbit', name: 'BookOrbit', matched: true, sync: { read: true, write: true, enabled: true } }]
  let finish
  api.syncBook.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  const onChange = vi.fn()
  render(<Book session={{}} book={book} books={[book]} onChange={onChange} />)
  fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
  expect(screen.getByRole('button', { name: 'Syncing…' }).disabled).toBe(true)
  expect(api.syncBook).toHaveBeenCalledWith({}, 'bookorbit', 'book')
  finish({ queued: 1 })
  await waitFor(() => expect(onChange).toHaveBeenCalledOnce())
  expect(screen.getByRole('status').textContent).toBe('Updated. Sending your changes.')
  delete loads['matches book']
})

it('shows a failed sync and allows retry without reporting success', async () => {
  loads['matches book'] = [{ id: 'bookorbit', name: 'BookOrbit', matched: true, sync: { read: true, write: true, enabled: true } }]
  api.syncBook.mockRejectedValue(new Error('BookOrbit unavailable'))
  const onChange = vi.fn()
  render(<Book session={{}} book={book} books={[book]} onChange={onChange} />)
  fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
  expect((await screen.findByRole('alert')).textContent).toBe('BookOrbit unavailable')
  expect(screen.getByRole('button', { name: 'Sync now' }).disabled).toBe(false)
  expect(onChange).not.toHaveBeenCalled()
  delete loads['matches book']
})

const readerMatch = { id: 'readwise-reader', name: 'Readwise Reader', matched: true, source: 'manual', sync: { read: true, write: true, enabled: true } }
const booksMatch = { id: 'readwise-books', name: 'Readwise Books', matched: true, source: 'auto', sync: { read: false, write: true, enabled: true } }

it('groups Readwise and syncs Reader before Books with one button', async () => {
  loads['matches book'] = [booksMatch, readerMatch]
  api.syncBook.mockResolvedValue({ queued: 1 })
  const onChange = vi.fn()
  render(<Book session={{}} book={book} books={[book]} onChange={onChange} />)
  expect(screen.getByText('Readwise')).toBeTruthy()
  expect(screen.getByText('Matched')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Readwise match' }))
  expect(screen.getByRole('button', { name: 'Readwise Reader match' }).textContent).toContain('Matched by you')
  expect(screen.getByRole('button', { name: 'Readwise Books match' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
  await waitFor(() => expect(onChange).toHaveBeenCalledOnce())
  expect(api.syncBook.mock.calls).toEqual([[{}, 'readwise-reader', 'book'], [{}, 'readwise-books', 'book']])
  delete loads['matches book']
})

it('tries automatic Readwise matching and still syncs Books if Reader has no copy', async () => {
  loads['matches book'] = [{ ...readerMatch, matched: false, source: 'none' }, { ...booksMatch, matched: false, source: 'none' }]
  api.syncBook.mockResolvedValueOnce({ matched: false, queued: 0 }).mockResolvedValueOnce({ matched: false, queued: 1 })
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
  expect((await screen.findByRole('status')).textContent).toBe('Sending your changes. No Reader match found.')
  expect(api.syncBook).toHaveBeenCalledTimes(2)
  delete loads['matches book']
})

it('reports queued clippings for an unmatched Reader book', async () => {
  loads['matches book'] = [{ ...readerMatch, matched: false, source: 'none' }]
  api.syncBook.mockResolvedValue({ matched: false, queued: 1 })
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
  expect((await screen.findByRole('status')).textContent).toBe('Sending your changes. No Reader match found.')
  delete loads['matches book']
})

it('skips an explicit Readwise opt-out and syncs a Books-only match', async () => {
  loads['matches book'] = [{ ...readerMatch, matched: false }, booksMatch]
  api.syncBook.mockResolvedValue({ queued: 1 })
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
  await screen.findByRole('status')
  expect(api.syncBook.mock.calls).toEqual([[{}, 'readwise-books', 'book']])
  delete loads['matches book']
})

it('lets the user correct just the Books match when Reader is already matched', async () => {
  loads['matches book'] = [readerMatch, { ...booksMatch, matched: false, source: 'none' }]
  const pick = { externalId: '23', title: 'Middlemarch', author: 'George Eliot' }
  api.searchConnector.mockResolvedValue([pick])
  api.setMatch.mockResolvedValue({})
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  expect(screen.getByText('Books not matched')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Readwise match' }))
  fireEvent.click(screen.getByRole('button', { name: 'Readwise Books match' }))
  fireEvent.click(await screen.findByRole('button', { name: /George Eliot/ }))
  await waitFor(() => expect(api.setMatch).toHaveBeenCalledWith({}, 'readwise-books', 'book', pick))
  expect(screen.getByRole('button', { name: 'Readwise Reader match' }).textContent).toContain('Matched by you')
  delete loads['matches book']
})

it('turns syncing back on for a book that was set not to sync', async () => {
  loads['matches book'] = [{ ...readerMatch, matched: false, source: 'manual' }, booksMatch]
  api.searchConnector.mockResolvedValue([])
  api.clearMatch.mockResolvedValue({})
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Readwise match' }))
  fireEvent.click(screen.getByRole('button', { name: 'Readwise Reader match' }))
  expect(screen.queryByRole('button', { name: "Don't sync this book" })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Sync this book again' }))
  await waitFor(() => expect(api.clearMatch).toHaveBeenCalledWith({}, 'readwise-reader', 'book'))
  expect(api.setMatch).not.toHaveBeenCalled()
  delete loads['matches book']
})

it('syncs Readwise with only Reader linked', async () => {
  loads['matches book'] = [readerMatch]
  api.syncBook.mockResolvedValue({ queued: 1 })
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
  await screen.findByRole('status')
  expect(api.syncBook.mock.calls).toEqual([[{}, 'readwise-reader', 'book']])
  expect(screen.queryByText(/Books:/)).toBeNull()
  delete loads['matches book']
})

it('reports a Readwise failure while syncing the other service', async () => {
  loads['matches book'] = [readerMatch, booksMatch]
  api.syncBook.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce({ queued: 1 })
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
  expect((await screen.findByRole('alert')).textContent).toBe('Reader: Unavailable')
  expect(screen.getByRole('status').textContent).toBe('Sending your changes.')
  expect(screen.getByRole('button', { name: 'Sync now' }).disabled).toBe(false)
  delete loads['matches book']
})

it('shows a shared Readwise failure once and still reloads the matches', async () => {
  loads['matches book'] = [{ ...readerMatch, matched: false, source: 'none' }, { ...booksMatch, matched: false, source: 'none' }]
  const reload = loadActions.reloads['matches book'] = vi.fn()
  api.syncBook.mockRejectedValue(new Error('Readwise did not answer'))
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
  expect((await screen.findByRole('alert')).textContent).toBe('Readwise did not answer')
  expect(reload).toHaveBeenCalledOnce()
  delete loadActions.reloads['matches book']
  delete loads['matches book']
})

it('sets, clears and rolls back the user rating', async () => {
  const onChange = vi.fn()
  render(<Book session={{}} book={{ ...book, status: 'finished', user_rating: 3.5 }} books={[book]} onChange={onChange} />)
  expect(screen.getByText('Liked it')).toBeTruthy()
  api.setRating.mockResolvedValue({})
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 5 stars, Loved it' }))
  await waitFor(() => expect(api.setRating).toHaveBeenLastCalledWith({}, 'book', 5))
  await waitFor(() => expect(onChange).toHaveBeenCalled())
  expect(screen.getByText('Loved it')).toBeTruthy()
  expect(screen.getByText('Rated 5 stars, Loved it').getAttribute('aria-live')).toBe('polite')
  fireEvent.click(screen.getByRole('radio', { name: '5 stars, Loved it, tap again to clear' }))
  await waitFor(() => expect(api.setRating).toHaveBeenLastCalledWith({}, 'book', null))
  await waitFor(() => expect(screen.getByText('Tap to rate')).toBeTruthy())
  api.setRating.mockRejectedValue(new Error('offline'))
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 2 stars, It was okay' }))
  await waitFor(() => expect(screen.getByText('Tap to rate')).toBeTruthy())
})

it('reads the saved rating before the stars', () => {
  const { rerender } = render(<Book session={{}} book={{ ...book, status: 'finished', user_rating: 4 }} books={[book]} onChange={vi.fn()} />)
  expect(screen.getByText('Your rating: 4 of 5 stars, Really liked it')).toBeTruthy()
  rerender(<Book session={{}} book={{ ...book, status: 'finished', user_rating: null }} books={[book]} onChange={vi.fn()} />)
  expect(screen.getByText('Not rated yet')).toBeTruthy()
})

it('moving focus over the stars does not look like a rating', () => {
  render(<Book session={{}} book={{ ...book, status: 'finished', user_rating: 2 }} books={[book]} onChange={vi.fn()} />)
  fireEvent.focus(screen.getByRole('radio', { name: 'Rate 5 stars, Loved it' }))
  expect(screen.getByText('It was okay')).toBeTruthy()
  expect(api.setRating).not.toHaveBeenCalled()
})

it('saves taps one at a time and keeps the last one when an earlier save fails', async () => {
  let failFirst
  api.setRating.mockReturnValueOnce(new Promise((_, reject) => { failFirst = reject })).mockResolvedValueOnce({})
  render(<Book session={{}} book={{ ...book, status: 'finished' }} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 2 stars, It was okay' }))
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 4 stars, Really liked it' }))
  await new Promise((r) => setTimeout(r, 0))
  expect(api.setRating).toHaveBeenCalledTimes(1) // the second save waits for the first
  failFirst(new Error('offline'))
  await waitFor(() => expect(screen.getByText('Rated 4 stars, Really liked it')).toBeTruthy())
  expect(api.setRating).toHaveBeenLastCalledWith({}, book.document, 4)
  expect(screen.getByText('Really liked it')).toBeTruthy()
})

it('shows the stars for finished and abandoned books, and books already rated', () => {
  const { rerender } = render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  expect(screen.queryByRole('radiogroup', { name: 'Your rating' })).toBeNull()
  for (const b of [{ ...book, status: 'finished' }, { ...book, status: 'dnf' }, { ...book, user_rating: 4 }]) {
    rerender(<Book session={{}} book={b} books={[b]} onChange={vi.fn()} />)
    expect(screen.getByRole('radiogroup', { name: 'Your rating' })).toBeTruthy()
  }
})

it('makes the stars one Tab stop with arrow keys between them', () => {
  render(<Book session={{}} book={{ ...book, user_rating: 3 }} books={[book]} onChange={vi.fn()} />)
  const radios = screen.getAllByRole('radio')
  expect(radios.map((r) => r.tabIndex)).toEqual([-1, -1, 0, -1, -1])
  radios[2].focus()
  fireEvent.keyDown(radios[2], { key: 'ArrowRight' })
  expect(document.activeElement).toBe(radios[3])
  fireEvent.keyDown(radios[3], { key: 'Home' })
  expect(document.activeElement).toBe(radios[0])
  fireEvent.keyDown(radios[0], { key: 'ArrowLeft' })
  expect(document.activeElement).toBe(radios[0])
})

it('saves the chosen status and refreshes the book', async () => {
  const onChange = vi.fn()
  api.setStatus.mockResolvedValue({})
  render(<Book session={{}} book={book} books={[book]} onChange={onChange} />)
  fireEvent.change(screen.getByLabelText('Reading status'), { target: { value: 'finished' } })
  await waitFor(() => expect(onChange).toHaveBeenCalledOnce())
  expect(api.setStatus).toHaveBeenCalledWith({}, 'book', 'finished')
})

it('says when a book has no synced position', () => {
  render(<Book session={{}} book={{ ...book, history_only: true }} books={[book]} onChange={vi.fn()} />)
  expect(screen.getByText('Historical reading · No synced position')).toBeTruthy()
  expect(screen.queryByText('62%')).toBeNull()
})

it('moves the book to another status from the menu', async () => {
  const onChange = vi.fn()
  api.setStatus.mockResolvedValue({})
  render(<Book session={{}} book={book} books={[book]} onChange={onChange} />)
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
  expect(screen.getAllByRole('menuitem', { name: /^Move to/ }).map((item) => item.textContent.trim())).toEqual(['Move to Paused', 'Move to Finished', 'Move to Did Not Finish'])
  fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Did Not Finish' }))
  await waitFor(() => expect(onChange).toHaveBeenCalledOnce())
  expect(api.setStatus).toHaveBeenCalledWith({}, 'book', 'dnf')
})

it('keeps the saved status and allows retry after a failed update', async () => {
  const onChange = vi.fn()
  api.setStatus.mockRejectedValue(new Error('Connection lost'))
  render(<Book session={{}} book={book} books={[book]} onChange={onChange} />)
  const select = screen.getByLabelText('Reading status')
  fireEvent.change(select, { target: { value: 'paused' } })
  expect((await screen.findByRole('alert')).textContent).toBe('Connection lost')
  expect(select.value).toBe('reading')
  expect(select.disabled).toBe(false)
  expect(onChange).not.toHaveBeenCalled()
  api.setStatus.mockResolvedValue({})
  fireEvent.change(select, { target: { value: 'paused' } })
  await waitFor(() => expect(onChange).toHaveBeenCalledOnce())
  expect(screen.queryByRole('alert')).toBeNull()
})

it('offers hidden untitled syncs as merge candidates with device, progress and last sync', async () => {
  loads['untitled books'] = [{ document: 'koreader-hash', device: 'Kobo', percentage: 0.41, timestamp: Date.now() / 1000 - 7200 }]
  const nativeConfirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  api.merge.mockResolvedValue({})
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByLabelText('More'))
  fireEvent.click(screen.getByRole('menuitem', { name: /Merge a duplicate/ }))
  expect(screen.getByText('41% · Kobo · synced 2h ago')).toBeTruthy()
  fireEvent.click(screen.getByText('Untitled book'))
  expect(api.merge).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Merge', exact: true }))
  await waitFor(() => expect(api.merge).toHaveBeenCalledWith({}, 'koreader-hash', 'book', true))
  expect(nativeConfirm).not.toHaveBeenCalled()
  delete loads['untitled books']
})

it.each([
  ['kindle', 'Kindle', true, false, 'Updated.'],
  ['hardcover', 'Hardcover', false, true, 'Sending your changes.'],
  ['kosync', 'KOSync', false, true, 'Sending your changes.'],
])('syncs %s with direction-specific feedback', async (id, name, read, write, message) => {
  loads['matches book'] = [{ id, name, matched: true, match_by: id === 'kosync' ? 'document' : 'metadata',
    sync: { read, write, enabled: true } }]
  api.syncBook.mockResolvedValue({ applied: read ? 1 : 0, queued: write ? 1 : 0 })
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
  expect((await screen.findByRole('status')).textContent).toBe(message)
  expect(api.syncBook).toHaveBeenCalledWith({}, id, 'book')
  expect(!!screen.queryByRole('button', { name: `${name} match` })).toBe(id !== 'kosync')
  delete loads['matches book']
})

const other = { ...book, document: 'other', title: 'Other copy' }
const openBookAction = (action) => {
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
  fireEvent.click(screen.getByRole('menuitem', { name: action }))
}

it.each(['Cancel', 'Close'])('cancels book actions with %s without requests', (dismiss) => {
  render(<Book session={{}} book={{ ...book, aliases: ['alias'] }} books={[book, other]} onChange={vi.fn()} />)
  for (const action of ['Remove from library', 'Separate merged copy', 'Merge a duplicate']) {
    openBookAction(action)
    if (action === 'Merge a duplicate') fireEvent.click(screen.getByText('Other copy'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: dismiss }))
    if (action === 'Merge a duplicate') {
      expect(screen.getByRole('dialog', { name: 'Merge duplicate books' })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    }
    expect(screen.queryByRole('dialog')).toBeNull()
  }
  expect(api.merge).not.toHaveBeenCalled()
  expect(api.unmerge).not.toHaveBeenCalled()
  expect(api.removeBook).not.toHaveBeenCalled()
})

it('preserves the selected merge and stats choice across a failure and retry', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(false)
  api.merge.mockRejectedValueOnce(new Error('Merge failed')).mockResolvedValue({})
  const onChange = vi.fn()
  render(<Book session={{}} book={book} books={[book, other]} onChange={onChange} />)
  openBookAction('Merge a duplicate')
  fireEvent.click(screen.getByRole('checkbox', { name: /Combine reading stats/ }))
  fireEvent.click(screen.getByText('Other copy'))
  const dialog = screen.getByRole('dialog')
  expect(dialog.textContent).toContain('The farthest-along reading position from either copy is kept.')
  expect(dialog.textContent).toContain('Clippings and service matches are combined.')
  expect(dialog.textContent).toContain('Reading stats are not combined.')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Merge', exact: true }))
  expect((await within(dialog).findByRole('alert')).textContent).toBe('Merge failed')
  expect(onChange).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Merge', exact: true }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.merge).toHaveBeenNthCalledWith(1, {}, 'other', 'book', false)
  expect(api.merge).toHaveBeenNthCalledWith(2, {}, 'other', 'book', false)
  expect(onChange).toHaveBeenCalledOnce()
})

it('shows removal failures and refreshes only after confirmed removal succeeds', async () => {
  const nativeConfirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  api.removeBook.mockRejectedValueOnce(new Error('Remove failed')).mockResolvedValue({})
  const onChange = vi.fn()
  render(<Book session={{}} book={book} books={[book]} onChange={onChange} />)
  openBookAction('Remove from library')
  const dialog = screen.getByRole('dialog')
  expect(api.removeBook).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Remove', exact: true }))
  expect((await within(dialog).findByRole('alert')).textContent).toBe('Remove failed')
  expect(onChange).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Remove', exact: true }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.removeBook).toHaveBeenNthCalledWith(2, {}, 'book')
  expect(onChange).toHaveBeenCalledOnce()
  expect(location.hash).toBe('#/')
  expect(nativeConfirm).not.toHaveBeenCalled()
})

it('retries only unfinished separations after a partial failure', async () => {
  const nativeConfirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  api.unmerge.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Second copy failed')).mockResolvedValue({})
  const onChange = vi.fn()
  render(<Book session={{}} book={{ ...book, aliases: ['first', 'second'] }} books={[book]} onChange={onChange} />)
  openBookAction('Separate 2 merged copies')
  const dialog = screen.getByRole('dialog')
  expect(api.unmerge).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Separate', exact: true }))
  expect((await within(dialog).findByRole('alert')).textContent).toBe('Second copy failed')
  expect(onChange).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Separate', exact: true }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.unmerge.mock.calls).toEqual([[{}, 'first'], [{}, 'second'], [{}, 'second']])
  expect(onChange).toHaveBeenCalledOnce()
  expect(nativeConfirm).not.toHaveBeenCalled()
})

it('searches the books to merge by title, author or file, in any script', () => {
  const kanji = { ...book, document: 'kanji', title: '小学1年生 漢字にぐーんと強くなる', author: 'Unknown Author' }
  const orwell = { ...book, document: 'orwell', title: '1984', author: 'George Orwell', filename: 'nineteen.epub' }
  render(<Book session={{}} book={book} books={[book, kanji, orwell]} onChange={vi.fn()} />)
  openBookAction('Merge a duplicate')
  const search = screen.getByRole('searchbox', { name: 'Search books' })
  fireEvent.change(search, { target: { value: '漢字' } })
  expect(screen.getByText(kanji.title)).toBeTruthy()
  expect(screen.queryByText('1984')).toBeNull()
  fireEvent.change(search, { target: { value: 'ORWELL' } })  // case
  expect(screen.getByText('1984')).toBeTruthy()
  fireEvent.change(search, { target: { value: 'ｎｉｎｅｔｅｅｎ' } })  // full-width, matching the file name
  expect(screen.getByText('1984')).toBeTruthy()
  fireEvent.change(search, { target: { value: 'nothing like this' } })
  expect(screen.getByText('No book matches.')).toBeTruthy()
})

it('edits details in one form and sends only what changed', async () => {
  const onChange = vi.fn()
  api.setInfo.mockResolvedValue({})
  loads['about book'] = { description: 'Old blurb.' }
  render(<Book session={{}} book={{ ...book, author: 'George Eliot', moods: ['Dark', 'Tense'], genres: ['Classics'], release_year: 1871 }} books={[book]} onChange={onChange} />)
  openBookAction('Edit details')
  const mood = screen.getByRole('textbox', { name: 'Add a mood' })
  fireEvent.change(mood, { target: { value: 'Hopeful' } })
  fireEvent.keyDown(mood, { key: 'Enter' })
  fireEvent.change(mood, { target: { value: 'dark' } })  // already there, whatever the case
  fireEvent.keyDown(mood, { key: 'Enter' })
  fireEvent.click(screen.getByRole('button', { name: 'Remove Tense' }))
  fireEvent.click(screen.getByRole('button', { name: 'Remove Classics' }))  // emptied: saved empty
  fireEvent.change(screen.getByRole('textbox', { name: 'Release year' }), { target: { value: '1872' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(api.setInfo).toHaveBeenCalledWith({}, 'book', { moods: ['Dark', 'Hopeful'], genres: [], release_year: 1872 }))
  await waitFor(() => expect(onChange).toHaveBeenCalled())
})

it('edits only the author of a book without a stored title', async () => {
  api.setInfo.mockResolvedValue({})
  render(<Book session={{}} book={{ document: 'book', filename: 'scan.epub', percentage: 0.1 }} books={[]} onChange={vi.fn()} />)
  openBookAction('Edit details')
  fireEvent.change(screen.getByRole('textbox', { name: 'Author' }), { target: { value: 'Tove Jansson' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(api.setInfo).toHaveBeenCalledWith({}, 'book', { author: 'Tove Jansson' }))
})

it('prompts for a title and author on a book synced without metadata', async () => {
  api.setInfo.mockResolvedValue({})
  const onChange = vi.fn()
  render(<Book session={{}} book={{ document: 'koreader-hash', percentage: 0.41, device: 'Kobo', timestamp: Date.now() / 1000 - 60 }} books={[]} onChange={onChange} />)
  expect(screen.getByRole('heading', { name: 'Untitled book' })).toBeTruthy()
  expect(screen.getByText('41%')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Add title & author' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Moominland Midwinter' } })
  fireEvent.change(screen.getByRole('textbox', { name: 'Author' }), { target: { value: 'Tove Jansson' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(api.setInfo).toHaveBeenCalledWith({}, 'koreader-hash', { title: 'Moominland Midwinter', author: 'Tove Jansson' }))
  await waitFor(() => expect(onChange).toHaveBeenCalledOnce())
  expect(screen.queryByRole('textbox', { name: 'Title' })).toBeNull()
})

it('does not prompt for metadata on a titled book', () => {
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  expect(screen.queryByRole('button', { name: 'Add title & author' })).toBeNull()
})

it('credits Hardcover only for a description it supplied', () => {
  loads['about book'] = { description: 'From the catalog.', manual: false }
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  expect(screen.queryByText('via Hardcover')).toBeTruthy()
  cleanup()
  loads['about book'] = { description: 'My own words.', manual: true }
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  expect(screen.getByText('My own words.')).toBeTruthy()
  expect(screen.queryByText('via Hardcover')).toBeNull()
  delete loads['about book']
})

it('offers Share in the menu for reading and finished books only', () => {
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
  expect(screen.getByRole('menuitem', { name: 'Share' })).toBeTruthy()
  cleanup()
  render(<Book session={{}} book={{ ...book, status: 'finished', history_only: true }} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
  expect(screen.getByRole('menuitem', { name: 'Share' })).toBeTruthy()
  cleanup()
  render(<Book session={{}} book={{ ...book, status: 'paused' }} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
  expect(screen.queryByRole('menuitem', { name: 'Share' })).toBeNull()
})

it('builds the progress card from the book, its activity and device stats', async () => {
  const { progressCard } = await import('./Book.jsx')
  vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000 + 9 * 86400_000)
  const card = progressCard(
    { ...book, author: 'George Eliot', series: 'Novels', series_position: 2, moods: ['Reflective', 'Slow-paced', 'Emotional'] },
    // A reread: activity's pages_read is the furthest ever reached; the card follows the current 62%.
    { page_count: 880, pages_read: 880, started_at: 1_700_000_000 },
    { combined: { seconds: 41_400, sessions: 23, avg_fwd: 48, start_date: 0 },
      devices: [{ updated_at: 1, stats: { eta: 99 } }, { updated_at: 2, stats: { eta: 25_200 } }] },
  )
  expect(card).toMatchObject({
    title: 'Middlemarch', author: 'George Eliot', series: 'Novels · Book 2', progress: 0.62,
    pages: 'Page 546 of 880', left: '7h left', moods: ['Reflective', 'Emotional'],
    tiles: [['time read', '11h 30m'], ['days reading', '9'], ['sessions', '23'], ['per page', '48s']],
  })
  // Sync history only: print pages from the percentage, and the start date.
  expect(progressCard({ ...book, page_count: 200 }, { started_at: 1_700_000_000 }, null)).toMatchObject({
    pages: 'Page 124 of 200', left: null, tiles: [['days reading', '9'], ['started', expect.any(String)]],
  })
  // Finished: a full bar, the whole book's pages and how long it took, whatever the last synced position.
  expect(
    progressCard({ ...book, status: 'finished', page_count: 200 }, { started_at: 1_700_000_000, finished_at: 1_700_000_000 + 4 * 86400 }, { combined: { seconds: 3600, sessions: 5 }, devices: [{ updated_at: 1, stats: { eta: 99 } }] }),
  ).toMatchObject({
    label: 'Finished', caption: expect.stringMatching(/^on /), progress: 1, pages: '200 pages', left: null,
    tiles: [['time read', '1h'], ['days to finish', '4'], ['sessions', '5']],
  })
})

it('rolls back to the last saved rating when queued saves fail', async () => {
  let failFirst
  api.setRating.mockReturnValueOnce(new Promise((_, reject) => { failFirst = reject })).mockRejectedValueOnce(new Error('offline'))
  render(<Book session={{}} book={{ ...book, status: 'finished' }} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 2 stars, It was okay' }))
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 4 stars, Really liked it' }))
  failFirst(new Error('offline'))
  await waitFor(() => expect(screen.getByText('Not rated yet')).toBeTruthy()) // not the unsaved 2
})

it('rolls back to a queued save that did succeed', async () => {
  api.setRating.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('offline'))
  render(<Book session={{}} book={{ ...book, status: 'finished' }} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 2 stars, It was okay' }))
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 4 stars, Really liked it' }))
  await waitFor(() => expect(api.setRating).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(screen.getByText('Your rating: 2 of 5 stars, It was okay')).toBeTruthy())
})

it('clears an imported half rating with its checked star', async () => {
  api.setRating.mockResolvedValue({})
  render(<Book session={{}} book={{ ...book, status: 'finished', user_rating: 3.5 }} books={[book]} onChange={vi.fn()} />)
  const checked = screen.getByRole('radio', { name: '3 stars, Liked it, tap again to clear' })
  expect(checked.getAttribute('aria-checked')).toBe('true')
  fireEvent.click(checked)
  await waitFor(() => expect(api.setRating).toHaveBeenLastCalledWith({}, 'book', null))
})

it('treats an imported 0 as not rated', () => {
  render(<Book session={{}} book={{ ...book, status: 'finished', user_rating: 0 }} books={[book]} onChange={vi.fn()} />)
  expect(screen.getByText('Not rated yet')).toBeTruthy()
  expect(screen.getAllByRole('radio').some((r) => r.getAttribute('aria-checked') === 'true')).toBe(false)
})

it('clips a quarter star at the star size, not the button size', () => {
  const { container } = render(<Book session={{}} book={{ ...book, status: 'finished', user_rating: 3.25 }} books={[book]} onChange={vi.fn()} />)
  const clips = [...container.querySelectorAll('[role="radio"] [style*="clip-path"]')]
  expect(clips[3].style.clipPath).toBe('inset(0 75% 0 0)')
  expect(clips[3].className).toContain('size-6')
})

it('keeps tap order when the sheet is closed and reopened mid-save', async () => {
  let finishFirst
  api.setRating.mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve })).mockResolvedValueOnce({})
  const b = { ...book, document: 'reopen', status: 'finished' }
  const first = render(<Book session={{}} book={b} books={[b]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 2 stars, It was okay' }))
  first.unmount()
  render(<Book session={{}} book={b} books={[b]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 4 stars, Really liked it' }))
  await new Promise((r) => setTimeout(r, 0))
  expect(api.setRating).toHaveBeenCalledTimes(1)
  finishFirst({})
  await waitFor(() => expect(api.setRating).toHaveBeenLastCalledWith({}, 'reopen', 4))
})

it('keeps rating saves of two accounts apart', async () => {
  let finishOld, failNew
  api.setRating
    .mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve }))
    .mockReturnValueOnce(new Promise((_, reject) => { failNew = reject }))
  const b = { ...book, document: 'shared', status: 'finished' }
  const first = render(<Book session={{ username: 'old' }} book={b} books={[b]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 2 stars, It was okay' }))
  first.unmount()
  render(<Book session={{ username: 'new' }} book={b} books={[b]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 4 stars, Really liked it' }))
  // Not queued behind the other account's save.
  await waitFor(() => expect(api.setRating).toHaveBeenCalledTimes(2))
  finishOld({})
  await new Promise((r) => setTimeout(r, 0))
  failNew(new Error('offline'))
  await waitFor(() => expect(screen.getByText('Not rated yet')).toBeTruthy())
})

it('ignores a late result for the book shown before', async () => {
  let failA
  api.setRating.mockReturnValueOnce(new Promise((_, reject) => { failA = reject }))
  const a = { ...book, document: 'a', status: 'finished' }
  const b = { ...book, document: 'b', status: 'finished', user_rating: 4 }
  const view = render(<Book session={{}} book={a} books={[a]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 2 stars, It was okay' }))
  view.rerender(<Book session={{}} book={b} books={[b]} onChange={vi.fn()} />)
  failA(new Error('offline'))
  await new Promise((r) => setTimeout(r, 0))
  expect(screen.getByText('Your rating: 4 of 5 stars, Really liked it')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('hides the stars on a book in progress with an imported 0', () => {
  render(<Book session={{}} book={{ ...book, user_rating: 0 }} books={[book]} onChange={vi.fn()} />)
  expect(screen.queryByRole('radiogroup', { name: 'Your rating' })).toBeNull()
})

it('keeps the newest tap when a reload from an older save arrives', async () => {
  let finishFour
  api.setRating.mockResolvedValueOnce({}).mockReturnValueOnce(new Promise((r) => { finishFour = r }))
  const b = { ...book, status: 'finished' }
  const { rerender } = render(<Book session={{}} book={b} books={[b]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 2 stars, It was okay' }))
  await waitFor(() => expect(api.setRating).toHaveBeenCalledTimes(1))
  fireEvent.click(screen.getByRole('radio', { name: 'Rate 4 stars, Really liked it' }))
  // The reload after the first save comes back with 2 while 4 is still being saved.
  rerender(<Book session={{}} book={{ ...b, user_rating: 2 }} books={[b]} onChange={vi.fn()} />)
  expect(screen.getByText('Your rating: 4 of 5 stars, Really liked it')).toBeTruthy()
  finishFour({})
  await waitFor(() => expect(api.setRating).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(screen.getByText('Your rating: 4 of 5 stars, Really liked it')).toBeTruthy())
})

it('shows the year and the Hardcover rating with moods and genres', () => {
  const { rerender } = render(<Book session={{}} book={{ ...book, rating: 4.23, release_year: 1871 }} books={[book]} onChange={vi.fn()} />)
  expect(screen.getByText('Published').nextSibling.textContent).toBe('1871')
  expect(screen.getByText('Hardcover rating').nextSibling.textContent).toBe('4.2')
  rerender(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  expect(screen.queryByText('Published')).toBeNull()
  expect(screen.queryByText('Hardcover rating')).toBeNull()
})
