// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'

vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }))
const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)
// Node's experimental localStorage can shadow jsdom's storage in Vitest.
vi.stubGlobal('localStorage', new JSDOM('', { url: 'https://app.test' }).window.localStorage)
const { api, cached, cacheSavedPosition, loadSession, login, offline, recover, logout, saveSession, fileBytes, hostedServerUrl, setShowUntitled, showUntitled, withServerCovers } = await import('./api.js')
const session = (username, server = 'https://sync.test') => ({ server, username, key: 'key' })
const prefix = (s) => `crosspoint-offline:v2:${s.username}@${s.server}`
const progress = '/api/v1/progress?limit=500'
const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data })

beforeEach(async () => {
  await logout()
  localStorage.clear()
  fetchMock.mockReset()
})

it('reads a large file at once on Android, where some picked files cannot be read from the middle', async () => {
  const file = { size: 200 * 1024 * 1024, arrayBuffer: async () => new ArrayBuffer(3), slice: () => { throw new Error('no seek') } }
  const original = navigator
  vi.stubGlobal('navigator', { userAgent: 'Android' })
  try { expect(await fileBytes(file)).toHaveLength(3) } finally { vi.stubGlobal('navigator', original) }
})

it('sorts a complete clipping snapshot when the book is opened offline', async () => {
  const s = session('offline-clippings')
  localStorage.setItem(`${prefix(s)}/api/v1/clippings/book`, JSON.stringify({ items: [
    { id: 'late', spine: 1, start_page: 2, start_word: 22, created_at: 10 },
    { id: 'early', spine: 1, start_page: 2, start_word: 5, created_at: 20 },
  ] }))
  fetchMock.mockRejectedValue(new TypeError('offline'))
  const clips = await api.clippings(s, 'book', { syncShortcuts: false })
  expect(clips.map((clip) => clip.id)).toEqual(['early', 'late'])
})

it('keeps the new recovery token when signing in after recovery fails', async () => {
  fetchMock.mockImplementation(async (url) => {
    if (String(url).endsWith('/auth/recover')) return response({ username: 'reader', token: 'xp1_new' })
    if (String(url).endsWith('/users/auth')) throw new TypeError('Network down')
    return response({ status: 'ok' })
  })
  const r = await recover('https://sync.test', 'xp1_old', 'new-pass')
  expect(r).toMatchObject({ session: null, token: 'xp1_new', username: 'reader' })
  expect(r.loginError.message).toBeTruthy()
})

it('saves Kagi categories using the reader timezone', async () => {
  const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(480)
  try {
    fetchMock.mockResolvedValueOnce(response({ ok: true }))
    await api.saveCrossPaperKagi(session('reader'), ['world'])
    expect(fetchMock).toHaveBeenCalledWith(
      'https://sync.test/api/v1/newspaper/kagi?tz=480',
      expect.objectContaining({ method: 'PUT' }),
    )
  } finally {
    offset.mockRestore()
  }
})

it('keeps saved goals offline and rejects a late read after removal', async () => {
  const s = session('reader')
  const year = new Date().getFullYear()
  const original = { year, goals: [{ year, target: 24, completed: 3 }] }
  fetchMock.mockResolvedValueOnce(response(original))
  expect(await api.readingGoals(s)).toEqual(original)
  fetchMock.mockRejectedValueOnce(new TypeError('offline'))
  expect(await api.readingGoals(s)).toEqual(original)
  let finish
  fetchMock.mockReturnValueOnce(new Promise(r => { finish = r }))
  const oldRead = api.readingGoals(s)
  fetchMock.mockResolvedValueOnce(response({ year, goals: [] }))
  await api.removeReadingGoal(s, year)
  finish(response(original))
  await expect(oldRead).rejects.toMatchObject({ stale: true })
  expect(cached.readingGoals(s)).toEqual({ year, goals: [] })
})

it('invalidates an in-flight goal count when the CrossPaper preference changes', async () => {
  const s = session('reader')
  let finish
  fetchMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const pending = api.readingGoals(s)
  fetchMock.mockResolvedValueOnce(response({ include_finished: true }))
  await api.setCrossPaperCounts(s, true)
  finish(response({ year: 2026, goals: [{ year: 2026, target: 12, completed: 2 }] }))
  await expect(pending).rejects.toMatchObject({ stale: true })
})

