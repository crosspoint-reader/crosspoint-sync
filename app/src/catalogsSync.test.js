// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), Channel: class {} }))
vi.mock('./device.js', () => ({ connect: vi.fn() }))
vi.mock('./api.js', () => ({ ipcBytes: vi.fn(), api: { opdsSources: vi.fn(), saveOpdsSources: vi.fn(), addOpdsSource: vi.fn() } }))
// Node's experimental storage can shadow jsdom's localStorage.
vi.stubGlobal('localStorage', new JSDOM('', { url: 'https://app.test' }).window.localStorage)

const { api } = await import('./api.js')
const { invoke } = await import('@tauri-apps/api/core')
const { checkCatalog, download, feed, image, loadCatalogs, needsAuthedImage, pullCatalogs, pushCatalogs, search } = await import('./catalogs.js')

const session = { server: 'https://sync.test', username: 'me' }
const home = { id: 7, name: 'Home', url: 'https://books.test/opds', login: true, auth: { kind: 'basic', username: 'u', password: 'p' } }
const local = { id: 'made-on-this-phone', name: 'Mine', url: 'https://mine.test/opds', auth: { kind: 'none' } }
// The account answers a save with the list it was sent, giving new entries an id.
const account = () => api.saveOpdsSources.mockImplementation(async (_s, list) => ({ sources: list.map((c, i) => ({ ...c, id: Number(c.id) || 100 + i })) }))

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  account()
})

it('takes the account\'s list, adding this device\'s own catalogs to it once', async () => {
  localStorage.setItem('crosspoint-catalogs', JSON.stringify([local, { ...local, id: 'dup', url: home.url }]))
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [home] })

  const list = await pullCatalogs(session)
  expect(api.opdsSources).toHaveBeenCalledWith(session, true)
  expect(api.saveOpdsSources).toHaveBeenCalledWith(session, [home, local])
  expect(list).toEqual([{ id: '7', name: 'Home', url: home.url, auth: home.auth }, { ...local, id: '101' }])
  expect(loadCatalogs()).toEqual(list)

  // Later the account is simply the list: a catalog removed elsewhere is not put back.
  localStorage.setItem('crosspoint-catalogs', JSON.stringify([...list, local]))
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [home] })
  expect((await pullCatalogs(session)).map((c) => c.name)).toEqual(['Home'])
  expect(api.saveOpdsSources).toHaveBeenCalledTimes(1)
})

it('leaves the list on the device while CrossPoint OPDS is off', async () => {
  localStorage.setItem('crosspoint-catalogs', JSON.stringify([local]))
  api.opdsSources.mockResolvedValue({ enabled: false, sources: [] })
  expect(await pullCatalogs(session)).toBeNull()
  expect(await pushCatalogs(session, [local])).toBeNull()
  expect(api.saveOpdsSources).not.toHaveBeenCalled()
  expect(loadCatalogs()).toEqual([local])
})

it('gives an empty account the starter list, but never adds it to a list that exists', async () => {
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [] })
  expect((await pullCatalogs(session)).map((c) => c.name)).toEqual(['Project Gutenberg', 'Fireside Folio'])

  localStorage.clear()
  api.saveOpdsSources.mockClear()
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [home] })
  expect((await pullCatalogs(session)).map((c) => c.name)).toEqual(['Home'])
  expect(api.saveOpdsSources).not.toHaveBeenCalled()
})

it('keeps the device\'s copy when the account can\'t be reached or can\'t take the list', async () => {
  localStorage.setItem('crosspoint-catalogs', JSON.stringify([local]))
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [{ ...local, id: 5 }] })
  await pullCatalogs(session)
  api.opdsSources.mockRejectedValue(new Error('offline'))
  expect(await pullCatalogs(session)).toBeNull()
  api.saveOpdsSources.mockRejectedValue(new Error('no TOKEN_ENC_KEY'))
  expect(await pushCatalogs(session, [local])).toBeNull()
  expect(loadCatalogs()).toEqual([{ ...local, id: '5' }])
})

