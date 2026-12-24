// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const load = vi.hoisted(() => {
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  return { error: null, data: {} }
})
vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./nativeSheet.testing.js')).invoke }))
vi.mock('./api.js', () => ({ isApp: false, untitled: () => false, api: { setDates: vi.fn(), setInfo: vi.fn(), deleteClipping: vi.fn(), merge: vi.fn(), searchConnector: vi.fn(), setMatch: vi.fn(), syncBook: vi.fn(), untitledBooks: vi.fn(), connectors: vi.fn().mockResolvedValue({ connectors: [] }) } }))
vi.mock('./ui.jsx', async (original) => ({ ...await original(), useLoad: (fn, deps, memo) => [load.data[memo] ?? null, load.error, vi.fn(), false, null, vi.fn(), vi.fn()] }))
vi.mock('./tabbar.js', () => ({ useSheet() {}, useNativeBack() {}, useNativeButton() {} }))
vi.mock('./SpotifyCard.jsx', () => ({ default: () => null }))
import { fire, row, setNative, sheet, sheets } from './nativeSheet.testing.js'
import Book, { DeleteClip } from './Book.jsx'
import { api } from './api.js'

const book = { document: 'book', title: 'Middlemarch', status: 'reading', percentage: 0.62, release_year: 1871, cover_url: '/cover.jpg' }
const noon = (y, m, d) => new Date(y, m - 1, d, 12).getTime() / 1000
beforeEach(() => setNative(true))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  setNative(false)
  load.error = null
  load.data = {}
})

function open(item, activity, books = [book]) {
  render(<Book session={{}} book={book} books={books} activity={activity} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
  fireEvent.click(screen.getByRole('menuitem', { name: item }))
}

it('edits reading dates in a native sheet with the same save and error handling', async () => {
  let fail
  api.setDates.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject })).mockResolvedValue({})
  open('Reading dates', { started_at: noon(2026, 3, 2), start_manual: true })
  await waitFor(() => expect(sheet().title).toBe('Reading dates'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(row('start_date')).toEqual({ id: 'start_date', kind: 'datetime', label: 'Started', value: '2026-03-02' })
  expect(row('finished_date').value).toBe('')
  expect(row('reader')).toMatchObject({ label: "Use reader's dates", disabled: false })

  fire('onField', 'finished_date', '2026-03-01')
  fire('onSubmit', 'save')
  await waitFor(() => expect(row('error')).toMatchObject({ label: 'The start date is after the finish date.', destructive: true }))
  expect(api.setDates).not.toHaveBeenCalled()

  fire('onField', 'finished_date', '2026-04-09')
  fire('onSubmit', 'save')
  await waitFor(() => expect(row('save').disabled).toBe(true))
  expect(api.setDates).toHaveBeenCalledWith({}, 'book', { finished_date: '2026-04-09' })
  await act(async () => fail(new Error('Server down')))
  await waitFor(() => expect(row('error').label).toBe('Server down'))
  expect(row('save').disabled).toBe(false)

  fire('onField', 'start_date', '')
  fire('onField', 'finished_date', '')
  fire('onSubmit', 'save')
  expect(api.setDates).toHaveBeenLastCalledWith({}, 'book', { start_date: null })
  fire('onRow', 'reader')
  expect(api.setDates).toHaveBeenLastCalledWith({}, 'book', { start_date: null, finished_date: null })
})

it('edit details sends chips and number fields and keeps the form rules', async () => {
  api.setInfo.mockResolvedValue({})
  open('Edit details')
  await waitFor(() => expect(sheet().title).toBe('Edit details'))
  expect(row('genres')).toEqual({ id: 'genres', kind: 'chips', label: 'Genres', value: '[]', max: 10, placeholder: 'Add a genre' })
  expect(row('year')).toMatchObject({ kind: 'textfield', value: '1871', keyboard: 'number' })
  fire('onField', 'genres', JSON.stringify(['Novel', ' novel ', 'Realism']))
  fire('onField', 'year', '18a72')
  await waitFor(() => expect(row('year').value).toBe('1872'))
  expect(row('genres').value).toBe('["Novel","Realism"]')
  fire('onField', 'title', ' ')
  fire('onSubmit', 'save')
  await waitFor(() => expect(row('error').label).toBe('A title is needed'))
  fire('onField', 'title', 'Middlemarch')
  fire('onSubmit', 'save')
  await waitFor(() => expect(api.setInfo).toHaveBeenCalledWith({}, 'book', { genres: ['Novel', 'Realism'], release_year: 1872 }))
})

