// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { JSDOM } from 'jsdom'
vi.hoisted(() => {
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
vi.mock('./api.js', () => ({ isApp: true, api: { opdsSources: vi.fn(), setOpds: vi.fn() } }))
vi.mock('./tabbar.js', () => ({ useNativeBack() {}, useNativeButton() {}, useNativeSearch() {}, useSheet() {} }))
vi.mock('./catalogs.js', async (orig) => ({ ...await orig(), loadCatalogs: vi.fn(), feed: vi.fn(), search: vi.fn(), checkCatalog: vi.fn(), pullCatalogs: vi.fn(async () => null), download: vi.fn(), downloads: vi.fn(), sendBook: vi.fn() }))
vi.mock('./ReadBook.jsx', () => ({ preloadReader() {}, localEpubs: vi.fn(), ReaderSheet: ({ file }) => <p>Reading {file.name}</p> }))
import { localEpubs } from './ReadBook.jsx'
import Browse from './Browse.jsx'
import { api } from './api.js'
import { checkCatalog, download, downloads, feed as fetchFeed, loadCatalogs, pullCatalogs, search, sendBook } from './catalogs.js'
// Node's experimental storage can shadow jsdom's localStorage.
vi.stubGlobal('localStorage', new JSDOM('', { url: 'https://app.test' }).window.localStorage)
const catalogs = [{ id: 'a', name: 'First catalog', url: 'https://first.example/opds' }, { id: 'b', name: 'Second catalog', url: 'https://second.example/opds' }]
const entry = (title) => ({ id: 'shared-id', title, authors: ['Author'], thumbnail: '/cover.jpg', navigation: [], acquisitions: [] })
const feed = (entries = [], extra = {}) => ({ entries, groups: [], navigation: [], facets: [], ...extra })
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); localStorage.clear(); location.hash = '' })

it('shows By series on the storefront instead of By publisher while keeping publisher on the server page', async () => {
  loadCatalogs.mockReturnValue([catalogs[0]])
  const titles = ['By title', 'By author', 'By newest', 'By publisher', 'By tag', 'By rating', 'By series']
  const navigation = titles.map((title, i) => ({ title, href: `https://first.example/opds/${i}`, rel: 'subsection', mime: 'application/atom+xml' }))
  fetchFeed.mockImplementation((_, url) => Promise.resolve(url ? feed([entry(`Book from ${url}`)]) : feed([], { title: 'First catalog', navigation })))

  render(<Browse parts={['browse']} />)
  await waitFor(() => {
    const series = screen.getByRole('heading', { name: 'By series' })
    expect(within(series.closest('section')).getByRole('link', { name: 'See all' }).getAttribute('href'))
      .toBe('#/browse/a/f/https%3A%2F%2Ffirst.example%2Fopds%2F6')
  })
  expect(screen.queryByRole('heading', { name: 'By publisher' })).toBeNull()

  cleanup()
  render(<Browse parts={['browse', 'a']} />)
  expect(await screen.findByRole('link', { name: 'By publisher' })).toBeTruthy()
})