it('lets only the newest save answer', async () => {
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [home] })
  await pullCatalogs(session)
  let release
  api.saveOpdsSources.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ sources: [home] }) }))
  const slow = pushCatalogs(session, [local])
  const fast = pushCatalogs(session, [])
  release()
  expect(await slow).toBeNull()
  expect(await fast).toEqual([])
  expect(loadCatalogs()).toEqual([])
})

const signedIn = { ...session, key: 'k' }
const login = { kind: 'basic', username: 'me', password: 'k' }
// Answers for each address; every other one cannot be reached.
const reachable = pages => invoke.mockImplementation(async (_command, { url }) => {
  if (url in pages) return pages[url]
  throw new Error('no route to ' + url)
})

it('remembers where the server takes a search', async () => {
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [home] })
  const [cat] = await pullCatalogs(signedIn)
  const start = `https://sync.test/opds/7?u=${encodeURIComponent(cat.url)}`
  reachable({ [start]: { search_template: start + '&q={searchTerms}' } })
  await search(cat, 'dune')
  await search(cat, 'emma')
  expect(invoke.mock.calls.map(([, { url, template }]) => [url, template])).toEqual([
    [cat.url, null], [start, null], [cat.url, null], [start, start + '&q={searchTerms}'],
  ])
})

it('reads a catalog the phone cannot reach through the server, with the sync login', async () => {
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [{ ...home, url: 'http://calibre:8083/opds' }] })
  const [cat] = await pullCatalogs(signedIn)
  const root = 'https://sync.test/opds/7', book = root + '?u=book', cover = root + '?u=cover'
  const start = root + '?u=http%3A%2F%2Fcalibre%3A8083%2Fopds'
  reachable({ [start]: 'the feed', [root + '?u=http%3A%2F%2Fcalibre%3A8083%2Fnew']: 'new books', [cover]: 'data:cover', [book]: 'saved' })

  expect(await feed(cat)).toBe('the feed')
  expect(invoke.mock.calls).toEqual([
    ['opds_feed', { url: cat.url, auth: home.auth }],
    ['opds_feed', { url: start, auth: login }],
  ])
  expect(await feed(cat, 'http://calibre:8083/new')).toBe('new books')
  expect(await search(cat, 'dune')).toBe('the feed')
  expect(invoke).toHaveBeenLastCalledWith('opds_search', { url: start, query: 'dune', auth: login, template: null })

  // Links in its feeds lead to the server already.
  invoke.mockClear()
  expect(needsAuthedImage({ ...cat, auth: { kind: 'none' } }, cover)).toBe(true)
  expect(await image(cat, cover)).toBe('data:cover')
  await download(cat, { title: 'Dune', authors: [] }, { href: book })
  expect(invoke.mock.calls.map(([, { url, auth }]) => [url, auth])).toEqual([[cover, login], [book, login]])
})

it('asks the server when the phone gets no answer, and uses the first one', async () => {
  vi.useFakeTimers()
  try {
    api.opdsSources.mockResolvedValue({ enabled: true, sources: [{ ...home, url: 'http://slow.test/opds' }] })
    const [cat] = await pullCatalogs(signedIn)
    invoke.mockImplementation((_command, { url }) => url === cat.url ? new Promise(() => {}) : Promise.resolve('from the server'))
    const answer = feed(cat)
    await vi.advanceTimersByTimeAsync(2900)
    expect(invoke).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(await answer).toBe('from the server')
  } finally {
    vi.useRealTimers()
  }
})

it('keeps the sync login from other addresses, and leaves the server out when it is not needed', async () => {
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [{ ...home, url: 'http://both.test/opds' }] })
  const [cat] = await pullCatalogs(signedIn)
  reachable({ [cat.url]: 'the feed' })
  expect(await feed(cat)).toBe('the feed')
  expect(invoke).toHaveBeenCalledTimes(1)

  // Neither can reach it: the phone's own error counts.
  await expect(feed(cat, 'http://both.test/gone')).rejects.toThrow('no route to http://both.test/gone')
  for (const url of ['https://sync.test/opds/70', 'https://sync.test.evil.test/opds/7', 'https://sync.test/opds/8?u=x']) {
    invoke.mockClear()
    await image(cat, url).catch(() => {})
    expect(invoke).toHaveBeenCalledWith('opds_image', { url, auth: { kind: 'none' } })
  }

  // Turned off, the server has no catalogs to read.
  api.opdsSources.mockResolvedValue({ enabled: false, sources: [] })
  await pullCatalogs(signedIn)
  invoke.mockClear()
  await expect(feed(cat, 'http://both.test/off')).rejects.toThrow('no route')
  expect(invoke).toHaveBeenCalledTimes(1)
})