it('keeps the newest successful goal snapshot when overlapping reads finish out of order', async () => {
  const s = session('reader')
  const year = new Date().getFullYear()
  const older = { year, goals: [{ year, target: 12, completed: 1 }] }
  const newer = { year, goals: [{ year, target: 24, completed: 2 }] }
  let finish
  fetchMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const pending = api.readingGoals(s)
  fetchMock.mockResolvedValueOnce(response(newer))
  await api.readingGoals(s)
  finish(response(older))
  expect(await pending).toEqual(older)
  expect(cached.readingGoals(s)).toEqual(newer)
  const timezonePath = `/api/v1/account/reading-goals?tz=${new Date().getTimezoneOffset()}`
  expect(JSON.parse(localStorage.getItem(`${prefix(s)}${timezonePath}`))).toEqual(newer)
  fetchMock.mockRejectedValueOnce(new TypeError('offline'))
  expect(await api.readingGoals(s)).toEqual(newer)
})

it('does not let another account or a failed refresh supersede a pending goal read', async () => {
  const s = session('reader')
  const original = { year: 2026, goals: [] }
  let finish
  fetchMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const pending = api.readingGoals(s)
  fetchMock.mockResolvedValueOnce(response({ year: 2026, goals: [{ year: 2026, target: 24, completed: 4 }] }))
  await api.readingGoals(session('other'))
  fetchMock.mockRejectedValueOnce(new TypeError('offline'))
  await expect(api.readingGoals(s)).rejects.toThrow('offline')
  finish(response(original))
  await pending
  expect(cached.readingGoals(s)).toEqual(original)
})

it('does not cache goal writes completed after sign-out', async () => {
  const s = session('reader')
  let finish
  fetchMock.mockReturnValueOnce(new Promise(r => { finish = r }))
  const pending = api.setReadingGoal(s, 2026, 24)
  await logout()
  finish(response({ year: 2026, goals: [{ year: 2026, target: 24, completed: 0 }] }))
  await expect(pending).rejects.toMatchObject({ stale: true })
  expect(cached.readingGoals(s)).toBeNull()
})

it('retains explicitly saved yearly targets offline after a timezone change', async () => {
  const s = session('reader')
  const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(0)
  const saved = { year: 2026, goals: [{ year: 2026, target: 12, completed: 4 }, { year: 2027, target: 24, completed: 0 }] }
  try {
    fetchMock.mockResolvedValueOnce(response(saved))
    await api.readingGoals(s)
    offset.mockReturnValue(300)
    expect(cached.readingGoals(s)).toEqual(saved)
    fetchMock.mockRejectedValueOnce(new TypeError('Offline'))
    expect(await api.readingGoals(s)).toEqual(saved)
    fetchMock.mockResolvedValueOnce(response({ year: 2026, goals: [] }))
    await api.removeReadingGoal(s, 2026)
    offset.mockReturnValue(0)
    expect(cached.readingGoals(s)).toEqual({ year: 2026, goals: [] })
    fetchMock.mockRejectedValueOnce(new TypeError('Offline'))
    expect(await api.readingGoals(s)).toEqual({ year: 2026, goals: [] })
  } finally { offset.mockRestore() }
})

it('serializes the explicit clippings recreation destination choice', async () => {
  fetchMock.mockResolvedValue(response({ queued: true }))
  await api.recreateMicroblogPost(session('reader'), 'book', 'current')
  expect(fetchMock).toHaveBeenCalledWith('https://sync.test/api/v1/connectors/microblog/clipping-posts/book/recreate', expect.objectContaining({
    method: 'POST', body: '{"target":"current"}',
  }))
})

describe('library covers', () => {
  it('makes covers served by the sync server absolute, and leaves other covers alone', () => {
    const session = { server: 'https://sync.example/reading', username: 'u', key: 'k' }
    const data = withServerCovers(session, {
      items: [
        { document: 'a', cover_url: '/api/v1/library/covers/0123456789abcdef0123456789abcdef' },
        { document: 'b', cover_url: 'https://covers.openlibrary.org/b/id/1-L.jpg' },
        { document: 'c', cover_url: null },
      ],
      url: '/api/v1/library/covers/fedcba9876543210fedcba9876543210',
    })
    expect(data.items.map((b) => b.cover_url)).toEqual([
      'https://sync.example/reading/api/v1/library/covers/0123456789abcdef0123456789abcdef',
      'https://covers.openlibrary.org/b/id/1-L.jpg',
      null,
    ])
    expect(data.url).toBe('https://sync.example/reading/api/v1/library/covers/fedcba9876543210fedcba9876543210')
  })
})

