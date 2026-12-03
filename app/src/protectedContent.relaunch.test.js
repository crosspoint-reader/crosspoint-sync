// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'

const runner = vi.hoisted(() => ({ acquire: vi.fn(), release: vi.fn() }))
vi.mock('./api.js', () => ({ http: vi.fn() }))
vi.mock('./pluginRunner.js', () => ({ acquireRunner: runner.acquire, releaseRunner: runner.release }))
import { http } from './api.js'

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const PATH = '/Books/File.acsm'
// A saved job as protectedContent.js stores it: keyed by reader, path and owning import.
const job = (id, { owner = null, final = null, reader = 'http://reader' } = {}) => ({
  [`${reader}\n${PATH}\n${owner ?? ''}`]: { id, owner, reader, path: PATH, final },
})
const save = (...entries) => localStorage.setItem('crosspoint-acsm-jobs', JSON.stringify(Object.assign({}, ...entries)))
const saved = () => JSON.parse(localStorage.getItem('crosspoint-acsm-jobs') ?? '{}')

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
  save(job(4))
  const posts = reader({ status: { state: 'done', result: { title: 'Slow Book' } } })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  expect(await run(fulfillAcsm)).toEqual({ title: 'Slow Book', dest: undefined })
  expect(posts).toHaveLength(0)
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm')).toBe(false)
  expect(saved()).toEqual({})
})

it("doesn't report a forgotten job whose .acsm is gone as fetched", async () => {
  save(job(4))
  const posts = reader({ status: { state: 'unknown' }, acsm: false })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  // Nothing confirms the book arrived, so the caller keeps the import queued.
  await expect(run(fulfillAcsm)).rejects.toThrow(/can't tell whether the book arrived/)
  expect(posts).toHaveLength(0)
  // The next send uploads the .acsm again rather than resuming the lost job.
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm')).toBe(false)
})

it('keeps track of a job when the reader comes back at a new address', async () => {
  save(job(4, { owner: 'import-1', reader: 'crosspoint.local' }))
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
  save(job(4))
  const posts = reader({ status: { state: 'unknown' } })
  const { fulfillAcsm } = await relaunched()
  expect(await run(fulfillAcsm)).toEqual({ title: 'New job', dest: undefined })
  expect(posts).toHaveLength(1)
})

it("stops tracking a lost job when queueing its replacement fails", async () => {
  save(job(4))
  const posts = reader({ status: { state: 'unknown' }, plugins: false })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  await expect(run(fulfillAcsm)).rejects.toThrow(/Couldn't list the reader's plugins/)
  expect(posts).toHaveLength(0)
  // No background watch re-saves job 4, and the runner closes at once.
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm')).toBe(false)
  expect(saved()).toEqual({})
  expect(runner.release).toHaveBeenCalledTimes(1)
})

it('drops saved jobs that ended in an error', async () => {
  save(job(4, { final: { state: 'error', result: null } }))
  const { hasOutstandingJob } = await relaunched()
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm')).toBe(false)
})

it('saves a job as soon as the reader accepts it, so a relaunch mid-wait finds it', async () => {
  reader({ status: { state: 'pending' }, next: { state: 'pending' } })
  const { fulfillAcsm } = await relaunched()
  // The app is closed during the wait: the poll never comes back.
  fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: '/Books/File.acsm', owner: 'import-1', sleep: () => new Promise(() => {}) })
  await vi.waitFor(() => expect(saved()).toEqual(job(5, { owner: 'import-1' })))
  const after = await relaunched()
  expect(after.hasOutstandingJob('http://reader', '/Books/File.acsm', 'import-1')).toBe(true)
})

it("doesn't hand another import's finished job to a new file with the same name", async () => {
  save(job(4, { owner: 'old', final: { state: 'done', result: { title: 'Old file' } } }))
  const posts = reader({ status: { state: 'done', result: { title: 'Old file' } } })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm', 'new')).toBe(false)
  let t = 0
  const outcome = await fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: '/Books/File.acsm', owner: 'new', now: () => t, sleep: async (ms) => { t += ms } })
  expect(outcome).toEqual({ title: 'New job', dest: undefined })
  expect(posts).toHaveLength(1)
})

it("forgets a removed import's job", async () => {
  save(job(4, { owner: 'gone', final: { state: 'done', result: {} } }))
  const { forgetImport, hasOutstandingJob } = await relaunched()
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm', 'gone')).toBe(true)
  forgetImport('gone')
  expect(hasOutstandingJob('http://reader', '/Books/File.acsm', 'gone')).toBe(false)
  expect(saved()).toEqual({})
})