it('waits for the account when a catalog opens before its list has loaded', async () => {
  api.opdsSources.mockResolvedValueOnce({ enabled: false, sources: [] })
  await pullCatalogs(signedIn)
  let release
  api.opdsSources.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ enabled: true, sources: [home] }) }))
  const cat = { id: '7', name: 'Home', url: 'http://early.test/opds', auth: home.auth }
  const proxied = 'https://sync.test/opds/7?u='
  invoke.mockImplementation(async (_command, { url, auth }) => {
    if (url.startsWith(proxied) && auth.password === 'k') return url.slice(proxied.length)
    throw new Error('401')
  })
  const answer = feed(cat), link = feed(cat, proxied + 'deeper')
  pullCatalogs(signedIn)
  setTimeout(release, 20)
  expect(await answer).toBe('http%3A%2F%2Fearly.test%2Fopds')
  expect(await link).toBe('deeper') // a link of the server's own, kept over a reload
})

it('checks a catalog as typed, and has the server add one only it can reach', async () => {
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [home] })
  await pullCatalogs(signedIn)
  const auth = { kind: 'bearer', token: 't' }, typed = { id: '7', name: '', url: 'http://calibre:1/opds', auth }
  // The catalog saved under this id must not answer for the new address.
  reachable({ 'https://sync.test/opds/7?u=http%3A%2F%2Fcalibre%3A1%2Fopds': { title: 'The saved one' } })
  api.addOpdsSource.mockRejectedValueOnce(new Error("Couldn't reach that catalog."))
  await expect(checkCatalog(typed)).rejects.toThrow("Couldn't reach that catalog.")
  api.addOpdsSource.mockResolvedValueOnce({ id: 9, name: 'Calibre' })
  expect(await checkCatalog(typed)).toEqual({ title: 'Calibre', id: '9' })
  expect(api.addOpdsSource).toHaveBeenLastCalledWith(signedIn, expect.objectContaining({ url: typed.url, auth }))

  api.addOpdsSource.mockClear()
  reachable({ 'http://here.test/opds': { title: 'Here' } })
  expect(await checkCatalog({ ...typed, url: 'http://here.test/opds' })).toEqual({ title: 'Here' })
  expect(api.addOpdsSource).not.toHaveBeenCalled()
})

it('has the server check a new catalog when the phone gets no answer, and still takes a late one', async () => {
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [home] })
  await pullCatalogs(signedIn)
  vi.useFakeTimers()
  try {
    let late
    invoke.mockImplementation(() => new Promise((resolve) => { late = resolve }))
    api.addOpdsSource.mockResolvedValueOnce({ id: 9, name: 'Calibre' })
    const added = checkCatalog({ name: '', url: 'http://silent.test/opds', auth: { kind: 'none' } })
    await vi.advanceTimersByTimeAsync(3000)
    expect(await added).toEqual({ title: 'Calibre', id: '9' })

    api.addOpdsSource.mockRejectedValueOnce(new Error("Couldn't reach that catalog."))
    const slow = checkCatalog({ name: '', url: 'http://slow.test/opds', auth: { kind: 'none' } })
    await vi.advanceTimersByTimeAsync(3000)
    late({ title: 'Slow' })
    expect(await slow).toEqual({ title: 'Slow' })
  } finally {
    vi.useRealTimers()
  }
})

it('does not let an older load turn the account off again', async () => {
  let old
  api.opdsSources.mockReturnValueOnce(new Promise((resolve) => { old = resolve })).mockResolvedValue({ enabled: true, sources: [home] })
  const before = pullCatalogs(signedIn) // still under way when CrossPoint OPDS is turned on
  await pullCatalogs(signedIn)
  old({ enabled: false, sources: [] })
  expect(await before).toBeNull()
  expect(await pushCatalogs(signedIn, [local])).toHaveLength(1)
})

