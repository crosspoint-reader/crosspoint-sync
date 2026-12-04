// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { http } from './api.js'
import { acquireRunner, releaseRunner } from './pluginRunner.js'
vi.mock('./api.js', () => ({ http: vi.fn() }))
vi.mock('./pluginRunner.js', () => ({ acquireRunner: vi.fn(), releaseRunner: vi.fn() }))

const acsm = { base: 'http://reader', reader: 'reader.local', path: '/Books/Book.acsm', owner: 'acsm', version: '2.0.0' }
afterEach(() => {
  localStorage.clear()
  vi.resetAllMocks()
  vi.resetModules()
})

it('resumes an accepted job after relaunch and keeps the result until the import is removed', async () => {
  const first = await import('./protectedContent.js')
  http
    .mockResolvedValueOnce(Response.json([{ name: 'protected-content' }]))
    .mockResolvedValueOnce(Response.json({ id: 7 }))
  // Suspend before the first poll, as if the app closed.
  void first.fulfillAcsm({ ...acsm, sleep: () => new Promise(() => {}) })
  await vi.waitFor(() => expect(acquireRunner).toHaveBeenCalledWith(acsm.base))
  expect(JSON.parse(http.mock.calls[1][1].body)).toEqual({ plugin: 'protected-content', action: 'fulfill', args: { path: acsm.path } })

  vi.resetModules()
  const { fulfillAcsm, previousJob, forgetImport } = await import('./protectedContent.js')
  expect(previousJob(acsm.owner)).toMatchObject({ id: 7, path: acsm.path, reader: acsm.reader })
  http
    .mockResolvedValueOnce(Response.json({ state: 'running' }))
    .mockResolvedValueOnce(Response.json({ state: 'done', result: { title: 'Fetched Book' } }))
  const send = () => fulfillAcsm({ ...acsm, sleep: async () => {} })
  expect((await send()).title).toBe('Fetched Book')
  expect((await send()).title).toBe('Fetched Book')
  expect(http.mock.calls.slice(2).map(([url]) => url)).toEqual(Array(2).fill('http://reader/api/plugin-jobs/status?id=7'))
  expect(releaseRunner).toHaveBeenCalledWith(acsm.base)
  forgetImport(acsm.owner)
  expect(previousJob(acsm.owner)).toBeUndefined()
})

it('leaves the token on the reader when firmware or the plugin cannot fulfill it', async () => {
  const { fulfillAcsm } = await import('./protectedContent.js')
  expect((await fulfillAcsm({ ...acsm, version: '1.9.0' })).skipped).toMatch(/firmware/)
  expect(http).not.toHaveBeenCalled()
  http
    .mockResolvedValueOnce(Response.json([]))
  expect((await fulfillAcsm(acsm)).skipped).toMatch(/install Protected Content/)
  expect(acquireRunner).not.toHaveBeenCalled()
})

it('does not resubmit a file that disappeared after a lost reply', async () => {
  const { fulfillAcsm } = await import('./protectedContent.js')
  http
    .mockResolvedValueOnce(Response.json([{ name: 'protected-content' }]))
    .mockRejectedValueOnce(new Error('Disconnected'))
  await expect(fulfillAcsm(acsm)).rejects.toThrow('Disconnected')
  vi.resetModules()
  const reopened = await import('./protectedContent.js')
  http.mockResolvedValueOnce(new Response(null, { status: 404 }))
  await expect(reopened.fulfillAcsm(acsm)).rejects.toThrow(/check on an earlier fetch job/)
  expect(http.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1)
})

it('recognizes legacy mixed-case paths after relaunch and blocks another owner', async () => {
  const legacyKey = [acsm.reader, acsm.path, acsm.owner].join('\n')
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [legacyKey]: { ...acsm, id: 9, final: null } }))
  const { fulfillAcsm } = await import('./protectedContent.js')
  const retry = { ...acsm, path: acsm.path.toUpperCase(), sleep: async () => {} }
  await expect(fulfillAcsm({ ...retry, owner: 'another-import' })).rejects.toThrow(/another queued copy/i)
  expect(http).not.toHaveBeenCalled()
  http.mockResolvedValueOnce(Response.json({ state: 'done', result: { title: 'Book' } }))
  expect((await fulfillAcsm(retry)).title).toBe('Book')
})

it('retains a removed submission with a lost reply for one claim lease', async () => {
  const first = await import('./protectedContent.js')
  http.mockResolvedValueOnce(Response.json([{ name: 'protected-content' }])).mockRejectedValueOnce(new Error('Disconnected'))
  await expect(first.fulfillAcsm(acsm)).rejects.toThrow('Disconnected')
  first.forgetImport(acsm.owner)
  vi.resetModules()
  const { fulfillAcsm } = await import('./protectedContent.js')
  const replacement = { ...acsm, owner: 'new-import', path: acsm.path.toUpperCase(), sleep: async () => {} }
  await expect(fulfillAcsm(replacement)).rejects.toThrow(/earlier fetch may still be queued/)
  expect(http).toHaveBeenCalledTimes(2)
  const later = Date.now() + 10 * 60_000 + 1
  const clock = vi.spyOn(Date, 'now').mockReturnValue(later)
  try {
    http.mockResolvedValueOnce(Response.json([{ name: 'protected-content' }]))
      .mockResolvedValueOnce(Response.json({ id: 10 }))
      .mockResolvedValueOnce(Response.json({ state: 'done', result: { title: 'Book' } }))
    expect((await fulfillAcsm(replacement)).title).toBe('Book')
  } finally {
    clock.mockRestore()
  }
})

it('keeps the uploaded path after a terminal plugin error and relaunch', async () => {
  const first = await import('./protectedContent.js')
  http.mockResolvedValueOnce(Response.json([{ name: 'protected-content' }]))
    .mockResolvedValueOnce(Response.json({ id: 10 }))
    .mockResolvedValueOnce(Response.json({ state: 'error', result: { error: 'Sign in first' } }))
  await expect(first.fulfillAcsm({ ...acsm, sleep: async () => {} })).rejects.toThrow(/signed in/)
  vi.resetModules()
  const { previousJob } = await import('./protectedContent.js')
  expect(previousJob(acsm.owner)).toMatchObject({ reader: acsm.reader, path: acsm.path, final: { state: 'error' } })
})
