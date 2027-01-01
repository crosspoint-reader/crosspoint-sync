// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
vi.hoisted(() => { window.scrollTo = vi.fn(); window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) })
vi.mock('./api.js', async (original) => ({ ...await original(), isApp: false, cached: { clippings: () => null }, api: { allClippings: vi.fn(), clippings: vi.fn(), connectors: vi.fn(), addMicroblogClipping: vi.fn(), microblogClippingPosts: vi.fn(), recreateMicroblogPost: vi.fn(), microblogDestinations: vi.fn(), saveClippingNote: vi.fn() } }))
vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./nativeSheet.testing.js')).invoke }))
vi.mock('./tabbar.js', () => ({ useSheet() {}, useNativeBack() {}, useNativeButton() {}, useNativeSearch() {} }))
vi.mock('./ui.jsx', async (original) => ({ ...await original(), Cover: () => null }))
import Clippings from './Clippings.jsx'
import { api } from './api.js'
import { fire, invoke, row, setNative } from './nativeSheet.testing.js'
import { LoadCacheProvider, useLoad } from './ui.jsx'

const session = { server: 'https://sync.test', username: 'reader', key: 'secret' }
const books = [{ document: 'book', title: 'Test book', author: 'An author', cover_url: '/cover.jpg' }]
beforeEach(() => {
  vi.resetAllMocks()
  api.allClippings.mockResolvedValue([{ id: 'one', document: 'book', text: 'A passage', created_at: 1 }])
  api.connectors.mockResolvedValue({ connectors: [{ id: 'microblog', linked: true }] })
  api.addMicroblogClipping.mockResolvedValue({ queued: true, waiting_for_match: false })
  api.microblogClippingPosts.mockResolvedValue({ items: [] })
  api.recreateMicroblogPost.mockResolvedValue({ queued: true })
  api.microblogDestinations.mockResolvedValue({ items: [{ uid: 'https://first.micro.blog/', name: 'Previous' }, { uid: 'https://new.micro.blog/', name: 'New' }], selected: 'https://new.micro.blog/' })
  api.saveClippingNote.mockResolvedValue({ note: 'My thought', revision: 2 })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

const openFilter = async () => fireEvent.click(await screen.findByRole('button', { name: /^Filter/ }))
const pick = async (name, value) => {
  await openFilter()
  fireEvent.change(screen.getByLabelText(name), { target: { value } })
  fireEvent.click(screen.getByRole('button', { name: /^Show \d+ clipping/ }))
}
const copyMarkdown = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'More' }))
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent.trim())).toEqual(['Copy Markdown', 'Save .md'])
  fireEvent.click(screen.getByRole('menuitem', { name: 'Copy Markdown' }))
}

