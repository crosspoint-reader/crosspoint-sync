// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'

const runner = vi.hoisted(() => ({ acquire: vi.fn(), release: vi.fn() }))
vi.mock('./api.js', () => ({ http: vi.fn() }))
vi.mock('./pluginRunner.js', () => ({ acquireRunner: runner.acquire, releaseRunner: runner.release }))
import { http } from './api.js'

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const KEY = 'http://reader\n/Books/Loan.acsm'

// A reader whose saved job 4 reports `status` and whose next job (5) reports
// `next`, with the .acsm present or not.
function reader({ status, next = { state: 'done', result: { title: 'New job' } }, acsm = true }) {
  const posts = []
  http.mockImplementation(async (url, init = {}) => {
    const { pathname } = new URL(url)
    if (pathname === '/api/plugins') return json([{ name: 'protected-content' }])
    if (pathname === '/api/plugin-jobs') return posts.push(init.body), json({ id: 5 })
    if (pathname === '/api/plugin-jobs/status') return json(url.endsWith('id=5') ? next : status)
    if (pathname === '/download') return acsm ? new Response('<fulfillmentToken/>') : new Response('missing', { status: 404 })
    return new Response('not found', { status: 404 })
  })
  return posts
}

// A fresh module, as after the app relaunches.
async function relaunched() {
  vi.resetModules()
  return import('./protectedContent.js')
}

const run = (fulfillAcsm) => {
  let t = 0
  return fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: '/Books/Loan.acsm', now: () => t, sleep: async (ms) => { t += ms } })
}

beforeEach(() => {
  localStorage.clear()
  http.mockReset()
})

it('remembers a timed-out job and where its .acsm went across a relaunch', async () => {
  // The background watch stays parked on `held` so it can't touch later tests.
  let t = 0
  const held = new Promise(() => {})
  reader({ status: { state: 'pending' }, next: { state: 'pending' } })
  const first = await relaunched()
  first.rememberUpload('import-1', '/Books/Loan.acsm')
  const sleep = async (ms) => { t += ms; if (t > 50_000) await held }
  await expect(first.fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: '/Books/Loan.acsm', now: () => t, sleep })).rejects.toThrow(/didn't start/)

  const second = await relaunched()
  expect(second.uploadedPath('import-1')).toBe('/Books/Loan.acsm')
  expect(second.hasOutstandingJob('http://reader', '/Books/Loan.acsm')).toBe(true)
  second.forgetImport('import-1')
  expect(second.uploadedPath('import-1')).toBeNull()
})

it('resumes the saved job after a relaunch instead of queueing another', async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, final: null } }))
  const posts = reader({ status: { state: 'done', result: { title: 'Slow Book' } } })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  expect(await run(fulfillAcsm)).toEqual({ title: 'Slow Book', dest: undefined })
  expect(posts).toHaveLength(0)
  expect(hasOutstandingJob('http://reader', '/Books/Loan.acsm')).toBe(false)
  expect(JSON.parse(localStorage.getItem('crosspoint-acsm-jobs'))).toEqual({})
})

it('treats a forgotten job whose .acsm is gone as finished', async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, final: null } }))
  const posts = reader({ status: { state: 'unknown' }, acsm: false })
  const { fulfillAcsm } = await relaunched()
  expect(await run(fulfillAcsm)).toEqual({ title: undefined, dest: undefined })
  expect(posts).toHaveLength(0)
})

it('queues a new job when the reader forgot the old one and still has the .acsm', async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, final: null } }))
  const posts = reader({ status: { state: 'unknown' } })
  const { fulfillAcsm } = await relaunched()
  expect(await run(fulfillAcsm)).toEqual({ title: 'New job', dest: undefined })
  expect(posts).toHaveLength(1)
})

it('drops saved jobs that ended in an error', async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, final: { state: 'error', result: null } } }))
  const { hasOutstandingJob } = await relaunched()
  expect(hasOutstandingJob('http://reader', '/Books/Loan.acsm')).toBe(false)
})

it('saves a job as soon as the reader accepts it, so a relaunch mid-wait finds it', async () => {
  reader({ status: { state: 'pending' }, next: { state: 'pending' } })
  const { fulfillAcsm } = await relaunched()
  // The app is closed during the wait: the poll never comes back.
  fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: '/Books/Loan.acsm', owner: 'import-1', sleep: () => new Promise(() => {}) })
  await vi.waitFor(() => expect(JSON.parse(localStorage.getItem('crosspoint-acsm-jobs') ?? '{}')).toEqual({ [KEY]: { id: 5, owner: 'import-1', final: null } }))
  const after = await relaunched()
  expect(after.hasOutstandingJob('http://reader', '/Books/Loan.acsm', 'import-1')).toBe(true)
})

it("doesn't hand another import's finished job to a new loan with the same name", async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, owner: 'old', final: { state: 'done', result: { title: 'Old loan' } } } }))
  const posts = reader({ status: { state: 'done', result: { title: 'Old loan' } } })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  expect(hasOutstandingJob('http://reader', '/Books/Loan.acsm', 'new')).toBe(false)
  let t = 0
  const outcome = await fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: '/Books/Loan.acsm', owner: 'new', now: () => t, sleep: async (ms) => { t += ms } })
  expect(outcome).toEqual({ title: 'New job', dest: undefined })
  expect(posts).toHaveLength(1)
})

it("forgets a removed import's job", async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, owner: 'gone', final: { state: 'done', result: {} } } }))
  const { forgetImport, hasOutstandingJob } = await relaunched()
  expect(hasOutstandingJob('http://reader', '/Books/Loan.acsm', 'gone')).toBe(true)
  forgetImport('gone')
  expect(hasOutstandingJob('http://reader', '/Books/Loan.acsm', 'gone')).toBe(false)
  expect(JSON.parse(localStorage.getItem('crosspoint-acsm-jobs'))).toEqual({})
})
