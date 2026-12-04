import { http } from './api.js'
import { acquireRunner, releaseRunner } from './pluginRunner.js'

const PLUGIN = 'protected-content'
const ARGS_MAX_BYTES = 191 // Firmware reserves 192 bytes including the terminator.
const POLL_MS = 2000
const START_TIMEOUT_MS = 45_000
const TIMEOUT_MS = 6 * 60_000
const LEASE_MS = 10 * 60_000

const NEEDS_PLUGIN =
  "Saved the .acsm. To fetch the book, turn on Settings → Connectivity → Plugins on the reader, install Protected Content (Send → Plugins) and sign in to it once from the reader's web page."
const NEEDS_PLUGINS_ENABLED =
  'Saved the .acsm. To fetch the book, turn on Settings → Connectivity → Plugins on the reader.'
const NEEDS_FIRMWARE =
  'Saved the .acsm. Reader firmware 2.0.0 or later with the Protected Content plugin can fetch the book.'
const NOT_SIGNED_IN =
  "Protected Content isn't signed in. Open the reader's web page in a browser, sign in on the Protected Content card, then send the .acsm again."
const GONE =
  "The app can no longer check on an earlier fetch job, and the .acsm is gone from the card, so it can't tell whether the book arrived. If it isn't in the reader's library, send again to upload the .acsm and fetch it again; otherwise remove it from this list."
const TIMED_OUT = 'Timed out waiting for the reader to fetch the book. It may still finish: send again to check on it.'
const BUSY =
  'Another queued copy of this .acsm is still being fetched. Send this one again once that copy finishes.'
const NOT_STARTED = "The reader didn't start fetching the book. Check that Protected Content loads on the reader's web page."

class HttpError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

function supportsPluginJobs(version) {
  const m = String(version ?? '').match(/(\d+)\.(\d+)\.(\d+)/)
  return !!m && Number(m[1]) >= 2
}

async function readError(res) {
  const text = (await res.text().catch(() => '')).trim()
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed?.error === 'string') return parsed.error
  } catch {
    // Older readers return plain text.
  }
  return text || `HTTP ${res.status}`
}

async function hasProtectedContent(base) {
  const res = await http(`${base}/api/plugins`, { signal: AbortSignal.timeout(8000) })
  if (res.status === 404) return false // firmware without the plugin system
  if (!res.ok) throw new Error(`Couldn't list the reader's plugins: ${await readError(res)}`)
  const data = await res.json()
  return Array.isArray(data) && data.some(p => typeof p?.name === 'string' && p.name.toLowerCase() === PLUGIN && p.hasPluginJs !== false)
}