it('recovers a clipping list with no saved copy after a note save invalidates its read', async () => {
  vi.useFakeTimers()
  try {
    const stale = Object.assign(new Error('Reading data changed while loading'), { stale: true })
    api.allClippings.mockRejectedValueOnce(stale)
      .mockResolvedValueOnce([{ id: 'one', document: 'book', text: 'Fresh passage', created_at: 1 }])
    render(<LoadCacheProvider><Clippings session={session} books={books} /></LoadCacheProvider>)
    await act(async () => {})
    expect(screen.getByText('Reading data changed while loading')).toBeTruthy()
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(screen.getAllByText('Fresh passage')).toHaveLength(2)
    expect(screen.queryByText('Reading data changed while loading')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('adds a note to a clipping and refreshes both copies of it', async () => {
  api.allClippings.mockResolvedValueOnce([{ id: 'one', document: 'book', text: 'A passage', note: null, revision: 1, created_at: 1 }])
    .mockResolvedValue([{ id: 'one', document: 'book', text: 'A passage', note: 'My thought', revision: 2, created_at: 1 }])
  render(<Clippings session={session} books={books} />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Add note' }))[0])
  expect(screen.getByPlaceholderText('What stood out to you? Add a thought, make a connection, ask a question, or write down something you want to remember')).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('textbox', { name: 'Your note' }).closest('article')).toBeTruthy()
  expect(screen.getAllByRole('button', { name: 'Add note' })).toHaveLength(1)
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'My thought' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  await waitFor(() => expect(api.saveClippingNote).toHaveBeenCalledWith(session, 'book', 'one', 'My thought', 1))
  await waitFor(() => expect(screen.getAllByText('My thought')).toHaveLength(2))
})

it('updates a book memo after a note is saved from the hub', async () => {
  api.clippings.mockResolvedValueOnce([{ id: 'one', text: 'A passage', note: 'Old note', revision: 1, created_at: 1 }])
    .mockImplementation(() => new Promise(() => {}))
  api.allClippings.mockResolvedValue([{ id: 'one', document: 'book', text: 'A passage', note: 'Old note', revision: 1, created_at: 1 }])
  api.saveClippingNote.mockResolvedValue({ note: 'New note', revision: 2 })
  function BookMemo() {
    const [items] = useLoad(() => api.clippings(session, 'book'), [session], 'clips:book')
    return <div>{items?.[0]?.note ?? 'Loading book memo'}</div>
  }
  const view = render(<LoadCacheProvider><BookMemo /></LoadCacheProvider>)
  await screen.findByText('Old note')
  view.rerender(<LoadCacheProvider><Clippings session={session} books={books} /></LoadCacheProvider>)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Edit note' }))[0])
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'New note' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  await waitFor(() => expect(screen.getAllByText('New note')).toHaveLength(2))
  view.rerender(<LoadCacheProvider><BookMemo /></LoadCacheProvider>)
  expect(screen.getByText('New note')).toBeTruthy()
})

it('updates the active book when a hub save completes after navigation', async () => {
  const old = { id: 'one', document: 'book', text: 'A passage', note: 'Old note', revision: 1, created_at: 1 }
  api.allClippings.mockResolvedValue([old])
  api.clippings.mockResolvedValue([{ ...old }])
  let finishSave
  api.saveClippingNote.mockImplementation(() => new Promise((resolve) => { finishSave = resolve }))
  function BookMemo() {
    const [items] = useLoad(() => api.clippings(session, 'book'), [session], 'clips:book')
    return <div>{items?.[0]?.note ?? 'Loading book memo'}</div>
  }
  const view = render(<LoadCacheProvider><Clippings session={session} books={books} /></LoadCacheProvider>)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Edit note' }))[0])
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'New note' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  await waitFor(() => expect(api.saveClippingNote).toHaveBeenCalled())
  view.rerender(<LoadCacheProvider><BookMemo /></LoadCacheProvider>)
  await screen.findByText('Old note')
  await act(async () => finishSave({ note: 'New note', revision: 2 }))
  expect(screen.getByText('New note')).toBeTruthy()
})

it('closes an unsaved inline note field without changing the clipping', async () => {
  render(<Clippings session={session} books={books} />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Add note' }))[0])
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'Draft' } })
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('textbox', { name: 'Your note' })).toBeNull()
  expect(screen.getAllByRole('button', { name: 'Add note' })).toHaveLength(2)
  expect(api.saveClippingNote).not.toHaveBeenCalled()
})

it('does not treat a long press inside the note field as a clipping deletion', async () => {
  render(<Clippings session={session} books={books} />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Add note' }))[0])
  const field = screen.getByRole('textbox', { name: 'Your note' })
  vi.useFakeTimers()
  try {
    fireEvent.pointerDown(field, { pointerType: 'touch' })
    await act(async () => vi.advanceTimersByTime(600))
    expect(screen.queryByRole('dialog')).toBeNull()
  } finally {
    fireEvent.pointerUp(field, { pointerType: 'touch' })
    vi.useRealTimers()
  }
})

it('opens a menu while a clipping is held that copies only its text, shares it or asks to delete it', async () => {
  const writeText = vi.fn().mockResolvedValue()
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  api.allClippings.mockResolvedValue([{ id: 'one', document: 'book', text: 'A passage', chapter: 'One', note: 'My note', revision: 1, created_at: 1 }])
  render(<Clippings session={session} books={books} />)
  const text = (await screen.findAllByText('A passage')).at(-1)
  const hold = async (ms, pointerType = 'touch') => {
    vi.useFakeTimers()
    fireEvent.pointerDown(text, { pointerType, clientX: 100, clientY: 100 })
    await act(async () => vi.advanceTimersByTime(ms))
    fireEvent.pointerUp(text, { pointerType })
    await act(async () => vi.advanceTimersByTime(600))
    vi.useRealTimers()
  }
  const choose = name => fireEvent.click(screen.getByRole('menuitem', { name }))
  try {
    await hold(300)
    await hold(600, 'mouse')
    expect(screen.queryByRole('menu')).toBeNull()
    await hold(600)
    expect(screen.getAllByRole('menuitem').map(item => item.textContent.trim())).toEqual(['Copy', 'Share', 'Delete'])
    choose('Copy')
    expect(writeText.mock.calls).toEqual([['A passage']])
    expect(screen.queryByRole('menu')).toBeNull()
    await hold(600)
    choose('Delete')
    expect(screen.getByRole('dialog', { name: 'Delete this clip?' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    // The ⋯ button on a computer.
    fireEvent.click(screen.getAllByRole('button', { name: 'Clip actions' })[0])
    expect(screen.getAllByRole('menuitem').map(item => item.textContent.trim())).toEqual(['Copy', 'Delete clip'])
    choose('Copy')
    expect(writeText.mock.calls).toEqual([['A passage'], ['A passage']])
    await hold(600)
    choose('Share')
    expect(await screen.findByText('Share clipping')).toBeTruthy()
  } finally { vi.useRealTimers(); delete navigator.clipboard }
})

it('edits and clears an existing note without losing text after a failed save', async () => {
  api.allClippings.mockResolvedValue([{ id: 'one', document: 'book', text: 'A passage', note: 'Old note', revision: 1, created_at: 1 }])
  api.saveClippingNote.mockRejectedValueOnce(new Error('Connection lost')).mockResolvedValue({ note: null, revision: 2 })
  render(<Clippings session={session} books={books} />)
  const pencil = (await screen.findAllByRole('button', { name: 'Edit note' }))[0]
  expect(pencil.closest('div').textContent).toContain('Old note')
  fireEvent.click(pencil)
  const input = screen.getByRole('textbox', { name: 'Your note' })
  expect(input.value).toBe('Old note')
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.change(input, { target: { value: '' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Connection lost')
  expect(input.value).toBe('')
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  await waitFor(() => expect(api.saveClippingNote).toHaveBeenLastCalledWith(session, 'book', 'one', null, 1))
})

it('shows the saved note even if the refresh fails', async () => {
  api.allClippings.mockResolvedValueOnce([{ id: 'one', document: 'book', text: 'A passage', note: null, revision: 1, created_at: 1 }])
    .mockRejectedValue(new Error('offline'))
  render(<Clippings session={session} books={books} />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Add note' }))[0])
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'My thought' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  await waitFor(() => expect(screen.getAllByText('My thought')).toHaveLength(2))
})

it('keeps a newer visible clipping when an older save response arrives late', async () => {
  api.allClippings.mockResolvedValueOnce([{ id: 'one', document: 'book', text: 'A passage', note: 'Original', revision: 1, created_at: 1 }])
    .mockResolvedValue([{ id: 'one', document: 'book', text: 'A passage', note: 'Newer', revision: 3, created_at: 1 }])
  let finishSave
  api.saveClippingNote.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve }))
  const view = render(<Clippings session={session} books={books} />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Edit note' }))[0])
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'Delayed' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  view.rerender(<Clippings session={session} books={[...books]} />)
  await screen.findAllByText('Newer')
  await act(async () => finishSave({ note: 'Delayed', revision: 2 }))
  expect(screen.getAllByText('Newer')).toHaveLength(2)
  expect(screen.queryByText('Delayed')).toBeNull()
})

it('reviews the latest saved note after a conflict while keeping the draft', async () => {
  api.allClippings.mockResolvedValue([{ id: 'one', document: 'book', text: 'A passage', note: 'Original', revision: 1, created_at: 1 }])
  api.saveClippingNote.mockRejectedValueOnce(Object.assign(new Error('Clipping changed'), { status: 409 }))
    .mockResolvedValueOnce({ note: 'My draft', revision: 4 })
  api.clippings.mockResolvedValue([{ id: 'one', note: 'Someone else wrote this', revision: 3 }])
  render(<Clippings session={session} books={books} />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Edit note' }))[0])
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'My draft' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: 'Review latest note' }))
  await screen.findByText(/Latest saved note: Someone else wrote this/)
  expect(api.clippings).toHaveBeenCalledWith(session, 'book', { requireOnline: true })
  expect(screen.getByRole('textbox', { name: 'Your note' }).value).toBe('My draft')
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  await waitFor(() => expect(api.saveClippingNote).toHaveBeenLastCalledWith(session, 'book', 'one', 'My draft', 3))
})

it('can review the current note after a save response is lost', async () => {
  api.allClippings.mockResolvedValue([{ id: 'one', document: 'book', text: 'A passage', note: 'Original', revision: 1, created_at: 1 }])
  api.saveClippingNote.mockRejectedValueOnce(new Error('Connection lost'))
  api.clippings.mockResolvedValue([{ id: 'one', note: 'My draft', revision: 2 }])
  render(<Clippings session={session} books={books} />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Edit note' }))[0])
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'My draft' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: 'Review latest note' }))
  await screen.findByText(/Latest saved note: My draft/)
  expect(screen.getByRole('textbox', { name: 'Your note' }).value).toBe('My draft')
})

it('deletes a note confirmed by review after its save response was lost', async () => {
  api.allClippings.mockResolvedValue([{ id: 'one', document: 'book', text: 'A passage', note: null, revision: 1, created_at: 1 }])
  api.saveClippingNote.mockRejectedValueOnce(new Error('Connection lost'))
    .mockResolvedValueOnce({ note: null, revision: 3 })
  api.clippings.mockResolvedValue([{ id: 'one', note: 'Saved despite disconnect', revision: 2 }])
  render(<Clippings session={session} books={books} />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Add note' }))[0])
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'Saved despite disconnect' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: 'Review latest note' }))
  await screen.findByText(/Latest saved note: Saved despite disconnect/)
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(api.saveClippingNote).toHaveBeenLastCalledWith(session, 'book', 'one', null, 2))
})