describe('prefixed server URLs', () => {
  it.each(['', '/reading', '/services/reading'])('detects the hosted server at %j', (basePath) => {
    expect(hostedServerUrl(new URL(`https://sync.test${basePath}/app/`))).toBe(`https://sync.test${basePath}`)
  })
  it.each(['', '/reading', '/services/reading'])('detects the hosted server from the explicit index URL at %j', (basePath) => {
    expect(hostedServerUrl(new URL(`https://sync.test${basePath}/app/index.html`))).toBe(`https://sync.test${basePath}`)
  })
  it.each(['https://sync.test/application/', 'https://sync.test/app/assets/', 'tauri://localhost/app/'])('does not mistake %s for a hosted app', (url) => {
    expect(hostedServerUrl(new URL(url))).toBeNull()
  })
  it('preserves the prefix during server discovery, authentication and API calls', async () => {
    fetchMock.mockResolvedValueOnce(response({ status: 'ok' }))
      .mockResolvedValueOnce(response({ authorized: true }))
      .mockResolvedValueOnce(response({ items: [] }))
    const s = await login('https://sync.test/reading/', 'reader', 'password')
    await api.books(s)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://sync.test/reading/healthz', 'https://sync.test/reading/users/auth',
      `https://sync.test/reading${progress}&include_history=1`,
    ])
  })
  it('reads the server version under the prefix and rejects an error response', async () => {
    fetchMock.mockResolvedValueOnce(response({ status: 'ok', version: '0.5.1' }))
    expect((await api.health('https://sync.test/reading')).version).toBe('0.5.1')
    expect(fetchMock.mock.calls[0][0]).toBe('https://sync.test/reading/healthz')
    fetchMock.mockResolvedValueOnce(response({}, 503))
    await expect(api.health('https://sync.test/reading')).rejects.toThrow('503')
  })
});

it('rejects a failed activity refresh while retaining its saved copy for display', async () => {
  const s = session('reader')
  const saved = { books: [], days: [], reading_days: [] }
  expect(cached.activityUpdatedAt(s)).toBeNull()
  const before = Date.now()
  fetchMock.mockResolvedValueOnce(response(saved))
  await api.activity(s)
  expect(cached.activity(s)).toEqual(saved)
  const savedAt = cached.activityUpdatedAt(s)
  expect(savedAt).toBeGreaterThanOrEqual(before)
  expect(savedAt).toBeLessThanOrEqual(Date.now())
  expect(cached.activityUpdatedAt(session('other-reader'))).toBeNull()
  fetchMock.mockRejectedValue(new Error('offline'))
  await expect(api.activity(s)).rejects.toThrow('offline')
  expect(cached.activity(s)).toEqual(saved)
  expect(cached.activityUpdatedAt(s)).toBe(savedAt)
})