it('waits for another queued copy of the same .acsm instead of fetching it twice', async () => {
  // Import "a" timed out while its job was still on the reader; "b" is a byte-identical copy.
  save(job(4, { owner: 'a' }))
  const posts = reader({ status: { state: 'pending' } })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  let t = 0
  await expect(
    fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: PATH, owner: 'b', now: () => t, sleep: async (ms) => { t += ms } }),
  ).rejects.toThrow(/Another queued copy/)
  expect(posts).toHaveLength(0)
  expect(hasOutstandingJob('http://reader', PATH, 'a')).toBe(true)
  expect(saved()).toEqual(job(4, { owner: 'a' }))
})

it('keeps a job outstanding when the background watch ends before the reader does', async () => {
  reader({ status: { state: 'pending' }, next: { state: 'pending' } })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  let t = 0
  await expect(
    fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: PATH, owner: 'import-1', now: () => t, sleep: async (ms) => { t += ms } }),
  ).rejects.toThrow(/didn't start/)
  // The watch gives up after the claim lease with the job still pending.
  await vi.waitFor(() => expect(runner.release).toHaveBeenCalledTimes(1))
  expect(hasOutstandingJob('http://reader', PATH, 'import-1')).toBe(true)
  expect(saved()).toEqual(job(5, { owner: 'import-1' }))
})

it("keeps a finished job's result until its import is removed", async () => {
  const posts = reader({ status: { state: 'pending' } })
  const { fulfillAcsm, forgetImport, hasOutstandingJob } = await relaunched()
  const send = () => {
    let t = 0
    return fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: PATH, owner: 'import-1', now: () => t, sleep: async (ms) => { t += ms } })
  }
  expect(await send()).toEqual({ title: 'New job', dest: undefined })
  expect(saved()).toEqual(job(5, { owner: 'import-1', final: { state: 'done', result: { title: 'New job' } } }))
  // Removing the import failed, so it is sent again: the result is reused, not fetched twice.
  expect(hasOutstandingJob('http://reader', PATH, 'import-1')).toBe(true)
  expect(await send()).toEqual({ title: 'New job', dest: undefined })
  expect(posts).toHaveLength(1)
  forgetImport('import-1')
  expect(saved()).toEqual({})
})

// A reader whose job 4 reports whatever `state.now` holds, with a clock that
// advances 2 s a poll; the foreground gives up at the start deadline and leaves
// job 4 to the background watch.
function controlled() {
  const state = { now: { state: 'pending' }, acsm: true }
  const posts = []
  http.mockImplementation(async (url, init = {}) => {
    const { pathname } = new URL(url)
    if (pathname === '/api/plugins') return json([{ name: 'protected-content' }])
    if (pathname === '/api/plugin-jobs') return posts.push(init.body), json({ id: posts.length === 1 ? 4 : 5 })
    if (pathname === '/api/plugin-jobs/status') return json(typeof state.now === 'function' ? state.now() : state.now)
    if (pathname === '/download') return state.acsm ? new Response('<fulfillmentToken/>') : new Response('missing', { status: 404 })
    return new Response('not found', { status: 404 })
  })
  let t = 0
  const clock = { now: () => t, sleep: async (ms) => { t += ms; await Promise.resolve() } }
  return { state, posts, clock }
}

it('keeps a job the background watch sees vanish, so a retry checks for its .acsm', async () => {
  const { state, posts, clock } = controlled()
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  const send = () => fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: PATH, owner: 'a', ...clock })
  await expect(send()).rejects.toThrow(/didn't start/)
  // The reader restarts; then the book turns out to have arrived (the .acsm is gone).
  state.now = { state: 'unknown' }
  await vi.waitFor(() => expect(runner.release).toHaveBeenCalledTimes(1))
  expect(hasOutstandingJob('http://reader', PATH, 'a')).toBe(true)
  state.acsm = false
  await expect(send()).rejects.toThrow(/can no longer check/)
  expect(posts).toHaveLength(1)
})

it('lets the next import of that .acsm adopt the job of a removed import', async () => {
  const { state, posts, clock } = controlled()
  const { fulfillAcsm, forgetImport } = await relaunched()
  const send = (owner) => fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: PATH, owner, ...clock })
  await expect(send('a')).rejects.toThrow(/didn't start/)
  forgetImport('a')
  expect(Object.values(saved())).toEqual([expect.objectContaining({ id: 4, owner: null, orphaned: expect.any(Number) })])
  // Still waiting for a host when the new import is sent; done once it has taken the job over.
  const adopted = () => Object.values(saved()).some((e) => e.owner === 'b')
  state.now = () => (adopted() ? { state: 'done', result: { title: 'Book' } } : { state: 'pending' })
  expect(await send('b')).toEqual({ title: 'Book', dest: undefined })
  expect(posts).toHaveLength(1)
})