it('requires a fresh review before deleting after another uncertain save', async () => {
  api.allClippings.mockResolvedValue([{ id: 'one', document: 'book', text: 'A passage', note: null, revision: 1, created_at: 1 }])
  api.saveClippingNote.mockRejectedValue(new Error('Connection lost'))
  api.clippings.mockResolvedValueOnce([{ id: 'one', note: null, revision: 1 }])
    .mockResolvedValueOnce([{ id: 'one', note: 'Saved on retry', revision: 2 }])
  render(<Clippings session={session} books={books} />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Add note' }))[0])
  fireEvent.change(screen.getByRole('textbox', { name: 'Your note' }), { target: { value: 'Saved on retry' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: 'Review latest note' }))
  await screen.findByText(/Latest saved note: \(empty\)/)
  fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
  await screen.findByRole('alert')
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Review latest note' }))
  await screen.findByText(/Latest saved note: Saved on retry/)
  expect(screen.getByRole('button', { name: 'Delete' }).disabled).toBe(false)
})

it('credits CrossPaper in Markdown while leaving book clipping export unchanged', async () => {
  const copy = vi.fn().mockResolvedValue()
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
  const clipping = { id: 'one', document: 'book', text: 'A passage', created_at: 1 }
  api.allClippings.mockResolvedValue([clipping])
  const view = render(<Clippings session={session} books={books} />)
  await copyMarkdown()
  await waitFor(() => expect(copy).toHaveBeenCalledOnce())
  const ordinary = copy.mock.calls[0][0]
  expect(ordinary).not.toContain('via CrossPaper')
  view.unmount()
  copy.mockClear()
  api.allClippings.mockResolvedValue([{ ...clipping, note: 'My note', source: { kind: 'article', title: 'Harbour watch', feed: 'Harbour Journal' } }])
  render(<Clippings session={session} books={books} />)
  const credit = await screen.findAllByText(/Harbour watch — Harbour Journal · via CrossPaper/)
  const note = screen.getAllByText('My note')[0]
  expect(credit[0].compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(credit[0].closest('article').textContent.match(/via CrossPaper/g)).toHaveLength(1)
  await copyMarkdown()
  await waitFor(() => expect(copy).toHaveBeenCalledOnce())
  expect(copy.mock.calls[0][0]).toContain('Harbour watch — Harbour Journal · via CrossPaper\nMy note')
})

it('shows the action on both daily and book clippings with configured Micro.blog', async () => {
  render(<Clippings session={session} books={books} />)
  expect(await screen.findAllByRole('button', { name: 'Add clipping to Micro.blog' })).toHaveLength(2)
})
it('hides the action when Micro.blog is unlinked', async () => {
  api.connectors.mockResolvedValue({ connectors: [{ id: 'microblog', linked: false }] })
  render(<Clippings session={session} books={books} />)
  await screen.findAllByText('A passage')
  expect(screen.queryByRole('button', { name: 'Add clipping to Micro.blog' })).toBeNull()
})
it('selects a clipping, prevents repeat requests, and explains waiting for a match', async () => {
  let finish
  api.addMicroblogClipping.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
  render(<Clippings session={session} books={books} />)
  const buttons = await screen.findAllByRole('button', { name: 'Add clipping to Micro.blog' })
  fireEvent.click(buttons[0])
  expect(buttons[1].disabled).toBe(true)
  fireEvent.click(buttons[1])
  expect(api.addMicroblogClipping).toHaveBeenCalledTimes(1)
  expect(api.addMicroblogClipping).toHaveBeenCalledWith(session, 'book', 'one')
  finish({ queued: false, waiting_for_match: true })
  await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/match.*next sync/i))
})
it('shows failures and allows another attempt without claiming publication succeeded', async () => {
  api.addMicroblogClipping.mockRejectedValue(new Error('Micro.blog is unavailable'))
  render(<Clippings session={session} books={books} />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Add clipping to Micro.blog' }))[0])
  expect((await screen.findByRole('alert')).textContent).toContain('Micro.blog is unavailable')
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.getAllByRole('button', { name: 'Add clipping to Micro.blog' })[0].disabled).toBe(false)
})