describe('account data isolation', () => {
  it('ignores legacy copies that may contain a different account after upgrading', async () => {
    localStorage.setItem(`crosspoint-offline:uxj3@https://sync.test${progress}`, JSON.stringify({ items: [{ title: 'uxj4 book' }] }))
    expect(cached.books(session('uxj3'))).toBeNull()
    await logout()
    expect(Object.keys(localStorage)).toHaveLength(0)
  })

  it('uses only the selected account credentials and bypasses the HTTP cache', async () => {
    fetchMock.mockResolvedValue(response({ items: [] }))
    await api.books(session('uxj3'))
    expect(fetchMock).toHaveBeenCalledWith(`https://sync.test${progress}&include_history=1`, expect.objectContaining({
      credentials: 'omit', cache: 'no-store', headers: expect.objectContaining({ 'x-auth-user': 'uxj3', 'x-auth-key': 'key' }),
    }))
  })

  it('keeps offline copies separate by account and server', async () => {
    const a = session('uxj4')
    fetchMock.mockResolvedValueOnce(response({ items: [{ document: 'shared', title: 'uxj4 book' }] }))
    await api.books(a)
    fetchMock.mockRejectedValue(new Error('offline'))
    expect((await api.books(a))[0].title).toBe('uxj4 book')
    expect(cached.books(session('uxj3'))).toBeNull()
    expect(cached.books(session('uxj4', 'https://other.test'))).toBeNull()
    await expect(api.books(session('uxj3'))).rejects.toThrow('offline')
  })

  it('sign-out removes account data but preserves device preferences', async () => {
    saveSession(session('uxj4'))
    localStorage.setItem('crosspoint-theme', 'dark')
    localStorage.setItem(`${prefix(session('uxj4'))}${progress}`, JSON.stringify({ items: [] }))
    await logout()
    expect(loadSession()).toBeNull()
    expect(cached.books(session('uxj4'))).toBeNull()
    expect(localStorage.getItem('crosspoint-theme')).toBe('dark')
  })

  it('cannot sign in offline using a previously cached authentication response', async () => {
    localStorage.setItem(`${prefix(session('uxj3'))}/users/auth`, JSON.stringify({ authorized: true }))
    fetchMock.mockResolvedValueOnce(response({ status: 'ok' })).mockRejectedValueOnce(new Error('offline'))
    await expect(login('https://sync.test', 'uxj3', 'password')).rejects.toThrow('offline')
    expect(loadSession()).toBeNull()
  })

  it('does not fall back to saved data when the server rejects the credentials', async () => {
    localStorage.setItem(`${prefix(session('uxj3'))}${progress}`, JSON.stringify({ items: [{ title: 'saved book' }] }))
    fetchMock.mockResolvedValue(response({ message: 'Unauthorized' }, 401))
    await expect(api.books(session('uxj3'))).rejects.toMatchObject({ status: 401 })
  })

  it('a verified sign-in clears old copies that may have been filled from a different account cookie', async () => {
    localStorage.setItem(`${prefix(session('uxj3'))}${progress}`, JSON.stringify({ items: [{ title: 'uxj4 book' }] }))
    fetchMock.mockResolvedValueOnce(response({ status: 'ok' })).mockResolvedValueOnce(response({ authorized: true }))
    await login('https://sync.test', 'uxj3', 'password')
    expect(loadSession().username).toBe('uxj3')
    expect(cached.books(session('uxj3'))).toBeNull()
  })

  it('a delayed old-account response cannot restore data after signing out and back in', async () => {
    let resolve
    fetchMock.mockReturnValueOnce(new Promise((r) => { resolve = r }))
    const pending = api.books(session('uxj4'))
    await logout()
    fetchMock.mockResolvedValueOnce(response({ status: 'ok' })).mockResolvedValueOnce(response({ authorized: true }))
    await login('https://sync.test', 'uxj3', 'password')
    resolve(response({ items: [{ title: 'old account' }] }))
    await pending
    expect(cached.books(session('uxj4'))).toBeNull()
    expect(cached.books(session('uxj3'))).toBeNull()
  })
})