it("makes the next import wait while a removed import's job is running", async () => {
  const { state, posts, clock } = controlled()
  const { fulfillAcsm, forgetImport } = await relaunched()
  const send = (owner) => fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: PATH, owner, ...clock })
  await expect(send('a')).rejects.toThrow(/didn't start/)
  forgetImport('a')
  // The plugin may already have deleted a's .acsm, and b's upload taken its place.
  state.now = { state: 'running' }
  await expect(send('b')).rejects.toThrow(/still being fetched/)
  expect(posts).toHaveLength(1)
  expect(Object.values(saved())).toEqual([expect.objectContaining({ id: 4, owner: null, orphaned: expect.any(Number) })])
  // Once it ends, b gets a job of its own.
  state.now = { state: 'done', result: { title: 'Book' } }
  await send('b')
  expect(posts).toHaveLength(2)
})

it("doesn't hand a removed import's finished job to the next import", async () => {
  const { state, posts, clock } = controlled()
  const { fulfillAcsm, forgetImport } = await relaunched()
  const send = (owner) => fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: PATH, owner, ...clock })
  await expect(send('a')).rejects.toThrow(/didn't start/)
  forgetImport('a')
  // The old job finished while nothing saved it, and a new .acsm was uploaded.
  state.now = { state: 'done', result: { title: 'Old book' } }
  await send('b')
  expect(posts).toHaveLength(2)
  expect(Object.values(saved())).toEqual([expect.objectContaining({ id: 5, owner: 'b' })])
})

it('drops a removed import\'s job once the reader finishes it', async () => {
  const { state, clock } = controlled()
  const { fulfillAcsm, forgetImport } = await relaunched()
  await expect(fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: PATH, owner: 'a', ...clock })).rejects.toThrow(/didn't start/)
  forgetImport('a')
  state.now = { state: 'done', result: { title: 'Book' } }
  await vi.waitFor(() => expect(runner.release).toHaveBeenCalledTimes(1))
  expect(saved()).toEqual({})
})

it("drops a removed import's job the reader never reported on after a day", async () => {
  const orphan = (age) => ({ [`http://reader\n${PATH}\n`]: { id: 4, owner: null, reader: 'http://reader', path: PATH, final: null, orphaned: Date.now() - age } })
  save(orphan(60_000))
  expect((await relaunched()).hasOutstandingJob('http://reader', PATH)).toBe(true)
  save(orphan(25 * 60 * 60_000))
  expect((await relaunched()).hasOutstandingJob('http://reader', PATH)).toBe(false)
})

it("finds an import's job on another reader", async () => {
  save(job(4, { owner: 'a', reader: 'reader-a' }), job(6, { owner: 'b', reader: 'reader-a', final: { state: 'error' } }))
  const { jobElsewhere } = await relaunched()
  expect(jobElsewhere('reader-b', 'a')).toBe('reader-a')
  expect(jobElsewhere('reader-a', 'a')).toBeNull()
  expect(jobElsewhere('reader-b', 'b')).toBeNull()
  expect(jobElsewhere('reader-b', null)).toBeNull()
})

// A reader that may take the job POST without the app getting its reply.
function lossy({ acsm = true, next = { state: 'done', result: { title: 'Book' } } } = {}) {
  const reader = { posts: 0, lose: true, acsm, next }
  http.mockImplementation(async (url) => {
    const { pathname } = new URL(url)
    if (pathname === '/api/plugins') return json([{ name: 'protected-content' }])
    if (pathname === '/api/plugin-jobs') {
      reader.posts += 1
      if (reader.lose) throw new TypeError('The network connection was lost.')
      return json({ id: 5 })
    }
    if (pathname === '/api/plugin-jobs/status') return json(reader.next)
    if (pathname === '/download') return reader.acsm ? new Response('<fulfillmentToken/>') : new Response('missing', { status: 404 })
    return new Response('not found', { status: 404 })
  })
  return reader
}
const send = (fulfillAcsm) => fulfillAcsm({ base: 'http://reader', version: '2.0.0', path: PATH, owner: 'a', now: () => 0, sleep: async () => {} })