const deletedPost = { document: 'book', missing: true, destination: 'https://first.micro.blog/', url: 'https://first.micro.blog/deleted.html' }
it('recreates a missing post after its last live local clipping has been deleted', async () => {
  api.allClippings.mockResolvedValue([])
  api.microblogClippingPosts.mockResolvedValueOnce({ items: [deletedPost] }).mockResolvedValue({ items: [] })
  render(<Clippings session={session} books={books} />)
  await screen.findByText('No clippings yet')
  fireEvent.click(await screen.findByRole('button', { name: 'Recreate clippings post' }))
  expect(screen.getByRole('dialog').textContent).toContain('https://first.micro.blog/')
  fireEvent.click(screen.getByRole('button', { name: 'Recreate post' }))
  await waitFor(() => expect(api.recreateMicroblogPost).toHaveBeenCalledWith(session, 'book', 'original'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByRole('status').textContent).toContain('queued')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Recreate clippings post' })).toBeNull())
})
it('keeps missing-post recovery available when search hides every live clipping group', async () => {
  api.microblogClippingPosts.mockResolvedValue({ items: [deletedPost] })
  render(<Clippings session={session} books={books} />)
  await screen.findByRole('button', { name: 'Recreate clippings post' })
  fireEvent.click(await screen.findByRole('button', { name: 'Search' }))
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search clippings' }), { target: { value: 'unmatched search' } })
  await screen.findByText('No clippings match')
  expect(screen.getAllByRole('button', { name: 'Recreate clippings post' })).toHaveLength(1)
})
it('offers recreation once per missing book and cancels without sending a request', async () => {
  api.microblogClippingPosts.mockResolvedValue({ items: [deletedPost] })
  render(<Clippings session={session} books={books} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Recreate clippings post' }))
  expect(screen.getByRole('dialog').textContent).toContain('https://first.micro.blog/')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(api.recreateMicroblogPost).not.toHaveBeenCalled()
})
it('queues explicit recreation and refreshes the book status', async () => {
  api.microblogClippingPosts.mockResolvedValueOnce({ items: [deletedPost] }).mockResolvedValue({ items: [] })
  render(<Clippings session={session} books={books} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Recreate clippings post' }))
  fireEvent.click(screen.getByRole('button', { name: 'Recreate post' }))
  await waitFor(() => expect(api.recreateMicroblogPost).toHaveBeenCalledWith(session, 'book', 'original'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByRole('status').textContent).toContain('queued')
})
it('shows recreation errors and allows retry', async () => {
  api.microblogClippingPosts.mockResolvedValue({ items: [deletedPost] })
  api.recreateMicroblogPost.mockRejectedValue(new Error('Original blog is unavailable'))
  render(<Clippings session={session} books={books} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Recreate clippings post' }))
  fireEvent.click(screen.getByRole('button', { name: 'Recreate post' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Original blog is unavailable')
  expect(screen.getByRole('button', { name: 'Recreate post' }).disabled).toBe(false)
})
it('lets the reader choose the current clippings blog when recreating a post', async () => {
  api.microblogClippingPosts.mockResolvedValue({ items: [deletedPost] })
  render(<Clippings session={session} books={books} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Recreate clippings post' }))
  const choice = await screen.findByLabelText(/Current clippings blog/)
  await waitFor(() => expect(choice.disabled).toBe(false))
  expect(screen.getByLabelText(/Previous blog/).checked).toBe(true)
  fireEvent.click(choice)
  fireEvent.click(screen.getByRole('button', { name: 'Recreate post' }))
  await waitFor(() => expect(api.recreateMicroblogPost).toHaveBeenCalledWith(session, 'book', 'current'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})
it('chooses the blog for a recreated post in the native sheet', async () => {
  setNative(true)
  invoke.mockResolvedValue()
  try {
    api.microblogClippingPosts.mockResolvedValue({ items: [deletedPost] })
    render(<Clippings session={session} books={books} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Recreate clippings post' }))
    await waitFor(() => expect(row('current')).toMatchObject({ detail: 'New (https://new.micro.blog/)', on: false, disabled: false }))
    expect(row('original').on).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    fire('onRow', 'current')
    await waitFor(() => expect(row('current').on).toBe(true))
    fire('onSubmit', 'submit')
    await waitFor(() => expect(api.recreateMicroblogPost).toHaveBeenCalledWith(session, 'book', 'current'))
  } finally { setNative(false) }
})
it('marks a blog that could not load as an error in the native sheet', async () => {
  setNative(true)
  invoke.mockResolvedValue()
  try {
    api.microblogClippingPosts.mockResolvedValue({ items: [deletedPost] })
    api.microblogDestinations.mockRejectedValue(new Error('Offline'))
    render(<Clippings session={session} books={books} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Recreate clippings post' }))
    await waitFor(() => expect(row('failed')).toMatchObject({ destructive: true }))
    expect(row('retry')).toBeTruthy()
  } finally { setNative(false) }
})
it('keeps the previous blog usable when the current clippings blog is unavailable', async () => {
  api.microblogClippingPosts.mockResolvedValue({ items: [deletedPost] })
  api.microblogDestinations.mockResolvedValue({ items: [], selected: 'https://unavailable.micro.blog/' })
  render(<Clippings session={session} books={books} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Recreate clippings post' }))
  await screen.findByText(/Choose an available blog in Settings/)
  expect(screen.getByLabelText(/Current clippings blog/).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Recreate post' }))
  await waitFor(() => expect(api.recreateMicroblogPost).toHaveBeenCalledWith(session, 'book', 'original'))
})

const first = { document: 'one', title: 'First' }
const discovered = { document: 'two', title: 'Newly discovered' }
const clip = { document: 'two', id: 'new', text: 'New book passage', created_at: 100 }

it('reloads all-book clippings when the refreshed library discovers another book', async () => {
  api.connectors.mockResolvedValue({ connectors: [] })
  api.allClippings.mockResolvedValueOnce([]).mockResolvedValueOnce([clip])
  const view = render(<Clippings session={session} books={[first]} />)
  await screen.findByText('No clippings yet')
  view.rerender(<Clippings session={session} books={[first, discovered]} />)
  await screen.findAllByText('New book passage')
  expect(api.allClippings).toHaveBeenCalledTimes(2)
  expect(api.allClippings).toHaveBeenLastCalledWith(session, [first, discovered])
})

it('keeps the refreshed book-list results if the earlier clipping request finishes last', async () => {
  let finish
  api.connectors.mockResolvedValue({ connectors: [] })
  api.allClippings.mockReturnValueOnce(new Promise((r) => { finish = r })).mockResolvedValueOnce([clip])
  const view = render(<Clippings session={session} books={[first]} />)
  await waitFor(() => expect(api.allClippings).toHaveBeenCalledOnce())
  view.rerender(<Clippings session={session} books={[first, discovered]} />)
  await screen.findAllByText('New book passage')
  await act(async () => { finish([{ document: 'one', id: 'old', text: 'Old snapshot', created_at: 50 }]) })
  expect(screen.queryByText('Old snapshot')).toBeNull()
  expect(screen.getAllByText('New book passage').length).toBeGreaterThan(0)
})

it('filters clippings by book and restores all books', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'one', document: 'book', text: 'A passage', created_at: 1 },
    { id: 'two', document: 'other', text: 'Another passage', created_at: 2 },
  ])
  render(<Clippings session={session} books={[...books, { document: 'other', filename: 'Other.epub' }]} />)
  await openFilter()
  expect([...screen.getByLabelText('Book').options].map((option) => option.textContent)).toEqual(['All books', 'Test book (1)', 'Other.epub (1)'])
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  await pick('Book', 'other')
  expect(screen.queryByText('A passage')).toBeNull()
  expect(screen.getByText('Another passage')).toBeTruthy()
  fireEvent.click(await screen.findByRole('button', { name: 'Search' }))
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search clippings' }), { target: { value: 'A passage' } })
  expect(screen.getByText('No clippings match')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Remove Other.epub' }))
  expect(screen.getByText('A passage')).toBeTruthy()
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search clippings' }), { target: { value: '' } })
  expect(screen.getAllByText('A passage').length).toBeGreaterThan(0)
  expect(screen.getAllByText('Another passage').length).toBeGreaterThan(0)
})

it('shows a book’s clippings in reading order after they were created out of order', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'three', document: 'book', text: 'Chapter 3', spine: 3, para: 1, created_at: 30 },
    { id: 'one', document: 'book', text: 'Chapter 1', spine: 1, para: 1, created_at: 20 },
    { id: 'four', document: 'book', text: 'Chapter 4', spine: 4, para: 1, created_at: 10 },
  ])
  render(<Clippings session={session} books={books} />)
  const section = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Chapter 1', 'Chapter 3', 'Chapter 4'])
})

it('shows KOReader clippings in saved reading order when they share placeholder coordinates', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'three', document: 'book', text: 'Chapter 3', spine: 0, start_page: 0, start_word: 0, source_order: 3, created_at: 30 },
    { id: 'one', document: 'book', text: 'Chapter 1', spine: 0, start_page: 0, start_word: 0, source_order: 1, created_at: 20 },
    { id: 'four', document: 'book', text: 'Chapter 4', spine: 0, start_page: 0, start_word: 0, source_order: 4, created_at: 10 },
  ])
  render(<Clippings session={session} books={books} />)
  const section = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Chapter 1', 'Chapter 3', 'Chapter 4'])
})

it('keeps reading order in search results and filtered Markdown', async () => {
  const copy = vi.fn().mockResolvedValue()
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
  api.allClippings.mockResolvedValue([
    { id: 'imported', document: 'book', text: 'Found imported', spine: 1, para: null, start_offset: 150, start_page: 0, created_at: 10 },
    { id: 'legacy', document: 'book', text: 'Found legacy', spine: 1, para: 1, start_offset: null, start_page: 1, created_at: 20 },
    { id: 'device', document: 'book', text: 'Device clip', spine: 1, para: 2, start_offset: 100, start_page: 2, created_at: 30 },
  ])
  render(<Clippings session={session} books={books} />)
  const initialSection = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...initialSection.querySelectorAll('blockquote')].map(quote => quote.textContent)).toContain('Device clip')
  fireEvent.click(await screen.findByRole('button', { name: 'Search' }))
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search clippings' }), { target: { value: 'Found' } })
  const section = screen.getByRole('heading', { name: 'Test book' }).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Found legacy', 'Found imported'])
  await copyMarkdown()
  await waitFor(() => expect(copy).toHaveBeenCalled())
  const markdown = copy.mock.calls[0][0]
  expect(markdown.indexOf('Found legacy')).toBeLessThan(markdown.indexOf('Found imported'))
  expect(markdown).not.toContain('Device clip')
})

it('uses a shared paragraph position when only one clipping has an offset', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'later', document: 'book', text: 'Later paragraph', spine: 1, para: 5, start_offset: null, created_at: 20 },
    { id: 'earlier', document: 'book', text: 'Earlier paragraph', spine: 1, para: 2, start_offset: 1000, created_at: 10 },
  ])
  render(<Clippings session={session} books={books} />)
  const section = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Earlier paragraph', 'Later paragraph'])
})

