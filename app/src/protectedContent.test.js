import { beforeEach, expect, it, vi } from 'vitest'

const runner = vi.hoisted(() => ({ acquire: vi.fn(), release: vi.fn() }))
vi.mock('./api.js', () => ({ http: vi.fn() }))
vi.mock('./pluginRunner.js', () => ({ acquireRunner: runner.acquire, releaseRunner: runner.release }))

import { http } from './api.js'
import { fulfillAcsm, hasOutstandingJob, NEEDS_FIRMWARE, NEEDS_PLUGIN, NEEDS_PLUGINS_ENABLED, supportsPluginJobs } from './protectedContent.js'

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const PLUGINS = [{ name: 'protected-content', title: 'Protected Content' }]

// A fake reader: routes by path; `statuses` are returned in order, the last repeating.
function reader({ plugins = PLUGINS, submit = () => json({ id: 7 }), statuses = [] } = {}) {
  const calls = []
  let n = 0
  http.mockImplementation(async (url, init = {}) => {
    const { pathname, search } = new URL(url)
    calls.push({ path: pathname + search, method: init.method ?? 'GET', body: init.body })
    if (pathname === '/api/plugins') return typeof plugins === 'function' ? plugins() : json(plugins)
    if (pathname === '/api/plugin-jobs') return submit(JSON.parse(init.body))
    if (pathname === '/api/plugin-jobs/status') {
      const next = statuses[Math.min(n++, statuses.length - 1)]
      if (next instanceof Error) throw next
      return next instanceof Response ? next : json(next)
    }
    return new Response('not found', { status: 404 })
  })
  return calls
}

// Each poll advances a fake clock by 2 s without waiting.
function clock() {
  let t = 0
  return { now: () => t, sleep: async (ms) => { t += ms } }
}

const run = (opts = {}) => fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: '/Books/File.acsm', ...clock(), ...opts })

beforeEach(() => {
  http.mockReset()
  runner.acquire.mockClear()
  runner.release.mockClear()
})

it('needs firmware 2.0.0 or later', () => {
  expect(supportsPluginJobs('1.6.5')).toBe(false)
  expect(supportsPluginJobs(undefined)).toBe(false)
  expect(supportsPluginJobs('2.0.0')).toBe(true)
  expect(supportsPluginJobs('v2.1.3-dev')).toBe(true)
})

it('skips older firmware without asking the reader', async () => {
  reader()
  expect(await run({ version: '1.6.5' })).toEqual({ skipped: NEEDS_FIRMWARE })
  expect(http).not.toHaveBeenCalled()
})

it('queues the fulfill job, keeps the runner open while it runs and returns the book', async () => {
  const calls = reader({ statuses: [{ state: 'pending' }, { state: 'running' }, { state: 'running' }, { state: 'done', result: { title: 'Gettysburg', dest: '/Books/Gettysburg.epub' } }] })
  const phases = []
  const outcome = await run({ onPhase: (p) => phases.push(p) })
  expect(outcome).toEqual({ title: 'Gettysburg', dest: '/Books/Gettysburg.epub' })
  expect(phases).toEqual(['waiting', 'fetching'])
  const submit = calls.find((c) => c.method === 'POST')
  expect(JSON.parse(submit.body)).toEqual({ plugin: 'protected-content', action: 'fulfill', args: { path: '/Books/File.acsm' } })
  expect(runner.acquire).toHaveBeenCalledWith('http://reader')
  expect(runner.release).toHaveBeenCalledTimes(1)
  expect(runner.release).toHaveBeenCalledWith('http://reader')
})

it('explains a missing plugin and plugins turned off', async () => {
  reader({ plugins: [] })
  expect(await run()).toEqual({ skipped: NEEDS_PLUGIN })
  reader({ plugins: () => new Response('no', { status: 404 }) })
  expect(await run()).toEqual({ skipped: NEEDS_PLUGIN })
  reader({ submit: () => json({ error: 'plugin system disabled' }, 403) })
  expect(await run()).toEqual({ skipped: NEEDS_PLUGINS_ENABLED })
  expect(runner.acquire).not.toHaveBeenCalled()
})

it('translates the not-signed-in error and closes the runner', async () => {
  reader({ statuses: [{ state: 'running' }, { state: 'error', result: { error: 'device not activated; open the plugin UI once to sign in' } }] })
  await expect(run()).rejects.toThrow(/isn't signed in/)
  expect(runner.release).toHaveBeenCalledTimes(1)
})

it('retries status while the reader is busy writing the book', async () => {
  reader({ statuses: [{ state: 'running' }, new TypeError('network'), json({ error: 'busy' }, 503), { state: 'done', result: { title: 'Book' } }] })
  expect(await run()).toEqual({ title: 'Book', dest: undefined })
})

it('gives up when the reader never starts the job', async () => {
  reader({ statuses: [{ state: 'pending' }] })
  await expect(run({ path: '/Books/Never.acsm' })).rejects.toThrow(/didn't start fetching/)
  // Protected Content may still be loading, so the runner stays up until the claim lease ends.
  await vi.waitFor(() => expect(runner.release).toHaveBeenCalledTimes(1))
  expect(http.mock.calls.filter(([url]) => url.endsWith('/status?id=7')).length).toBeGreaterThan(250)
})

it('resumes a timed-out job on retry instead of queueing another', async () => {
  let state = 'pending'
  const posts = []
  http.mockImplementation(async (url, init = {}) => {
    const { pathname } = new URL(url)
    if (pathname === '/api/plugins') return json(PLUGINS)
    if (pathname === '/api/plugin-jobs') return posts.push(init.body), json({ id: 9 })
    return json(state === 'done' ? { state, result: { title: 'Slow Book' } } : { state })
  })
  // The first wait gives up at the start deadline; its background watch then
  // holds (still polling the same job) until the test lets it go on.
  let t = 0, unblock
  const held = new Promise((r) => { unblock = r })
  const sleep = async (ms) => { t += ms; if (t > 50_000) await held }
  await expect(run({ path: '/Books/Slow.acsm', now: () => t, sleep })).rejects.toThrow(/didn't start fetching/)
  expect(hasOutstandingJob('http://reader', '/Books/Slow.acsm')).toBe(true)
  state = 'done'
  unblock()
  expect(await run({ path: '/Books/Slow.acsm' })).toEqual({ title: 'Slow Book', dest: undefined })
  expect(posts).toHaveLength(1)
  expect(hasOutstandingJob('http://reader', '/Books/Slow.acsm')).toBe(false)
})

it('starts the fetch window when the job starts, not while it waits to be claimed', async () => {
  // 40 s pending, then 5 min 40 s running: over 6 min in all, under 6 min running.
  reader({ statuses: [...Array(20).fill({ state: 'pending' }), ...Array(170).fill({ state: 'running' }), { state: 'done', result: { title: 'Long Book' } }] })
  expect(await run()).toEqual({ title: 'Long Book', dest: undefined })
})

it('reports a job the reader lost', async () => {
  reader({ statuses: [{ state: 'unknown' }] })
  await expect(run()).rejects.toThrow(/lost the fetch job/)
})

it('refuses args the firmware would reject', async () => {
  reader()
  await expect(run({ path: `/${'a'.repeat(200)}.acsm` })).rejects.toThrow(/too long/)
})