it('shows a failed delete in the sheet, where a toast would be covered', async () => {
  api.deleteClipping.mockRejectedValueOnce(new Error('Server down'))
  render(<DeleteClip session={{}} document="book" clip={{ id: 'c', text: 'A line' }} onDone={vi.fn()} onClose={vi.fn()} />)
  await waitFor(() => expect(sheet().title).toBe('Delete this clip?'))
  fire('onSubmit', 'delete')
  await waitFor(() => expect(row('error')).toMatchObject({ label: 'Server down', destructive: true }))
  expect(row('delete').disabled).toBe(false)
})

it('shows a failed cover change in the sheet', async () => {
  api.setInfo.mockRejectedValueOnce(new Error('Server down'))
  open('Change cover')
  await waitFor(() => expect(sheet().title).toBe('Choose a cover'))
  fire('onRow', 'auto')
  await waitFor(() => expect(row('error').label).toBe('Server down'))
  expect(api.setInfo).toHaveBeenCalledWith({}, 'book', { cover_url: null })
})

it('says that covers are missing when the error has no message', async () => {
  load.error = 'offline'
  open('Change cover')
  await waitFor(() => expect(row('error').label).toBe("Couldn't load covers"))
})

it('finds a book to merge and asks before merging it', async () => {
  api.merge.mockResolvedValue({})
  open(/Merge a duplicate/, undefined, [book, { document: 'b2', title: 'Middlemarch' }, { document: 'b3', title: 'Circe' }])
  await waitFor(() => expect(row('book:b2').badge).toBe('Likely duplicate'))
  fire('onField', 'query', 'circ')
  await waitFor(() => expect(row('book:b2')).toBeUndefined())
  fire('onRow', 'book:b2') // tapped just before the search hid it
  await waitFor(() => expect(sheet().title).toBe('Merge with "Middlemarch"?'))
  fire('onRow', 'cancel')
  await waitFor(() => expect(sheet().title).toBe('Merge duplicate books'))
  fire('onRow', 'book:gone')
  fire('onField', 'stats', 'false')
  fire('onRow', 'book:b3')
  await waitFor(() => expect(sheet().title).toBe('Merge with "Circe"?'))
  fire('onSubmit', 'submit')
  await waitFor(() => expect(api.merge).toHaveBeenCalledWith({}, 'b3', 'book', false))
})

const services = [
  { id: 'readwise-reader', name: 'Readwise Reader', matched: true, source: 'manual', sync: { read: true, write: true, enabled: true } },
  { id: 'readwise-books', name: 'Readwise Books', matched: false, source: 'none', sync: { read: false, write: true, enabled: false } },
  { id: 'hardcover', name: 'Hardcover', matched: true, source: 'auto', sync: { read: false, write: true, enabled: true } },
]
const openMatch = (name) => {
  load.data['matches book'] = services
  render(<Book session={{}} book={book} books={[book]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: `${name} match` }))
}

it('picks a Readwise match in one native sheet, with Reader and Books first', async () => {
  const reader = { externalId: 'r', title: 'Reader copy' }
  const books = { externalId: '23', title: 'Middlemarch', author: 'George Eliot', edition: 'e1' }
  let found
  api.searchConnector.mockImplementation(async (_, id) => id === 'readwise-books' ? new Promise((done) => { found = done }) : [reader])
  api.setMatch.mockRejectedValueOnce(new Error('Server down')).mockResolvedValue({})
  openMatch('Readwise')
  await waitFor(() => expect(sheet()).toMatchObject({ title: 'Readwise', back: false }))
  const { id } = sheet()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(sheet().rows).toEqual([
    { id: 'readwise-reader', label: 'Reader', detail: 'Matched by you' },
    { id: 'readwise-books', label: 'Books', detail: 'Not matched · Sync unavailable' },
  ])
  fire('onRow', 'readwise-reader')
  await waitFor(() => expect(row('result:r').label).toBe('Reader copy'))
  fire('onBack')
  await waitFor(() => expect(sheet().title).toBe('Readwise'))

  fire('onRow', 'readwise-books')
  await waitFor(() => expect(sheet()).toMatchObject({ id, title: 'Readwise Books', back: true }))
  expect(row('q').value).toBe('Middlemarch')
  // Reader's match must not show here while Books is still searching.
  expect(row('result:r')).toBeUndefined()
  expect(row('status').label).toBe('Searching…')
  await act(async () => found([books]))
  await waitFor(() => expect(row('result:23')).toMatchObject({ label: 'Middlemarch', detail: 'George Eliot' }))
  fire('onRow', 'result:23')
  await waitFor(() => expect(row('error')).toMatchObject({ label: 'Server down', destructive: true }))
  fire('onRow', 'result:23')
  await waitFor(() => expect(sheet().title).toBe('Readwise'))
  expect(api.setMatch).toHaveBeenLastCalledWith({}, 'readwise-books', 'book', books)
})