it('keeps one account out of the next', async () => {
  // Signed out while the first save was under way: the list is not left behind.
  localStorage.setItem('crosspoint-catalogs', JSON.stringify([local]))
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [home] })
  let saved
  api.saveOpdsSources.mockReturnValueOnce(new Promise((resolve) => { saved = resolve }))
  const first = pullCatalogs({ ...signedIn, username: 'first' })
  await vi.waitFor(() => expect(saved).toBeTruthy())
  pullCatalogs(null)
  saved({ sources: [home] })
  expect(await first).toBeNull()
  expect(loadCatalogs()).toEqual([local])

  // What the first account read is asked again for the second.
  const [cat] = await pullCatalogs({ ...signedIn, username: 'first' })
  reachable({ [cat.url]: 'for the first' })
  expect(await feed(cat)).toBe('for the first')
  await pullCatalogs({ ...signedIn, username: 'second' })
  reachable({ [cat.url]: 'for the second' })
  expect(await feed(cat)).toBe('for the second')

  // A catalog typed by one is not added to the account of the other.
  let fail
  invoke.mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
  const typed = checkCatalog({ name: '', url: 'http://calibre:3/opds', auth: { kind: 'none' } })
  await pullCatalogs({ ...signedIn, username: 'third' })
  fail('no route')
  await expect(typed).rejects.toBe('no route')
  expect(api.addOpdsSource).not.toHaveBeenCalled()
})

it('names the switch when the phone cannot reach a new catalog and CrossPoint OPDS is off', async () => {
  const typed = { name: '', url: 'http://calibre:2/opds', auth: { kind: 'none' } }
  const lost = 'error sending request for url (http://calibre:2/opds)'
  invoke.mockRejectedValue(lost)
  api.opdsSources.mockResolvedValue({ enabled: false, sources: [] })
  await pullCatalogs(signedIn)
  await expect(checkCatalog(typed)).rejects.toThrow('turn on CrossPoint OPDS')
  invoke.mockRejectedValue('That catalog needs a login.')
  await expect(checkCatalog(typed)).rejects.toBe('That catalog needs a login.')

  invoke.mockRejectedValue(lost)
  pullCatalogs(undefined) // a guest has no switch
  await expect(checkCatalog(typed)).rejects.toBe(lost)
  expect(api.addOpdsSource).not.toHaveBeenCalled()
})

it('asks again once a catalog has its id on the account', async () => {
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [home] })
  await pullCatalogs(signedIn)
  const cat = { id: 'made-here', name: 'Mine', url: 'http://renamed.test/opds', auth: { kind: 'none' } }
  reachable({ 'https://sync.test/opds/7?u=http%3A%2F%2Frenamed.test%2Fopds': 'the feed' })
  const early = feed(cat)
  expect(await feed({ ...cat, id: '7' })).toBe('the feed')
  await expect(early).rejects.toThrow('no route')
})

it('knows its server however the address was typed, and stops using it after sign-out', async () => {
  api.opdsSources.mockResolvedValue({ enabled: true, sources: [home] })
  const [cat] = await pullCatalogs({ ...signedIn, server: 'https://Sync.test:443' })
  await image(cat, 'https://sync.test/opds/7?u=typed').catch(() => {})
  expect(invoke).toHaveBeenLastCalledWith('opds_image', { url: 'https://sync.test/opds/7?u=typed', auth: login })

  // Signed out while the list was loading: the answer comes too late to count.
  const late = pullCatalogs(signedIn)
  pullCatalogs(null)
  expect(await late).toBeNull()
  invoke.mockClear()
  reachable({ 'https://sync.test/opds/7?u=https%3A%2F%2Fbooks.test%2Fsigned-out': 'the feed' })
  await expect(feed(cat, 'https://books.test/signed-out')).rejects.toThrow('no route')
  expect(invoke).toHaveBeenCalledTimes(1)
})
