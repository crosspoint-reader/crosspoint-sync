// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'

const runner = vi.hoisted(() => ({ acquire: vi.fn(), release: vi.fn() }))
vi.mock('./api.js', () => ({ http: vi.fn() }))
vi.mock('./pluginRunner.js', () => ({ acquireRunner: runner.acquire, releaseRunner: runner.release }))
import { http } from './api.js'

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const KEY = 'http://reader\n/Books/File.acsm'

// A reader whose saved job 4 reports `status` and whose next job (5) reports
// `next`, with the .acsm present or not.
function reader({ status, next = { state: 'done', result: { title: 'New job' } }, acsm = true, plugins = true }) {
  const posts = []
  http.mockImplementation(async (url, init = {}) => {
    const { pathname } = new URL(url)
    if (pathname === '/api/plugins') return plugins ? json([{ name: 'protected-content' }]) : json({ error: 'busy' }, 500)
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
  return fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: '/Books/File.acsm', now: () => t, sleep: async (ms) => { t += ms } })
}

beforeEach(() => {
  localStorage.clear()
  http.mockReset()
  runner.release.mockClear()
})

it('remembers a timed-out job and where its .acsm went across a relaunch', async () => {
  // The background watch stays parked on `held` so it can't touch later tests.
  let t = 0
  const held = new Promise(() => {})
  reader({ status: { state: 'pending' }, next: { state: 'pending' } })
  const first = await relaunched()
  first.rememberUpload('import-1', '/Books/File.acsm')
  const sleep = async (ms) => { t += ms; if (t > 50_000) await held }
  await expect(first.fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: '/Books/File.acsm', now: () => t, sleep })).rejects.toThrow(/didn't start/)

  const second = await relaunched()
  expect(second.uploadedPath('import-1')).toBe('/Books/File.acsm')
  expect(second.hasOutstandingJob('http://reader', '/Books/File.acsm')).toBe(true)
  second.forgetImport('import-1')
  expect(second.uploadedPath('import-1')).toBeNull()
})

it('resumes the saved job after a relaunch instead of queueing another', async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, final: null } }))
  const posts = reader({ status: { state: 'done', result: { title: 'Slow Book' } } })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  expect(await run(fulfillAcsm)).toEqual({ title: 'Slow Book', dest: undefined })
  expect(posts).toHaveLength(0)
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm')).toBe(false)
  expect(JSON.parse(localStorage.getItem('crosspoint-acsm-jobs'))).toEqual({})
})

it("doesn't report a forgotten job whose .acsm is gone as fetched", async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, final: null } }))
  const posts = reader({ status: { state: 'unknown' }, acsm: false })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  // Nothing confirms the book arrived, so the caller keeps the import queued.
  await expect(run(fulfillAcsm)).rejects.toThrow(/can't tell whether the book arrived/)
  expect(posts).toHaveLength(0)
  // The next send uploads the .acsm again rather than resuming the lost job.
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm')).toBe(false)
})

it('keeps track of a job when the reader comes back at a new address', async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ ['crosspoint.local\n/Books/File.acsm']: { id: 4, owner: 'import-1', final: null } }))
  const posts = reader({ status: { state: 'done', result: { title: 'Slow Book' } } })
  const { fulfillAcsm, hasOutstandingJob, readerKey } = await relaunched()
  expect(readerKey(' HTTP://CrossPoint.local/ ')).toBe('crosspoint.local')
  expect(hasOutstandingJob('crosspoint.local', '/Books/File.acsm', 'import-1')).toBe(true)
  let t = 0
  const outcome = await fulfillAcsm({ base: 'http://10.0.0.99', reader: 'crosspoint.local', version: '2.0.0', path: '/Books/File.acsm', owner: 'import-1', now: () => t, sleep: async (ms) => { t += ms } })
  expect(outcome).toEqual({ title: 'Slow Book', dest: undefined })
  expect(posts).toHaveLength(0)
})

it('queues a new job when the reader forgot the old one and still has the .acsm', async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, final: null } }))
  const posts = reader({ status: { state: 'unknown' } })
  const { fulfillAcsm } = await relaunched()
  expect(await run(fulfillAcsm)).toEqual({ title: 'New job', dest: undefined })
  expect(posts).toHaveLength(1)
})

it("stops tracking a lost job when queueing its replacement fails", async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, final: null } }))
  const posts = reader({ status: { state: 'unknown' }, plugins: false })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  await expect(run(fulfillAcsm)).rejects.toThrow(/Couldn't list the reader's plugins/)
  expect(posts).toHaveLength(0)
  // No background watch re-saves job 4, and the runner closes at once.
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm')).toBe(false)
  expect(JSON.parse(localStorage.getItem('crosspoint-acsm-jobs'))).toEqual({})
  expect(runner.release).toHaveBeenCalledTimes(1)
})

it('drops saved jobs that ended in an error', async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, final: { state: 'error', result: null } } }))
  const { hasOutstandingJob } = await relaunched()
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm')).toBe(false)
})

it('saves a job as soon as the reader accepts it, so a relaunch mid-wait finds it', async () => {
  reader({ status: { state: 'pending' }, next: { state: 'pending' } })
  const { fulfillAcsm } = await relaunched()
  // The app is closed during the wait: the poll never comes back.
  fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: '/Books/File.acsm', owner: 'import-1', sleep: () => new Promise(() => {}) })
  await vi.waitFor(() => expect(JSON.parse(localStorage.getItem('crosspoint-acsm-jobs') ?? '{}')).toEqual({ [KEY]: { id: 5, owner: 'import-1', final: null } }))
  const after = await relaunched()
  expect(after.hasOutstandingJob('http://reader', '/Books/File.acsm', 'import-1')).toBe(true)
})

it("doesn't hand another import's finished job to a new file with the same name", async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, owner: 'old', final: { state: 'done', result: { title: 'Old file' } } } }))
  const posts = reader({ status: { state: 'done', result: { title: 'Old file' } } })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm', 'new')).toBe(false)
  let t = 0
  const outcome = await fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: '/Books/File.acsm', owner: 'new', now: () => t, sleep: async (ms) => { t += ms } })
  expect(outcome).toEqual({ title: 'New job', dest: undefined })
  expect(posts).toHaveLength(1)
})

it("forgets a removed import's job", async () => {
  localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify({ [KEY]: { id: 4, owner: 'gone', final: { state: 'done', result: {} } } }))
  const { forgetImport, hasOutstandingJob } = await relaunched()
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm', 'gone')).toBe(true)
  forgetImport('gone')
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm', 'gone')).toBe(false)
  expect(JSON.parse(localStorage.getItem('crosspoint-acsm-jobs'))).toEqual({})
})