it('keeps offset order within clips tied at a shared paragraph', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'later', document: 'book', text: 'Later offset', spine: 1, para: 1, start_offset: 20, start_page: 0, created_at: 10 },
    { id: 'earlier', document: 'book', text: 'Earlier offset', spine: 1, para: 1, start_offset: 10, start_page: 0, created_at: 20 },
    { id: 'next', document: 'book', text: 'Next paragraph', spine: 1, para: 2, start_offset: null, start_page: 0, created_at: 30 },
  ])
  render(<Clippings session={session} books={books} />)
  const section = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Earlier offset', 'Later offset', 'Next paragraph'])
})

it('keeps known offsets in order when an imported clip has a placeholder page', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'imported', document: 'book', text: 'Imported offset 1000', spine: 1, para: null, start_offset: 1000, start_page: 0, created_at: 10 },
    { id: 'device', document: 'book', text: 'Device offset 100', spine: 1, para: null, start_offset: 100, start_page: 1, created_at: 20 },
    { id: 'legacy', document: 'book', text: 'Legacy clip', spine: 1, para: null, start_offset: null, start_page: 2, created_at: 30 },
  ])
  render(<Clippings session={session} books={books} />)
  const section = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Device offset 100', 'Imported offset 1000', 'Legacy clip'])
})