describe('book list paging', () => {
  const book = (n) => ({ document: `d${n}`, title: `Book ${n}` })
  const page = (ns, next) => response({ items: ns.map(book), next })
  const titles = (r) => r.map((b) => b.title)

  it('patches one acknowledged EPUB place in the offline library without refetching it', async () => {
    const s = session('pager')
    fetchMock.mockResolvedValueOnce(response({ items: [{ ...book(1), progress: 'old', percentage: 0.2, timestamp: 10, device: 'Old reader', device_id: 'old' }], next: null }))
    await api.books(s)
    cacheSavedPosition(s, { document: 'd1', progress: 'new', percentage: 0.4, timestamp: 11, device: 'CrossPoint Sync', device_id: 'phone' })
    expect(cached.books(s)).toMatchObject([{ document: 'd1', progress: 'new', percentage: 0.4, timestamp: 11, device: 'CrossPoint Sync', device_id: 'phone' }])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps a finished book displayed at 100% while retaining its actual reader place', async () => {
    const s = session('pager')
    fetchMock.mockResolvedValueOnce(response({ items: [{ ...book(1), status: 'finished', progress: 'old', percentage: 0.6, timestamp: 10 }], next: null }))
    await api.books(s)
    cacheSavedPosition(s, { document: 'd1', progress: 'new', percentage: 0.7, timestamp: 11 })
    expect(cached.books(s)[0]).toMatchObject({ percentage: 1, device_percentage: 0.7, progress: 'new' })
    expect(JSON.parse(localStorage.getItem(`${prefix(s)}${progress}`)).items[0].percentage).toBe(0.7)
  })

  it('follows every page and saves the whole list for offline use', async () => {
    const s = session('pager')
    fetchMock.mockResolvedValueOnce(page([1, 2], '100:d2')).mockResolvedValueOnce(page([3], '99:d3')).mockResolvedValueOnce(page([4], null))
    expect(titles(await api.books(s))).toEqual(['Book 1', 'Book 2', 'Book 3', 'Book 4'])
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `https://sync.test${progress}&include_history=1`,
      `https://sync.test${progress}&include_history=1&cursor=100%3Ad2`,
      `https://sync.test${progress}&include_history=1&cursor=99%3Ad3`,
    ])
    expect(titles(cached.books(s))).toEqual(['Book 1', 'Book 2', 'Book 3', 'Book 4'])
    // Later pages are not saved under their own keys (cursors change with every sync).
    expect(Object.keys(localStorage).filter((k) => k.includes('cursor'))).toEqual([])
  })

  it('makes one request when everything fits on the first page', async () => {
    fetchMock.mockResolvedValueOnce(page([1], null))
    expect(titles(await api.books(session('pager')))).toEqual(['Book 1'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps the full saved list when a later page fails', async () => {
    const s = session('pager')
    fetchMock.mockResolvedValueOnce(page([1, 2], '1:d2')).mockResolvedValueOnce(page([3], null))
    await api.books(s)
    fetchMock.mockResolvedValueOnce(page([5, 1], '1:d1')).mockRejectedValueOnce(new Error('dropped'))
    await expect(api.books(s)).rejects.toThrow('dropped')
    expect(titles(cached.books(s))).toEqual(['Book 1', 'Book 2', 'Book 3'])
  })

  it('keeps the full saved list when two loads overlap and one fails', async () => {
    const s = session('pager')
    fetchMock.mockResolvedValueOnce(page([1, 2], '1:d2')).mockResolvedValueOnce(page([3], null))
    await api.books(s)
    fetchMock.mockResolvedValueOnce(page([1, 2], '1:d2')).mockResolvedValueOnce(page([1, 2], '1:d2'))
      .mockRejectedValueOnce(new Error('dropped')).mockResolvedValueOnce(page([3], null))
    const [a, b] = await Promise.allSettled([api.books(s), api.untitledBooks(s)])
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected'])
    expect(titles(cached.books(s))).toEqual(['Book 1', 'Book 2', 'Book 3'])
  })

  it('shows the whole saved list when offline', async () => {
    const s = session('pager')
    fetchMock.mockResolvedValueOnce(page([1], '1:d1')).mockResolvedValueOnce(page([2], null))
    await api.books(s)
    fetchMock.mockReset()
    fetchMock.mockRejectedValue(new Error('offline'))
    expect(titles(await api.books(s))).toEqual(['Book 1', 'Book 2'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('fails without saving a short list when the server repeats a cursor', async () => {
    const s = session('pager')
    fetchMock.mockResolvedValueOnce(page([1], '1:d1')).mockResolvedValueOnce(page([2], '2:d2')).mockResolvedValueOnce(page([3], null))
    await api.books(s)
    fetchMock.mockResolvedValueOnce(page([1], '1:d1')).mockResolvedValue(page([2], '1:d1'))
    await expect(api.books(s)).rejects.toThrow('repeated')
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(titles(cached.books(s))).toEqual(['Book 1', 'Book 2', 'Book 3'])
  })

  it('fails when a review list repeats a cursor', async () => {
    fetchMock.mockResolvedValueOnce(response({ books: [{ document: 'a' }], next: '1:a' })).mockResolvedValue(response({ books: [{ document: 'b' }], next: '1:a' }))
    await expect(api.review(session('pager'), 'hardcover')).rejects.toThrow('repeated')
  })

  it('does not save the list for an account that signed out meanwhile', async () => {
    const s = session('pager')
    fetchMock.mockResolvedValueOnce(page([1], '1:d1')).mockImplementationOnce(async () => {
      await logout()
      return page([2], null)
    })
    await api.books(s)
    expect(cached.books(s)).toBeNull()
  })

  it('finds untitled books on later pages', async () => {
    fetchMock.mockResolvedValueOnce(page([1], '1:d1')).mockResolvedValueOnce(response({ items: [{ document: 'u1', title: null, filename: null }], next: null }))
    expect((await api.untitledBooks(session('pager'))).map((b) => b.document)).toEqual(['u1'])
  })

  it('lists untitled books only while Show books without metadata is on', async () => {
    const s = session('pager')
    const items = [book(1), { document: 'u1', title: null, filename: null }]
    fetchMock.mockResolvedValue(response({ items, next: null }))
    expect((await api.books(s)).map((b) => b.document)).toEqual(['d1'])
    const changed = vi.fn()
    addEventListener('crosspoint-books-filter', changed)
    setShowUntitled(true)
    removeEventListener('crosspoint-books-filter', changed)
    expect(changed).toHaveBeenCalledTimes(1)
    expect(showUntitled()).toBe(true)
    expect((await api.books(s)).map((b) => b.document)).toEqual(['d1', 'u1'])
    expect(cached.books(s).map((b) => b.document)).toEqual(['d1', 'u1'])
    setShowUntitled(false)
    expect(cached.books(s).map((b) => b.document)).toEqual(['d1'])
  })
})

it('loads every page of a connector review list', async () => {
  fetchMock.mockResolvedValueOnce(response({ books: [{ document: 'a' }], next: '1:a' }))
    .mockResolvedValueOnce(response({ books: [{ document: 'b' }], next: null }))
  expect((await api.review(session('pager'), 'hardcover')).map((b) => b.document)).toEqual(['a', 'b'])
  expect(fetchMock.mock.calls[1][0]).toBe('https://sync.test/api/v1/connectors/hardcover/review?cursor=1%3Aa')
})


it('exports online without caching and invalidates offline data only after a successful import', async () => {
  const s = session('reader')
  const archive = { format: 'crosspoint-sync-account', version: 1 }
  fetchMock.mockResolvedValueOnce(response(archive))
  expect(await api.exportAccount(s)).toEqual(archive)
  expect(Object.keys(localStorage)).toHaveLength(0)
  fetchMock.mockRejectedValueOnce(new Error('offline'))
  await expect(api.exportAccount(s)).rejects.toThrow('offline')
  localStorage.setItem(`${prefix(s)}${progress}`, JSON.stringify({ items: [] }))
  fetchMock.mockResolvedValueOnce(response({ message: 'Conflict' }, 409))
  await expect(api.importAccount(s, archive, 'empty')).rejects.toThrow('Conflict')
  expect(cached.books(s)).toEqual([])
  fetchMock.mockResolvedValueOnce(response({ imported: 1 }))
  await api.importAccount(s, archive, 'replace')
  expect(cached.books(s)).toBeNull()
  expect(fetchMock).toHaveBeenLastCalledWith('https://sync.test/api/v1/account/import', expect.objectContaining({ method: 'POST', body: JSON.stringify({ archive, mode: 'replace' }) }))
})

it('uploads history as multipart data and only clears cached data after a successful commit', async () => {
  const s = session('history-reader')
  const file = new File(['database'], 'history.sqlite')
  const key = `${prefix(s)}${progress}`
  localStorage.setItem(key, JSON.stringify({ items: [] }))
  fetchMock.mockResolvedValueOnce(response({ books: [] }))
  await api.importHistory(s, file, 'UTC')
  const [url, init] = fetchMock.mock.calls.at(-1)
  expect(url).toBe('https://sync.test/api/v1/account/import/history?preview=1')
  expect(init.headers['content-type']).toBeUndefined()
  expect(init.body.get('file')).toBe(file)
  expect(init.body.get('timezone')).toBe('UTC')
  expect(localStorage.getItem(key)).not.toBeNull()
  fetchMock.mockResolvedValueOnce(response({ books: 0 }))
  await api.importHistory(s, file, 'UTC', {})
  expect(localStorage.getItem(key)).toBeNull()
})

it('keeps the open book\'s position read when another book\'s place is saved meanwhile', async () => {
  const s = session('reader-race')
  let answer
  fetchMock.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
  const read = api.readerPositions(s, 'open-book')
  cacheSavedPosition(s, { document: 'other-book', progress: '/body/p[1]', percentage: .5 })
  answer(response({ devices: [] }))
  await expect(read).resolves.toEqual({ devices: [] })
})

it('keeps unsynced reader work when history import clears cached responses', async () => {
  // A server address containing /reader/ must not make its cached responses look like reader work.
  const s = session('history-reader', 'https://host.test/reader')
  const reader = `${prefix(s)}/reader/book`
  const place = JSON.stringify({ progress: '/chapter/p[3]', percentage: .4, pending: true })
  localStorage.setItem(reader, place)
  localStorage.setItem(reader + ':bookmarks', JSON.stringify([{ id: 'mark', pending: true }]))
  localStorage.setItem(reader + ':time', JSON.stringify([{ session_id: 'time' }]))
  localStorage.setItem(`${prefix(s)}${progress}`, JSON.stringify({ items: [] }))
  fetchMock.mockResolvedValueOnce(response({ books: 0 }))
  await api.importHistory(s, new File(['database'], 'history.sqlite'), 'UTC', {})
  expect(localStorage.getItem(`${prefix(s)}${progress}`)).toBeNull()
  expect(localStorage.getItem(reader)).toBe(place)
  expect(JSON.parse(localStorage.getItem(reader + ':bookmarks'))).toHaveLength(1)
  expect(JSON.parse(localStorage.getItem(reader + ':time'))).toHaveLength(1)
})

it('keeps the phone reader place and marks for the next sync after removing a book', async () => {
  const s = session('remove-reader')
  const reader = `${prefix(s)}/reader/book`
  const other = `${prefix(s)}/reader/other`
  const place = { progress: '/chapter/p[3]', percentage: .4, timestamp: 12 }
  localStorage.setItem(reader, JSON.stringify(place))
  localStorage.setItem(reader + ':bookmarks', JSON.stringify([{ id: 'mark' }]))
  localStorage.setItem(reader + ':clippings', JSON.stringify([{ id: 'clip' }]))
  localStorage.setItem(reader + ':time', JSON.stringify([{ session_id: 'time', document: 'book' }]))
  localStorage.setItem(other, JSON.stringify(place))
  fetchMock.mockResolvedValueOnce(response({ deleted: true }))
  await api.removeBook(s, 'book')
  expect(JSON.parse(localStorage.getItem(reader))).toEqual({ ...place, pending: true, removed: true })
  expect(JSON.parse(localStorage.getItem(reader + ':bookmarks'))).toEqual([{ id: 'mark', pending: true }])
  expect(localStorage.getItem(reader + ':clippings')).toBeNull() // deleted on the server
  expect(JSON.parse(localStorage.getItem(reader + ':time'))).toEqual([{ session_id: 'time', document: 'book' }])
  expect(JSON.parse(localStorage.getItem(other))).toEqual(place)
})

it('leaves phone reader data unchanged when removing the book fails', async () => {
  const s = session('remove-reader')
  const reader = `${prefix(s)}/reader/book`
  const place = JSON.stringify({ progress: '/chapter/p[3]', percentage: .4, timestamp: 12 })
  const marks = JSON.stringify([{ id: 'mark' }])
  localStorage.setItem(reader, place)
  localStorage.setItem(reader + ':bookmarks', marks)
  fetchMock.mockRejectedValueOnce(new Error('offline'))
  await expect(api.removeBook(s, 'book')).rejects.toThrow('offline')
  expect(localStorage.getItem(reader)).toBe(place)
  expect(localStorage.getItem(reader + ':bookmarks')).toBe(marks)
})

it('keeps an unsynced bookmark edit from the merged book over the same bookmark in the target', async () => {
  const s = session('merge-reader')
  const source = `${prefix(s)}/reader/source:bookmarks`
  const target = `${prefix(s)}/reader/target:bookmarks`
  saveSession(s)
  localStorage.setItem(source, JSON.stringify([{ id: 'mark', name: 'Renamed', pending: true }, { id: 'same', name: 'Old' }]))
  localStorage.setItem(target, JSON.stringify([{ id: 'mark', name: 'First' }, { id: 'same', name: 'Kept' }]))
  fetchMock.mockResolvedValueOnce(response({ document: 'target' }))
  await api.merge(s, 'source', 'target')
  expect(JSON.parse(localStorage.getItem(target))).toEqual([{ id: 'same', name: 'Kept' }, { id: 'mark', name: 'Renamed', pending: true }])
})

it('asks for clippings with their notes, which the reader format leaves out', async () => {
  fetchMock.mockImplementation(async () => response({ items: [] }))
  await api.readerChanges(session('reader'), 'clippings', 'book', 0)
  await api.readerChanges(session('reader'), 'bookmarks', 'book', 0)
  expect(fetchMock.mock.calls.slice(-2).map(([url]) => String(url).includes('format=reader'))).toEqual([false, true])
})

it('does not transfer queued reading time when merging without stats', async () => {
  const s = session('merge-reader')
  const source = `${prefix(s)}/reader/source:time`
  const target = `${prefix(s)}/reader/target:time`
  saveSession(s)
  localStorage.setItem('crosspoint-reader-id', 'reader-device')
  localStorage.setItem(source, JSON.stringify([{ session_id: 'source-time', document: 'source' }]))
  localStorage.setItem(target, JSON.stringify([{ session_id: 'target-time', document: 'target' }]))
  fetchMock.mockResolvedValueOnce(response({ accepted_session_ids: ['source-time'] }))
    .mockResolvedValueOnce(response({ document: 'target' }))
  await api.merge(s, 'source', 'target', false)
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    'https://sync.test/api/v1/stats/sessions', 'https://sync.test/api/v1/documents/merge',
  ])
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).items).toEqual([{ session_id: 'source-time', document: 'source' }])
  expect(JSON.parse(localStorage.getItem(target))).toEqual([{ session_id: 'target-time', document: 'target' }])
  expect(JSON.parse(localStorage.getItem(source))).toEqual([])
})

