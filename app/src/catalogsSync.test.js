// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), Channel: class {} }))
vi.mock('./device.js', () => ({ connect: vi.fn() }))
vi.mock('./api.js', () => ({ ipcBytes: vi.fn(), api: { opdsSources: vi.fn(), saveOpdsSources: vi.fn() } }))
// Node's experimental storage can shadow jsdom's localStorage.
vi.stubGlobal('localStorage', new JSDOM('', { url: 'https://app.test' }).window.localStorage)

const { api } = await import('./api.js')
const { loadCatalogs, pullCatalogs, pushCatalogs } = await import('./catalogs.js')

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