it('keeps known paragraphs in order alongside imported offset clips', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'imported', document: 'book', text: 'Imported clip', spine: 1, para: null, start_offset: 1000, start_page: 0, start_word: 0, created_at: 10 },
    { id: 'legacy', document: 'book', text: 'Paragraph 1', spine: 1, para: 1, start_offset: null, start_page: 0, start_word: 5, created_at: 20 },
    { id: 'device', document: 'book', text: 'Paragraph 2', spine: 1, para: 2, start_offset: 100, start_page: 1, start_word: 0, created_at: 30 },
  ])
  render(<Clippings session={session} books={books} />)
  const section = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Paragraph 1', 'Paragraph 2', 'Imported clip'])
})

it('places equal-offset imports after an earlier known paragraph', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'imported', document: 'book', text: 'Imported clip', spine: 1, para: null, start_offset: 100, start_page: 0, created_at: 10 },
    { id: 'legacy', document: 'book', text: 'Paragraph 1', spine: 1, para: 1, start_offset: null, start_page: 1, created_at: 20 },
    { id: 'device', document: 'book', text: 'Paragraph 2', spine: 1, para: 2, start_offset: 100, start_page: 2, created_at: 30 },
  ])
  render(<Clippings session={session} books={books} />)
  const section = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Paragraph 1', 'Imported clip', 'Paragraph 2'])
})

it('keeps word order when legacy clips share a paragraph', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'later', document: 'book', text: 'Word 22', spine: 1, para: 1, start_offset: null, start_page: 2, start_word: 22, created_at: 10 },
    { id: 'earlier', document: 'book', text: 'Word 5', spine: 1, para: 1, start_offset: null, start_page: 2, start_word: 5, created_at: 20 },
  ])
  render(<Clippings session={session} books={books} />)
  const section = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Word 5', 'Word 22'])
})