it('remembers a submission whose reply was lost, and checks the card before sending another', async () => {
  const reader = lossy()
  const first = await relaunched()
  await expect(send(first.fulfillAcsm)).rejects.toThrow(/connection was lost/)
  expect(Object.values(saved())).toEqual([expect.objectContaining({ id: null, owner: 'a', lostSubmit: true })])

  // After a relaunch the resend finds the mark; the lost job took the .acsm.
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  expect(hasOutstandingJob('http://reader', PATH, 'a')).toBe(true)
  reader.acsm = false
  await expect(send(fulfillAcsm)).rejects.toThrow(/can no longer check/)
  expect(reader.posts).toBe(1)
  expect(saved()).toEqual({})
})

it('sends a replacement for a lost submission while the .acsm is still there', async () => {
  const reader = lossy()
  const { fulfillAcsm } = await relaunched()
  await expect(send(fulfillAcsm)).rejects.toThrow(/connection was lost/)
  reader.lose = false
  expect(await send(fulfillAcsm)).toEqual({ title: 'Book', dest: undefined })
  expect(reader.posts).toBe(2)
})

it("reports a replacement that fails because the lost job took the .acsm as unconfirmed", async () => {
  const reader = lossy({ next: { state: 'error', result: { error: 'no such file' } } })
  const { fulfillAcsm } = await relaunched()
  await expect(send(fulfillAcsm)).rejects.toThrow(/connection was lost/)
  reader.lose = false
  // Sent while the .acsm was there; the lost job then ran first and removed it.
  let checks = 0
  const download = http.getMockImplementation()
  http.mockImplementation(async (url, init) =>
    new URL(url).pathname === '/download' && checks++ > 0 ? new Response('missing', { status: 404 }) : download(url, init))
  await expect(send(fulfillAcsm)).rejects.toThrow(/can no longer check/)
  expect(reader.posts).toBe(2)
})

it('keeps the mark of a lost submission when its replacement fails for another reason', async () => {
  const reader = lossy({ next: { state: 'error', result: { error: 'device not activated' } } })
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  await expect(send(fulfillAcsm)).rejects.toThrow(/connection was lost/)
  reader.lose = false
  await expect(send(fulfillAcsm)).rejects.toThrow(/isn't signed in/)
  expect(hasOutstandingJob('http://reader', PATH, 'a')).toBe(true)
  expect(Object.values(saved())).toEqual([expect.objectContaining({ id: null, lostSubmit: true })])
})

it('keeps the mark of a lost submission when the plugin check fails before the resend', async () => {
  const reader = lossy()
  const { fulfillAcsm, hasOutstandingJob } = await relaunched()
  await expect(send(fulfillAcsm)).rejects.toThrow(/connection was lost/)
  const lossyReader = http.getMockImplementation()
  http.mockImplementation(async (url, init) =>
    new URL(url).pathname === '/api/plugins' ? json({ error: 'busy' }, 503) : lossyReader(url, init))
  await expect(send(fulfillAcsm)).rejects.toThrow(/plugins/)
  expect(hasOutstandingJob('http://reader', PATH, 'a')).toBe(true)
  expect(Object.values(saved())).toEqual([expect.objectContaining({ id: null, lostSubmit: true })])
  expect(reader.posts).toBe(1)
})

it("doesn't mark a submission the reader refused", async () => {
  http.mockImplementation(async (url) => {
    const { pathname } = new URL(url)
    if (pathname === '/api/plugins') return json([{ name: 'protected-content' }])
    return json({ error: 'job queue full' }, 503)
  })
  const { fulfillAcsm } = await relaunched()
  await expect(send(fulfillAcsm)).rejects.toThrow(/job queue full/)
  expect(saved()).toEqual({})
})

it('releases the jobs of imports removed without forgetImport', async () => {
  // The app closed between removing import a and forgetting it.
  save(job(4, { owner: 'a' }), job(6, { owner: 'gone', final: { state: 'done', result: {} } }), job(8, { owner: 'kept' }))
  localStorage.setItem('crosspoint-acsm-uploads', JSON.stringify({ a: PATH, kept: PATH }))
  const { reconcileImports, uploadedPath } = await relaunched()
  reconcileImports(['kept', 'other'])
  const entries = Object.values(saved()).sort((x, y) => x.id - y.id)
  expect(entries).toEqual([
    expect.objectContaining({ id: 4, owner: null, orphaned: expect.any(Number) }),
    expect.objectContaining({ id: 8, owner: 'kept' }),
  ])
  expect(uploadedPath('a')).toBeNull()
  expect(uploadedPath('kept')).toBe(PATH)
})