async function submitJob(base, args) {
  const res = await http(`${base}/api/plugin-jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plugin: PLUGIN, action: 'fulfill', args }),
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) throw new HttpError(`The reader refused the fetch job: ${await readError(res)}`, res.status)
  const { id } = await res.json()
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('The reader accepted the fetch job without an id.')
  return id
}

async function jobStatus(base, id) {
  const res = await http(`${base}/api/plugin-jobs/status?id=${id}`, { signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw new HttpError(`Job status failed: ${await readError(res)}`, res.status)
  const data = await res.json()
  const state = ['pending', 'running', 'done', 'error', 'unknown'].includes(data?.state) ? data.state : 'unknown'
  return { state, result: data?.result && typeof data.result === 'object' ? data.result : null }
}

const transient = (e) => !(e instanceof HttpError) || e.status >= 500

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function pluginError(result) {
  const raw = typeof result?.error === 'string' ? result.error : 'Protected Content reported an error.'
  return /not activated|sign in/i.test(raw) ? NOT_SIGNED_IN : raw
}

export const readerKey = (host) =>
  String(host ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '') || 'crosspoint.local'

const JOBS_KEY = 'crosspoint-acsm-jobs'
export const destinationKey = (reader, path) => `${reader}\n${path.normalize('NFC').toLowerCase()}`
const jobKey = (reader, path, owner) => `${destinationKey(reader, path)}\n${owner ?? ''}`
const ORPHAN_MS = 24 * 60 * 60_000
const orphanExpiry = job => job.orphaned + (job.id === null ? LEASE_MS : ORPHAN_MS)

function loadJobs() {
  try {
    const saved = JSON.parse(localStorage.getItem(JOBS_KEY)) ?? {}
    return new Map(Object.values(saved).filter(job =>
      typeof job?.path === 'string' &&
      (Number.isInteger(job?.id) || (job?.id === null && job.lostSubmit)) &&
      (job.orphaned ? !job.final && Date.now() < orphanExpiry(job) : !job.final || ['done', 'error'].includes(job.final.state))
    ).map(job => [jobKey(job.reader, job.path, job.owner), job]))
  } catch {
    return new Map()
  }
}

// Keep completed results until the native import is removed, even across a restart.
const jobs = loadJobs()
function saveJobs() {
  try {
    localStorage.setItem(JOBS_KEY, JSON.stringify(Object.fromEntries(jobs)))
  } catch {
    // Jobs can still resume in this session if storage is unavailable.
  }
}
function setJob(key, entry) {
  jobs.set(key, entry)
  saveJobs()
}
function dropJob(key, id) {
  if (id !== undefined && jobs.get(key)?.id !== id) return
  if (jobs.delete(key)) saveJobs()
}
export function forgetImport(importId) {
  for (const [key, entry] of jobs) {
    if (entry.owner !== importId) continue
    jobs.delete(key)
    if (entry.final === null && importId != null) {
      entry.owner = null
      entry.orphaned = Date.now()
      jobs.set(jobKey(entry.reader, entry.path, null), entry)
    }
    saveJobs()
  }
}

export function reconcileImports(importIds) {
  const present = new Set(importIds)
  for (const job of jobs.values()) {
    if (job.owner != null && !String(job.owner).startsWith('download:') && !present.has(job.owner)) forgetImport(job.owner)
  }
}

export function previousJob(owner) {
  return [...jobs.values()].find(job => job.owner === owner)
}

const liveJobOfAnother = (reader, path, owner) =>
  [...jobs.values()].some(
    (e) => destinationKey(e.reader, e.path) === destinationKey(reader, path) && e.owner !== owner && !e.orphaned && e.final === null,
  )

// A foreground timeout leaves the host running for the remainder of a claim lease.
async function watchInBackground(base, entry, sleep, now) {
  try {
    const until = now() + LEASE_MS
    while (now() < until) {
      await sleep(POLL_MS)
      try {
        const status = await jobStatus(base, entry.id)
        if (status.state === 'pending' || status.state === 'running') continue
        const key = jobKey(entry.reader, entry.path, entry.owner)
        if (status.state !== 'unknown' && jobs.get(key) === entry) {
          if (entry.orphaned) dropJob(key)
          else setJob(key, { ...entry, final: status })
        }
        break
      } catch (e) {
        if (!transient(e)) break
      }
    }
  } finally {
    releaseRunner(base)
  }
}

async function onReader(base, path) {
  try {
    const res = await http(`${base}/download?path=${encodeURIComponent(path)}`, { signal: AbortSignal.timeout(8000) })
    return res.status !== 404
  } catch {
    return true
  }
}

function done(id, result, onLog) {
  const title = typeof result?.title === 'string' ? result.title : undefined
  const dest = typeof result?.dest === 'string' ? result.dest : undefined
  onLog(`Job ${id} done: ${dest ?? 'no destination reported'}`)
  return { title, dest }
}

export async function fulfillAcsm({ base, reader = base, version, path, owner = null, fingerprint, onPhase = () => {}, onLog = () => {}, sleep = wait, now = Date.now }) {
  if (!supportsPluginJobs(version)) return { skipped: NEEDS_FIRMWARE }
  const args = { path }
  if (new TextEncoder().encode(JSON.stringify(args)).length > ARGS_MAX_BYTES) {
    throw new Error('The reader path is too long for Protected Content. Use a shorter folder or file name.')
  }
  const key = jobKey(reader, path, owner)
  let earlier = jobs.get(key)
  let lostSubmit = !!earlier?.lostSubmit
  const entry = (id, final = null) => ({ id, owner, reader, path, final, fingerprint, ...(lostSubmit && { lostSubmit }) })
  const finish = (id, result) => {
    if (owner === null) dropJob(key, id)
    else setJob(key, entry(id, { state: 'done', result }))
    return done(id, result, onLog)
  }
  // Only an unclaimed job can safely transfer to another import of the same path.
  const orphanKey = jobKey(reader, path, null)
  const orphan = jobs.get(orphanKey)
  if ((!earlier || earlier.final?.state === 'error') && owner !== null && orphan?.orphaned) {
    if (Date.now() >= orphanExpiry(orphan)) {
      dropJob(orphanKey)
    } else if (orphan.id === null) {
      throw new Error('An earlier fetch may still be queued for this file. Check the reader and retry in a few minutes.')
    } else {
      const { state } = await jobStatus(base, orphan.id)
      if (state === 'running') throw new Error(BUSY)
      if (state === 'pending') {
        jobs.delete(orphanKey)
        orphan.owner = owner
        delete orphan.orphaned
        orphan.fingerprint = fingerprint
        setJob(key, orphan)
        earlier = orphan
        lostSubmit = !!orphan.lostSubmit
      } else {
        dropJob(orphanKey, orphan.id)
      }
    }
  }
  if (earlier?.final?.state === 'done') return done(earlier.id, earlier.final.result, onLog)
  const submit = async () => {
    if (liveJobOfAnother(reader, path, owner)) throw new Error(BUSY)
    if (!(await hasProtectedContent(base))) return { skipped: NEEDS_PLUGIN }
    // The reader may accept the POST even if its reply never reaches the app.
    setJob(key, { ...entry(null), lostSubmit: true })
    try {
      const queued = await submitJob(base, args)
      setJob(key, entry(queued))
      onLog(`Queued ${PLUGIN}/fulfill job ${queued} for ${path}`)
      return { id: queued }
    } catch (e) {
      if (e instanceof HttpError && !lostSubmit) {
        if (earlier?.final?.state === 'error') setJob(key, earlier)
        else dropJob(key)
      }
      if (e.status === 403) return { skipped: NEEDS_PLUGINS_ENABLED }
      throw e
    }
  }
  let id
  let resumed = !!earlier && !earlier.final && earlier.id !== null
  if (!resumed && lostSubmit && !(await onReader(base, path))) {
    dropJob(key)
    throw new Error(GONE)
  }
  if (resumed) {
    id = earlier.id
    onLog(`Resuming job ${id} for ${path}`)
  } else {
    const queued = await submit()
    if (queued.skipped) return queued
    id = queued.id
  }
  onPhase('waiting')

  acquireRunner(base)
  let activeJob = jobs.get(key)
  try {
    let started = false
    let since = now()
    while (true) {
      await sleep(POLL_MS)
      let status
      try {
        status = await jobStatus(base, id)
      } catch (e) {
        if (e.status === 403) throw new Error('Plugins were turned off on the reader.')
        if (!transient(e)) throw e
        if (now() - since > TIMEOUT_MS) throw new Error(TIMED_OUT)
        continue
      }
      const { state, result } = status
      if (state === 'pending') {
        if (now() - since > (started ? TIMEOUT_MS : START_TIMEOUT_MS)) throw new Error(started ? TIMED_OUT : NOT_STARTED)
      } else if (state === 'running') {
        if (!started) {
          started = true
          since = now()
          onLog(`Job ${id} started on the reader`)
          onPhase('fetching')
        }
        if (now() - since > TIMEOUT_MS) throw new Error(TIMED_OUT)
      } else if (state === 'done') {
        activeJob = null
        return finish(id, result)
      } else if (state === 'error') {
        activeJob = null
        if (lostSubmit && !(await onReader(base, path))) {
          lostSubmit = false
          throw new Error(GONE)
        }
        if (!lostSubmit && owner !== null) setJob(key, entry(id, status))
        throw new Error(pluginError(result))
      } else if (resumed && !started) {
        resumed = false
        activeJob = null
        if (!(await onReader(base, path))) {
          onLog(`Job ${id} is gone and ${path} is no longer on the reader`)
          throw new Error(GONE)
        }
        const queued = await submit()
        if (queued.skipped) return queued
        id = queued.id
        activeJob = jobs.get(key)
        since = now()
      } else {
        activeJob = null
        throw new Error(
          started
            ? "The reader finished the fetch job without a result the app could read. Check the reader's library before sending the .acsm again."
            : 'The reader lost the fetch job before it ran.',
        )
      }
    }
  } finally {
    if (activeJob) void watchInBackground(base, activeJob, sleep, now)
    else {
      const saved = jobs.get(key)
      if (saved?.id === id && !saved.final) {
        if (lostSubmit) setJob(key, entry(null))
        else dropJob(key, id)
      }
      releaseRunner(base)
    }
  }
}