it('searches a service while you type and keeps only the last answer', async () => {
  const answers = {}
  api.searchConnector.mockImplementation((_, id, text) => new Promise((done) => { answers[text] = done }))
  api.setMatch.mockResolvedValue({})
  load.data['candidates hardcover'] = [{ externalId: 'c', title: 'Now reading' }]
  openMatch('Hardcover')
  await waitFor(() => expect(sheet()).toMatchObject({ title: 'Hardcover', back: false }))
  expect(row('reading:c').badge).toBe('Currently reading')
  fire('onField', 'q', 'Cir')
  fire('onField', 'q', 'Circe')
  await waitFor(() => expect(answers.Circe).toBeTruthy(), { timeout: 2000 })
  expect(answers.Cir).toBeUndefined()
  await act(async () => { answers.Circe([]); answers.Middlemarch([{ externalId: 'old', title: 'Old answer' }]) })
  await waitFor(() => expect(row('status').label).toBe('No matches found.'))
  expect(row('result:old')).toBeUndefined()
  fire('onRow', 'none')
  await waitFor(() => expect(api.setMatch).toHaveBeenCalledWith({}, 'hardcover', 'book', null))
})

it('clearing the search takes its results away', async () => {
  api.searchConnector.mockResolvedValue([{ externalId: '1', title: 'Middlemarch' }])
  openMatch('Hardcover')
  await waitFor(() => expect(row('result:1')).toBeTruthy())
  fire('onField', 'q', '')
  await waitFor(() => expect(row('result:1')).toBeUndefined())
  expect(row('status')).toBeUndefined()
})

it('a save that ends late leaves the service that is open now alone', async () => {
  const saves = {}
  api.searchConnector.mockResolvedValue([{ externalId: '1', title: 'Middlemarch' }])
  api.setMatch.mockImplementation((_, id) => new Promise((done, fail) => { saves[id] = { done, fail } }))
  openMatch('Readwise')
  const pick = async (id, title) => {
    await waitFor(() => expect(sheet().title).toBe('Readwise'))
    fire('onRow', id)
    await waitFor(() => { expect(sheet().title).toBe(title); expect(row('result:1')).toBeTruthy() })
    fire('onRow', 'result:1')
    await waitFor(() => expect(row('result:1').disabled).toBe(true))
  }
  await pick('readwise-reader', 'Readwise Reader')
  fire('onBack')
  await pick('readwise-books', 'Readwise Books')
  await act(async () => saves['readwise-reader'].fail(new Error('Reader is down')))
  expect(row('error')).toBeUndefined()
  expect(row('result:1').disabled).toBe(true)

  fire('onBack')
  await pick('readwise-reader', 'Readwise Reader')
  await act(async () => saves['readwise-books'].done({}))
  expect(sheet().title).toBe('Readwise Reader')
})

it('stays closed when a save ends after the sheet was closed', async () => {
  let done
  api.searchConnector.mockResolvedValue([{ externalId: '1', title: 'Middlemarch' }])
  api.setMatch.mockImplementation(() => new Promise((resolve) => { done = resolve }))
  openMatch('Readwise')
  await waitFor(() => expect(sheet().title).toBe('Readwise'))
  fire('onRow', 'readwise-books')
  await waitFor(() => expect(row('result:1')).toBeTruthy())
  fire('onRow', 'result:1')
  fire('onDismiss')
  const shown = sheets().length
  await act(async () => done({}))
  expect(sheets().length).toBe(shown)
})

it('a new match replaces the message of the last sync', async () => {
  api.syncBook.mockRejectedValue(new Error('Hardcover is down'))
  api.searchConnector.mockResolvedValue([{ externalId: '1', title: 'Middlemarch' }])
  api.setMatch.mockResolvedValue({})
  openMatch('Hardcover')
  fireEvent.click(screen.getAllByRole('button', { name: 'Sync now' }).at(-1))
  expect((await screen.findByRole('alert')).textContent).toBe('Hardcover is down')
  fire('onRow', 'result:1')
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
})