it('removes only the confirmed catalog without using the WebView confirm dialog, and keeps it removed after reopening', () => {
  localStorage.setItem('crosspoint-catalogs', JSON.stringify(catalogs))
  loadCatalogs.mockImplementation(() => JSON.parse(localStorage.getItem('crosspoint-catalogs')))
  const browserConfirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  const { unmount } = render(<Browse parts={['browse', 'manage']} />)

  fireEvent.click(screen.getByRole('button', { name: 'Remove First catalog' }))
  const dialog = screen.getByRole('dialog', { name: 'Remove First catalog?' })
  expect(screen.getByRole('link', { name: /First catalog/ })).toBeTruthy()
  expect(JSON.parse(localStorage.getItem('crosspoint-catalogs'))).toEqual(catalogs)
  fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('link', { name: /First catalog/ })).toBeNull()
  expect(screen.getByRole('link', { name: /Second catalog/ })).toBeTruthy()
  expect(JSON.parse(localStorage.getItem('crosspoint-catalogs'))).toEqual([catalogs[1]])
  expect(browserConfirm).not.toHaveBeenCalled()

  unmount()
  render(<Browse parts={['browse', 'manage']} />)
  expect(screen.queryByRole('button', { name: 'Remove First catalog' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Remove Second catalog' })).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: 'Remove Second catalog' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
  expect(JSON.parse(localStorage.getItem('crosspoint-catalogs'))).toEqual([])
  cleanup()
  render(<Browse parts={['browse', 'manage']} />)
  expect(screen.queryByRole('button', { name: /^Remove / })).toBeNull()
  expect(screen.getByText('No catalogs yet')).toBeTruthy()
  fireEvent.click(screen.getAllByRole('button', { name: 'Add a catalog' })[0])
  expect(screen.getByRole('heading', { name: 'Add a Catalog' })).toBeTruthy()
  expect(screen.queryByText('No catalogs yet')).toBeNull()
})

it('keeps catalogs when removal is cancelled or closed', () => {
  loadCatalogs.mockReturnValue(catalogs)
  localStorage.setItem('crosspoint-catalogs', JSON.stringify(catalogs))
  render(<Browse parts={['browse', 'manage']} />)
  for (const action of ['Cancel', 'Close']) {
    fireEvent.click(screen.getByRole('button', { name: 'Remove First catalog' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: action }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Remove First catalog' })).toBeTruthy()
    expect(JSON.parse(localStorage.getItem('crosspoint-catalogs'))).toEqual(catalogs)
  }
})

it('combines catalogs and grouped results in one grid with the correct book destinations', async () => {
  loadCatalogs.mockReturnValue(catalogs)
  search.mockImplementation((cat) => Promise.resolve(cat.id === 'a'
    ? feed([entry('First book')], { next: '/next' })
    : feed([], { groups: [{ title: 'A section', entries: [entry('Second book')] }] })))
  render(<Browse parts={['browse', 'search', 'books']} />)
  const results = await screen.findByRole('list', { name: 'Search results' })
  expect(within(results).getAllByRole('listitem')).toHaveLength(2)
  expect(screen.queryByRole('heading', { name: 'A section' })).toBeNull()
  fireEvent.click(within(results).getByRole('button', { name: /First book/ }))
  expect(location.hash).toBe('#/browse/a/b/shared-id')
  fireEvent.click(within(results).getByRole('button', { name: /Second book/ }))
  expect(location.hash).toBe('#/browse/b/b/shared-id')
  expect(screen.getByRole('link', { name: 'More results from First catalog' }).getAttribute('href')).toBe('#/browse/a/s/books')
})

it('keeps successful results while another catalog loads or fails', async () => {
  loadCatalogs.mockReturnValue(catalogs)
  let reject
  search.mockImplementation((cat) => cat.id === 'a' ? Promise.resolve(feed([entry('First book')])) : new Promise((_, fail) => { reject = fail }))
  render(<Browse parts={['browse', 'search', 'books']} />)
  expect(await screen.findByRole('button', { name: /First book/ })).toBeTruthy()
  expect(screen.getByText('Still searching Second catalog…')).toBeTruthy()
  await act(async () => reject(new Error('Connection failed')))
  expect(screen.getByRole('alert').textContent).toBe('Second catalog: Connection failed')
  expect(screen.getByRole('button', { name: /First book/ })).toBeTruthy()
  expect(screen.queryByText('Still searching Second catalog…')).toBeNull()
  expect(screen.queryByText('No matches')).toBeNull()
})

it('opens search from the icon, on every catalog screen', async () => {
  loadCatalogs.mockReturnValue(catalogs)
  fetchFeed.mockResolvedValue(feed())
  search.mockResolvedValue(feed([entry('First book')]))
  for (const [parts, label, to] of [
    [['browse'], 'Search all catalogs', '#/browse/search/new%20words'],
    [['browse', 'a'], 'Search First catalog', '#/browse/a/s/new%20words'],
    [['browse', 'search', 'books'], 'Search all catalogs', '#/browse/search/new%20words'],
  ]) {
    location.hash = ''
    const view = render(<Browse parts={parts} />)
    await act(async () => {})
    expect(screen.queryByRole('searchbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    const field = screen.getByRole('searchbox', { name: label })
    expect(field.value).toBe(parts[2] ?? '')
    fireEvent.change(field, { target: { value: 'new words' } })
    fireEvent.submit(field)
    expect(location.hash).toBe(to)
    view.unmount()
  }
})

it('keeps the opened catalog when the account list gives it another id', async () => {
  loadCatalogs.mockReturnValue(catalogs)
  fetchFeed.mockResolvedValue(feed())
  pullCatalogs.mockResolvedValueOnce(catalogs.map((c, i) => ({ ...c, id: String(42 + i) })))
  render(<Browse parts={['browse', 'a']} session={{ server: 's', username: 'u' }} />)
  await act(async () => {})
  expect(screen.queryByRole('heading', { name: 'Online Catalogs' })).toBeNull()
  expect(screen.getByRole('heading', { level: 1, name: 'First catalog' })).toBeTruthy()
})

it('shows one empty state after all catalogs return no matches', async () => {
  loadCatalogs.mockReturnValue(catalogs)
  search.mockResolvedValue(feed())
  render(<Browse parts={['browse', 'search', 'nothing']} />)
  expect(await screen.findByText('No matches')).toBeTruthy()
  expect(screen.queryByRole('list', { name: 'Search results' })).toBeNull()
})

it('holds back a failed catalog until all have answered, then says there are no matches', async () => {
  loadCatalogs.mockReturnValue(catalogs)
  let answer
  search.mockImplementation((cat) => cat.id === 'a'
    ? Promise.reject('HTTP status client error (404 Not Found) for url (https://first.example/osd.xml)')
    : new Promise((resolve) => { answer = resolve }))
  render(<Browse parts={['browse', 'search', 'nothing']} />)
  await act(async () => {})
  expect(screen.getByText('Still searching Second catalog…')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  await act(async () => answer(feed()))
  expect(screen.queryByText('Still searching Second catalog…')).toBeNull()
  expect(screen.getByText('No matches')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toBe('First catalog has a problem right now (error 404).')
})

it('adds late books at the end and searches a failed catalog again', async () => {
  loadCatalogs.mockReturnValue(catalogs)
  const answers = {}
  search.mockImplementation((cat) => new Promise((resolve, reject) => { answers[cat.id] = { resolve, reject } }))
  const titles = () => screen.getAllByRole('listitem').map((li) => within(li).getByRole('button').textContent)
  render(<Browse parts={['browse', 'search', 'books']} />)
  expect(screen.getByText('Searching 2 catalogs…')).toBeTruthy()
  await act(async () => answers.b.resolve(feed([entry('Second book')])))
  await act(async () => answers.a.reject(new Error('Connection failed')))
  search.mockClear()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(search).toHaveBeenCalledOnce()
  expect(screen.queryByRole('alert')).toBeNull()
  await act(async () => answers.a.resolve(feed([entry('First book')])))
  expect(titles()).toEqual([expect.stringContaining('Second book'), expect.stringContaining('First book')])
})

it('says when a search in one catalog has no matches', async () => {
  loadCatalogs.mockReturnValue(catalogs)
  search.mockResolvedValue(feed([], { navigation: [{ title: 'No records found.', href: 'https://first.example/opds', rel: 'subsection' }] }))
  render(<Browse parts={['browse', 'a', 's', 'nothing']} />)
  expect(await screen.findByText('No matches')).toBeTruthy()
  expect(screen.queryByText('This shelf is empty')).toBeNull()
  expect(screen.getByRole('searchbox', { name: 'Search First catalog' }).value).toBe('nothing')
  expect(document.activeElement).toBe(document.body)
})

it('uses the cover grid for grouped single-catalog searches too', async () => {
  loadCatalogs.mockReturnValue(catalogs)
  const book = entry('Grouped book')
  search.mockResolvedValue(feed([book], { groups: [{ title: 'A section', entries: [book] }] }))
  render(<Browse parts={['browse', 'a', 's', 'books']} />)
  expect(await screen.findByRole('button', { name: /Grouped book/ })).toBeTruthy()
  expect(screen.queryByRole('heading', { name: 'A section' })).toBeNull()
  expect(screen.getAllByRole('button', { name: /Grouped book/ })).toHaveLength(1)
})

it('resends the same shelf file after leaving and reopening the book', async () => {
  const item = { ...entry('Book'), categories: [], acquisitions: [{ href: '/fulfillment', mime: 'application/acsm' }] }
  loadCatalogs.mockReturnValue(catalogs)
  search.mockResolvedValue(feed([item]))
  download.mockResolvedValue({ name: 'Book.acsm' })
  downloads.mockResolvedValue([{ name: 'Book.acsm' }])
  sendBook.mockRejectedValueOnce(new Error('Fetch timed out')).mockResolvedValueOnce({ name: 'Book.acsm', fetched: 'Book' })

  const view = render(<Browse parts={['browse', 'a', 's', 'books']} />)
  fireEvent.click(await screen.findByRole('button', { name: /Book Author/ }))
  const parts = ['browse', 'a', 'b', item.id]
  view.rerender(<Browse parts={parts} />)
  fireEvent.click(screen.getByRole('button', { name: 'Send to CrossPoint' }))
  await screen.findByText(/Fetch timed out/)
  view.unmount()

  render(<Browse parts={parts} />)
  fireEvent.click(screen.getByRole('button', { name: 'Send to CrossPoint' }))
  await screen.findByText('On your reader.')
  expect(download).toHaveBeenCalledTimes(1)
  expect(sendBook.mock.calls.map(([name]) => name)).toEqual(['Book.acsm', 'Book.acsm'])
})

// Search the catalog for one OPDS entry and open its page.
async function openItem(item, name = /Book Author/) {
  loadCatalogs.mockReturnValue(catalogs)
  search.mockResolvedValue(feed([item]))
  const view = render(<Browse parts={['browse', 'a', 's', 'books']} />)
  fireEvent.click(await screen.findByRole('button', { name }))
  view.rerender(<Browse parts={['browse', 'a', 'b', item.id]} />)
}

it('downloads from OPDS without claiming to send when book sync is enabled', async () => {
  const item = { ...entry('Book'), categories: [], acquisitions: [{ href: '/book.epub', mime: 'application/epub+zip' }] }
  localStorage.setItem('crosspoint-device', JSON.stringify({ syncBooks: true, host: 'reader.local', folder: '/' }))
  downloads.mockResolvedValue([])
  let finish
  download.mockReturnValue(new Promise(resolve => { finish = resolve }))

  await openItem(item)
  fireEvent.click(screen.getByRole('button', { name: 'Download' }))
  expect(screen.getByText('Downloading…')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Send to CrossPoint' }).querySelector('svg.lucide-send')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Download' }).querySelector('svg.lucide-loader-circle')).toBeTruthy()
  expect(sendBook).not.toHaveBeenCalled()
  await act(async () => finish({ name: 'Book.epub' }))
  expect(await screen.findByText('Downloaded. Send it any time from Reader.')).toBeTruthy()
  expect(sendBook).not.toHaveBeenCalled()
})

it('reads an OPDS EPUB here by downloading the chosen format', async () => {
  const item = { ...entry('Book'), categories: [], acquisitions: [
    { href: '/book.epub', mime: 'application/epub+zip', title: 'EPUB (no images)' },
    { href: '/book3.epub', mime: 'application/epub+zip', title: 'EPUB3' },
  ] }
  downloads.mockResolvedValue([])
  localEpubs.mockResolvedValue(() => null)
  download.mockResolvedValue({ name: 'Book3.epub' })

  await openItem(item)
  fireEvent.change(screen.getByRole('combobox', { name: 'Format' }), { target: { value: '/book3.epub' } })
  fireEvent.click(screen.getByRole('button', { name: 'Read' }))
  expect(await screen.findByText('Reading Book3.epub')).toBeTruthy()
  expect(download.mock.calls[0][2].href).toBe('/book3.epub')
  expect(sendBook).not.toHaveBeenCalled()
})

it('looks a multi-author book up by the author its download is saved under', async () => {
  const item = { ...entry('Book'), authors: ['Doe, Jane', 'Roe, Rich'], categories: [], acquisitions: [{ href: '/book.epub', mime: 'application/epub+zip' }] }
  const find = vi.fn(() => ({ name: 'Book.epub' }))
  localEpubs.mockResolvedValue(find)
  await openItem(item, /Book Jane Doe/)
  fireEvent.click(screen.getByRole('button', { name: 'Read' }))
  expect(await screen.findByText('Reading Book.epub')).toBeTruthy()
  expect(find).toHaveBeenCalledWith({ title: 'Book', author: 'Jane Doe' })
  expect(download).not.toHaveBeenCalled()
})

it('offers Read only for EPUB formats', async () => {
  const item = { ...entry('Book'), categories: [], acquisitions: [{ href: '/book.txt', mime: 'text/plain' }] }
  await openItem(item)
  expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Read' })).toBeNull()
})

it('turns CrossPoint OPDS on from the Catalogs page and shows the account\'s catalogs', async () => {
  loadCatalogs.mockReturnValue(catalogs)
  api.opdsSources.mockResolvedValue({ enabled: false, sources: [] })
  api.setOpds.mockResolvedValue({ enabled: true })
  pullCatalogs.mockResolvedValue(null)
  render(<Browse parts={['browse', 'manage']} session={{ server: 'https://sync.test', username: 'me' }} />)
  const toggle = await screen.findByRole('switch', { name: 'Enable CrossPoint OPDS' })
  pullCatalogs.mockResolvedValue([...catalogs, { id: 'c', name: 'Account catalog', url: 'https://account.example/opds' }])
  fireEvent.click(toggle)
  expect(await screen.findByText('Account catalog')).toBeTruthy()
  expect(api.setOpds).toHaveBeenCalledWith(expect.anything(), true)
})

it('keeps what changed in the list while a new catalog was being checked', async () => {
  loadCatalogs.mockReturnValue(catalogs)
  let answer
  checkCatalog.mockRejectedValueOnce(new Error("Couldn't reach that catalog.")).mockReturnValue(new Promise((resolve) => { answer = resolve }))
  render(<Browse parts={['browse', 'manage']} />)
  fireEvent.click(screen.getAllByRole('button', { name: 'Add a catalog' })[0])
  fireEvent.change(screen.getByPlaceholderText('Catalog address (OPDS)'), { target: { value: 'http://calibre:8083/opds' } })
  fireEvent.click(screen.getByRole('button', { name: 'Check and save' }))
  await screen.findByText("Couldn't reach that catalog.") // as the server says it, without "Error:"
  fireEvent.click(screen.getByRole('button', { name: 'Check and save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Remove First catalog' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
  answer({ title: 'Calibre', id: '9' })
  expect(await screen.findByText('Calibre')).toBeTruthy()
  expect(JSON.parse(localStorage.getItem('crosspoint-catalogs')).map((c) => [c.id, c.name])).toEqual([['b', 'Second catalog'], ['9', 'Calibre']])
})

it('saves an edit to the same catalog when the account gave it another id meanwhile', async () => {
  const list = catalogs.map((c) => ({ ...c, auth: { kind: 'none' } }))
  loadCatalogs.mockReturnValue(list)
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [] })
  let load, answer
  pullCatalogs.mockReturnValueOnce(new Promise((resolve) => { load = resolve }))
  checkCatalog.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
  render(<Browse session={{ server: 'https://sync.test', username: 'me' }} parts={['browse', 'manage']} />)
  fireEvent.click(screen.getByRole('button', { name: 'Edit First catalog' }))
  fireEvent.change(screen.getByPlaceholderText('Name (optional)'), { target: { value: 'Renamed' } })
  fireEvent.click(screen.getByRole('button', { name: 'Check and save' }))
  await act(async () => load(list.map((c, i) => ({ ...c, id: String(100 + i) }))))
  await act(async () => answer({ title: 'First' }))
  expect(JSON.parse(localStorage.getItem('crosspoint-catalogs')).map((c) => [c.id, c.name])).toEqual([['100', 'Renamed'], ['101', 'Second catalog']])
})

it('leaves CrossPoint OPDS out for a guest', () => {
  loadCatalogs.mockReturnValue(catalogs)
  render(<Browse parts={['browse', 'manage']} />)
  expect(pullCatalogs).toHaveBeenCalledWith(undefined) // forgets who was signed in before
  expect(screen.queryByText('Enable CrossPoint OPDS')).toBeNull()
})

it('names the catalog that can’t be reached instead of showing the failed request', async () => {
  loadCatalogs.mockReturnValue([catalogs[0]])
  fetchFeed.mockRejectedValue('error sending request for url (https://first.example/opds)')
  const view = render(<Browse parts={['browse', 'a']} />)
  expect((await screen.findByText('Can’t connect to First catalog.')).closest('[role="alert"]')).toBeTruthy()
  expect(screen.getAllByText('First catalog')).toHaveLength(1)
  expect(view.container.textContent).not.toContain('error sending request')
})
