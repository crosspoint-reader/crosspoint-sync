// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { http } from './api.js'
import { acquireRunner, releaseRunner } from './pluginRunner.js'
vi.mock('./api.js', () => ({ http: vi.fn() }))
vi.mock('./pluginRunner.js', () => ({ acquireRunner: vi.fn(), releaseRunner: vi.fn() }))

const loan = { base: 'http://reader', reader: 'reader.local', path: '/Books/Loan.acsm', owner: 'loan', version: '2.0.0' }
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
  void first.fulfillAcsm({ ...loan, sleep: () => new Promise(() => {}) })
  await vi.waitFor(() => expect(acquireRunner).toHaveBeenCalledWith(loan.base))
  expect(JSON.parse(http.mock.calls[1][1].body)).toEqual({ plugin: 'protected-content', action: 'fulfill', args: { path: loan.path } })

  vi.resetModules()
  const { fulfillAcsm, previousJob, forgetImport } = await import('./protectedContent.js')
  expect(previousJob(loan.owner)).toMatchObject({ id: 7, path: loan.path, reader: loan.reader })
  http
    .mockResolvedValueOnce(Response.json({ state: 'running' }))
    .mockResolvedValueOnce(Response.json({ state: 'done', result: { title: 'Borrowed Book' } }))
  const send = () => fulfillAcsm({ ...loan, sleep: async () => {} })
  expect((await send()).title).toBe('Borrowed Book')
  expect((await send()).title).toBe('Borrowed Book')
  expect(http.mock.calls.slice(2).map(([url]) => url)).toEqual(Array(2).fill('http://reader/api/plugin-jobs/status?id=7'))
  expect(releaseRunner).toHaveBeenCalledWith(loan.base)
  forgetImport(loan.owner)
  expect(previousJob(loan.owner)).toBeUndefined()
})

it('leaves the token on the reader when firmware or the plugin cannot fulfill it', async () => {
  const { fulfillAcsm } = await import('./protectedContent.js')
  expect((await fulfillAcsm({ ...loan, version: '1.9.0' })).skipped).toMatch(/firmware/)
  expect(http).not.toHaveBeenCalled()
  http
    .mockResolvedValueOnce(Response.json([]))
  expect((await fulfillAcsm(loan)).skipped).toMatch(/install Protected Content/)
  expect(acquireRunner).not.toHaveBeenCalled()
})

it('does not resubmit a loan whose token disappeared after a lost reply', async () => {
  const { fulfillAcsm } = await import('./protectedContent.js')
  http
    .mockResolvedValueOnce(Response.json([{ name: 'protected-content' }]))
    .mockRejectedValueOnce(new Error('Disconnected'))
  await expect(fulfillAcsm(loan)).rejects.toThrow('Disconnected')
  vi.resetModules()
  const reopened = await import('./protectedContent.js')
  http.mockResolvedValueOnce(new Response(null, { status: 404 }))
  await expect(reopened.fulfillAcsm(loan)).rejects.toThrow(/check on an earlier fetch job/)
  expect(http.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1)
})