it('keeps offset and paragraph constraints when imports span device clips', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'import150', document: 'book', text: 'Imported 150', spine: 1, para: null, start_offset: 150, start_page: 0, start_word: 0, created_at: 10 },
    { id: 'import250', document: 'book', text: 'Imported 250', spine: 1, para: null, start_offset: 250, start_page: 0, start_word: 0, created_at: 20 },
    { id: 'legacy', document: 'book', text: 'Paragraph 1', spine: 1, para: 1, start_offset: null, start_page: 1, start_word: 0, created_at: 30 },
    { id: 'device100', document: 'book', text: 'Device 100', spine: 1, para: 2, start_offset: 100, start_page: 2, start_word: 0, created_at: 40 },
    { id: 'device200', document: 'book', text: 'Device 200', spine: 1, para: 3, start_offset: 200, start_page: 3, start_word: 0, created_at: 50 },
  ])
  render(<Clippings session={session} books={books} />)
  const section = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Paragraph 1', 'Device 100', 'Imported 150', 'Device 200', 'Imported 250'])
})

it('keeps known offsets in order in an old offline snapshot without pages', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'later', document: 'book', text: 'Later offset', spine: 1, para: null, start_offset: 20, created_at: 10 },
    { id: 'earlier', document: 'book', text: 'Earlier offset', spine: 1, para: null, start_offset: 10, created_at: 20 },
    { id: 'unplaced', document: 'book', text: 'Unplaced clip', spine: 1, para: null, start_offset: null, created_at: 30 },
  ])
  render(<Clippings session={session} books={books} />)
  const section = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Earlier offset', 'Later offset', 'Unplaced clip'])
})

it('uses word positions for clips on the same page', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'later', document: 'book', text: 'Word 22', spine: 1, para: null, start_offset: null, start_page: 2, start_word: 22, created_at: 10 },
    { id: 'earlier', document: 'book', text: 'Word 5', spine: 1, para: null, start_offset: null, start_page: 2, start_word: 5, created_at: 20 },
  ])
  render(<Clippings session={session} books={books} />)
  const section = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Word 5', 'Word 22'])
})

it('breaks identical-position ties by creation time', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'newer', document: 'book', text: 'Newer clip', spine: 1, para: 1, start_offset: 10, start_page: 2, created_at: 20 },
    { id: 'older', document: 'book', text: 'Older clip', spine: 1, para: 1, start_offset: 10, start_page: 2, created_at: 10 },
  ])
  render(<Clippings session={session} books={books} />)
  const section = (await screen.findByRole('heading', { name: 'Test book' })).closest('section')
  expect([...section.querySelectorAll('blockquote')].map((quote) => quote.textContent)).toEqual(['Older clip', 'Newer clip'])
})

it('shows clippings of a book without a title or file name', async () => {
  render(<Clippings session={session} books={[{ document: 'book' }]} />)
  expect(await screen.findByRole('heading', { name: 'Untitled book' })).toBeTruthy()
})

it('drops the book filter when that book has no clippings left', async () => {
  api.allClippings.mockResolvedValue([
    { id: 'one', document: 'book', text: 'A passage', created_at: 1 },
    { id: 'two', document: 'other', text: 'Another passage', created_at: 2 },
  ])
  const other = { document: 'other', title: 'Other' }
  const view = render(<Clippings session={session} books={[...books, other]} />)
  await pick('Book', 'other')
  expect(screen.queryByRole('heading', { name: 'Test book' })).toBeNull()
  view.rerender(<Clippings session={session} books={books} />)
  expect(await screen.findByRole('heading', { name: 'Test book' })).toBeTruthy()
  expect(screen.queryByText('No clippings match')).toBeNull()
})