it('keeps queued reading time and does not merge when its upload fails', async () => {
  const s = session('merge-reader')
  const source = `${prefix(s)}/reader/source:time`
  saveSession(s)
  localStorage.setItem('crosspoint-reader-id', 'reader-device')
  localStorage.setItem(source, JSON.stringify([{ session_id: 'source-time', document: 'source' }]))
  fetchMock.mockRejectedValueOnce(new Error('offline'))
  await expect(api.merge(s, 'source', 'target', false)).rejects.toThrow('offline')
  expect(JSON.parse(localStorage.getItem(source))).toHaveLength(1)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(fetchMock.mock.calls[0][0]).toBe('https://sync.test/api/v1/stats/sessions')
})

it('does not merge when a new reading session arrives during the queue upload', async () => {
  const s = session('merge-reader')
  const source = `${prefix(s)}/reader/source:time`
  saveSession(s)
  localStorage.setItem('crosspoint-reader-id', 'reader-device')
  localStorage.setItem(source, JSON.stringify([{ session_id: 'old', document: 'source' }]))
  fetchMock.mockImplementationOnce(async () => {
    localStorage.setItem(source, JSON.stringify([
      { session_id: 'old', document: 'source' }, { session_id: 'new', document: 'source' },
    ]))
    return response({ accepted_session_ids: ['old'] })
  })
  await expect(api.merge(s, 'source', 'target', false)).rejects.toThrow('Sync your reading time')
  expect(JSON.parse(localStorage.getItem(source))).toEqual([{ session_id: 'new', document: 'source' }])
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('invalidates a looked-up cover on metadata edits and rejects a pre-edit lookup', async () => {
  const s = session('reader')
  fetchMock.mockResolvedValueOnce(response({ url: 'https://covers.test/wrong.jpg' }))
  await api.cover(s, 'book')
  expect(cached.cover(s, 'book')).toBe('https://covers.test/wrong.jpg')
  let finish
  fetchMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const pending = api.cover(s, 'book')
  fetchMock.mockResolvedValueOnce(response({ document: 'book', cover_url: null }))
  await api.setInfo(s, 'book', { cover_url: null })
  expect(cached.cover(s, 'book')).toBeNull()
  finish(response({ url: 'https://covers.test/wrong.jpg' }))
  await expect(pending).rejects.toMatchObject({ stale: true })
  expect(cached.cover(s, 'book')).toBeNull()
})

it('surfaces connector search errors instead of returning an empty library', async () => {
  fetchMock.mockResolvedValueOnce(response({ books: [], error: 'Readwise Reader is rate limited; try again later' }))
  await expect(api.searchConnector(session('reader'), 'readwise-reader', 'Dawn')).rejects.toThrow('rate limited')
})

it('reports a lost connection when nothing is saved yet', async () => {
  const onOffline = vi.fn()
  offline.addEventListener('offline', onOffline)
  fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
  await expect(api.connectors(session('nothing-saved'))).rejects.toMatchObject({ unreachable: true, message: 'Can’t connect.', cause: { message: 'Failed to fetch' } })
  offline.removeEventListener('offline', onOffline)
  expect(onOffline).toHaveBeenCalledOnce()
})

it('says in plain words that a change could not be sent', async () => {
  fetchMock.mockRejectedValueOnce('error sending request for url (https://sync.test/)')
  await expect(api.setReadingGoal(session('writes'), 2026, 24)).rejects.toMatchObject({ message: 'Can’t connect.' })
})

it('reports a connection lost during the answer when saved goals are shown', async () => {
  const s = session('lost-during-answer')
  const goals = { year: new Date().getFullYear(), goals: [] }
  fetchMock.mockResolvedValueOnce(response(goals))
  await api.readingGoals(s)
  const onOffline = vi.fn()
  offline.addEventListener('offline', onOffline)
  fetchMock.mockResolvedValueOnce({ ...response(goals), ok: true, status: 200, json: async () => { throw new TypeError('network error') } })
  expect(await api.readingGoals(s)).toEqual(goals)
  offline.removeEventListener('offline', onOffline)
  expect(onOffline).toHaveBeenCalled()
})