it('searches clipping text, not book title or author', async () => {
  api.allClippings.mockResolvedValue([{ id: 'one', document: 'book', text: 'A passage', note: 'my note', created_at: 1 }])
  render(<Clippings session={session} books={books} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Search' }))
  const search = await screen.findByRole('searchbox', { name: 'Search clippings' })
  fireEvent.change(search, { target: { value: 'Test book' } })
  expect(screen.getByText('No clippings match')).toBeTruthy()
  fireEvent.change(search, { target: { value: 'my note' } })
  expect(screen.queryByText('No clippings match')).toBeNull()
})

it('deletes a saved note from the editor', async () => {
  api.allClippings.mockResolvedValue([{ id: 'one', document: 'book', text: 'A passage', note: 'Old note', revision: 1, created_at: 1 }])
  api.saveClippingNote.mockResolvedValue({ note: null, revision: 2 })
  render(<Clippings session={session} books={books} />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Edit note' }))[0])
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(api.saveClippingNote).toHaveBeenCalledWith(session, 'book', 'one', null, 1))
})

const shown = () => [...document.querySelectorAll('blockquote')].map((quote) => quote.textContent)
const at = (...local) => new Date(...local).getTime() / 1000

it('filters clippings by local day and leaves out ones without a correct date', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 2, 10, 12) })
  try {
    api.allClippings.mockResolvedValue([
      ['today', at(2026, 2, 10)], ['yesterday', at(2026, 2, 9, 23, 59)], ['six days ago', at(2026, 2, 4)],
      ['seven days ago', at(2026, 2, 3, 23, 59)], ['last month', at(2026, 1, 28, 23, 59)], ['next year', at(2027, 0, 1)], ['no clock', 60], ['no date', null],
    ].map(([text, created_at], i) => ({ id: text, document: 'book', text, created_at, spine: i })))
    render(<Clippings session={session} books={books} />)
    await screen.findByText('no clock')
    await pick('Date', 'today')
    expect(shown()).toEqual(['today'])
    await pick('Date', 'week')
    expect(shown()).toEqual(['today', 'yesterday', 'six days ago'])
    await pick('Date', 'month')
    expect(shown()).toEqual(['today', 'yesterday', 'six days ago', 'seven days ago'])
    await pick('Date', 'range')
    expect(shown()).toEqual(['today', 'yesterday', 'six days ago', 'seven days ago'])
    await pick('From', '')
    await pick('To', '2026-03-03')
    expect(shown()).toEqual(['seven days ago', 'last month'])
    await pick('From', '2026-03-03')
    expect(shown()).toEqual(['seven days ago'])
    await pick('From', '')
    await pick('To', '')
    expect(shown()).toContain('no clock')
    expect(screen.queryByRole('button', { name: 'Filter, on' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull()
    await pick('To', '2026-03-03')
    await pick('From', '1960-01-01')
    expect(shown()).toEqual(['seven days ago', 'last month'])
    await pick('From', '2026-03-03')
    expect(screen.getByRole('status').textContent).toBe('1 of 8 clippings')
    fireEvent.click(screen.getByRole('button', { name: /^Remove .*2026/ }))
    expect(screen.getByText('no date')).toBeTruthy()
    await pick('Date', 'range')
    await openFilter()
    expect(screen.getByLabelText('From').value).toBe('2026-03-01')
  } finally {
    vi.useRealTimers()
  }
})

it('keeps the page when a date has a year with five digits', async () => {
  api.allClippings.mockResolvedValue([{ id: 'a', document: 'book', text: 'a', created_at: 1 }])
  render(<Clippings session={session} books={books} />)
  await pick('Date', 'range')
  await openFilter()
  // jsdom's date field refuses this year, a browser's does not.
  const from = screen.getByLabelText('From')
  from.type = 'text'
  fireEvent.change(from, { target: { value: '10000-03-10' } })
  expect(screen.getByRole('button', { name: 'Remove Custom range' })).toBeTruthy()
})

it('filters one book by chapter and keeps chapters with the same name apart', async () => {
  api.allClippings.mockResolvedValue([
    ...[['a', 'Notes'], ['b', 'Notes'], ['c', null], ['d', 'Notes'], ['e', 'The End'], ['f', 'Notes']]
      .map(([text, chapter], i) => ({ id: text, document: 'book', text, chapter, created_at: 1, spine: i })),
    { id: 'g', document: 'other', text: 'g', chapter: 'Notes', created_at: 1, spine: 0 },
  ])
  render(<Clippings session={session} books={[...books, { document: 'other', title: 'Other' }]} />)
  await openFilter()
  expect(screen.queryByLabelText('Chapter')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  await pick('Book', 'book')
  await openFilter()
  const chapters = [...screen.getByLabelText('Chapter').options]
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(chapters.map((option) => option.textContent)).toEqual(['All chapters', 'Notes, 1 of 2 (3)', 'The End (1)', 'Notes, 2 of 2 (1)'])
  await pick('Chapter', chapters[1].value)
  expect(shown()).toEqual(['a', 'b', 'd'])
  await pick('Chapter', chapters[3].value)
  expect(shown()).toEqual(['f'])
  expect(screen.getByRole('button', { name: 'Remove Notes, 2 of 2' })).toBeTruthy()
  await pick('Book', '')
  expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull()
  expect(screen.getAllByText('g').length).toBeGreaterThan(0)
})

it('combines the filters with the search and exports what is left', async () => {
  const writeText = vi.fn()
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  try {
    api.allClippings.mockResolvedValue([
      ['red now', 'One', at(2026, 2, 10)], ['blue now', 'One', at(2026, 2, 10)], ['red then', 'One', at(2025, 2, 10)], ['red elsewhere', 'Two', at(2026, 2, 10)],
    ].map(([text, chapter, created_at], i) => ({ id: text, document: 'book', text, chapter, created_at, spine: i })))
    render(<Clippings session={session} books={books} />)
    await screen.findAllByText('blue now')
    await pick('Chapter', 'book 1 One')
    await pick('Date', 'range')
    await pick('From', '2026-01-01')
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search clippings' }), { target: { value: 'red' } })
    expect(shown()).toEqual(['red now'])
    await copyMarkdown()
    expect(writeText).toHaveBeenCalledWith('# Clippings\n\n## Test book by An author\n\n> red now\n*One*\n')
  } finally {
    vi.unstubAllGlobals()
  }
})

it('filters from the native sheet', async () => {
  setNative(true)
  try {
    api.allClippings.mockResolvedValue([
      { id: 'a', document: 'book', text: 'a', chapter: 'One', created_at: 1, spine: 0 },
      { id: 'b', document: 'book', text: 'b', chapter: 'Two', created_at: 1, spine: 1 },
    ])
    render(<Clippings session={session} books={books} />)
    await openFilter()
    await waitFor(() => expect(row('chapter').kind).toBe('select'))
    expect(row('clear')).toBeUndefined()
    fire('onField', 'chapter', row('chapter').options[2].value)
    expect(shown()).toEqual(['b'])
    await waitFor(() => expect(row('show').label).toBe('Show 1 clipping'))
    expect(row('show').check).toBe(true)
    fire('onField', 'date', 'range')
    await waitFor(() => expect(row('from').kind).toBe('datetime'))
    fire('onRow', 'clear')
    expect(shown()).toContain('a')
    fire('onField', 'chapter', row('chapter').options[2].value)
    fire('onSubmit', 'show')
    expect(shown()).toEqual(['b'])
    await openFilter()
    await waitFor(() => expect(row('clear')).toBeTruthy())
    fire('onField', 'date', 'today')
    expect(shown()).toEqual([])
    fire('onDismiss')
    expect(shown()).toEqual(['b'])
  } finally {
    setNative(false)
  }
})
