import { http } from './api.js'
import { acquireRunner, releaseRunner } from './pluginRunner.js'

// Turns an .acsm already uploaded to the reader into a book, through the reader's
// Protected Content SD plugin (Plugin Hub: `protected-content`, firmware 2.0.0+).
//
// The plugin runs in a browser page served by the reader. It registers the job-queue 
// action `fulfill {path}`: it reads the .acsm through /download, fetches the book 
// with the account signed in from its own UI, writes the EPUB beside the .acsm, stores
// the book key, deletes the .acsm and returns {title, dest, bytes}. The book stays
// protected on the card and access to it will still expire if appropriate.
//
// Jobs run only while a page hosting the plugin is open, so the app runs the
// reader's plugin host itself (pluginRunner.js) while the job is outstanding.
// See the firmware's docs/sd-plugins.md, "Surface 2: the plugin job queue".

export const PLUGIN = 'protected-content'
export const ACTION = 'fulfill'
// The firmware rejects job args of 192+ bytes of JSON.
const ARGS_MAX_BYTES = 191
const POLL_MS = 2000
// The runner page needs a few claim cycles (2.5 s each) before a job starts.
const START_TIMEOUT_MS = 45_000
// Fulfillment streams the whole book from the provider onto the SD card.
const TIMEOUT_MS = 6 * 60_000
// After this the firmware lets another page reclaim a claimed job.
const LEASE_MS = 10 * 60_000

export const isAcsm = (name) => /\.acsm$/i.test(name)

// Firmware lists no plugins while Settings → Connectivity → Plugins is off, so an
// empty list can also mean an installed plugin that is disabled.
export const NEEDS_PLUGIN =
  "Saved the .acsm. To fetch the book, turn on Settings → Connectivity → Plugins on the reader, install Protected Content (Send → Plugins) and sign in to it once from the reader's web page."
export const NEEDS_PLUGINS_ENABLED =
  'Saved the .acsm. To fetch the book, turn on Settings → Connectivity → Plugins on the reader.'
export const NEEDS_FIRMWARE =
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

export function supportsPluginJobs(version) {
  const m = String(version ?? '').match(/(\d+)\.(\d+)\.(\d+)/)
  return !!m && Number(m[1]) >= 2
}

async function readError(res) {
  const text = (await res.text().catch(() => '')).trim()
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed?.error === 'string') return parsed.error
  } catch {
    // plain text
  }
  return text || `HTTP ${res.status}`
}

export async function listPlugins(base) {
  const res = await http(`${base}/api/plugins`, { signal: AbortSignal.timeout(8000) })
  if (res.status === 404) return [] // firmware without the plugin system
  if (!res.ok) throw new Error(`Couldn't list the reader's plugins: ${await readError(res)}`)
  const data = await res.json()
  return Array.isArray(data) ? data.filter((p) => typeof p?.name === 'string') : []
}

export const hasProtectedContent = (plugins) => plugins.some((p) => p.name.toLowerCase() === PLUGIN && p.hasPluginJs !== false)

export async function submitJob(base, args) {
  const res = await http(`${base}/api/plugin-jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plugin: PLUGIN, action: ACTION, args }),
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) throw new HttpError(`The reader refused the fetch job: ${await readError(res)}`, res.status)
  const { id } = await res.json()
  if (typeof id !== 'number' || id <= 0) throw new Error('The reader accepted the fetch job without an id.')
  return id
}

export async function jobStatus(base, id) {
  const res = await http(`${base}/api/plugin-jobs/status?id=${id}`, { signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw new HttpError(`Job status failed: ${await readError(res)}`, res.status)
  const data = await res.json()
  const state = ['pending', 'running', 'done', 'error', 'unknown'].includes(data?.state) ? data.state : 'unknown'
  return { state, result: data?.result && typeof data.result === 'object' ? data.result : null }
}

// Transport errors and 5xx are worth retrying: the reader can't answer while it
// streams the book to SD. 403 means plugins were switched off.
const transient = (e) => !(e instanceof HttpError) || e.status >= 500

const utf8Bytes = (text) => new TextEncoder().encode(text).length
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function pluginError(result) {
  const raw = typeof result?.error === 'string' ? result.error : 'Protected Content reported an error.'
  return /not activated|sign in/i.test(raw) ? NOT_SIGNED_IN : raw
}

// A stable identity for the reader: the address the user entered, not the IP it
// resolved to, which can change (DHCP, mDNS) while a job is outstanding.
export const readerKey = (host) =>
  String(host ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '') || 'crosspoint.local'

// Fetch jobs by reader (readerKey), .acsm path and owner (the queued import that
// submitted it): { id, owner, reader, path, final: null until the reader reports
// how it ended, then {state, result} }. Saved from submission on, so a timeout or a
// relaunch mid-fetch resumes the reader's job instead of queueing another, and a
// finished one is kept until its import is removed (forgetImport), so a retry after
// a failed removal doesn't fetch the book twice. Only the owning import may pick a
// job up: another import with the same file name may be a different token. A job
// still live when its import is removed stays as an orphan (owner null, `orphaned`
// set) until the reader ends it, and the next import of that .acsm on that reader
// adopts it: the job fetches whatever .acsm is at the path, which by then is that
// import's own. A submission the reader may have taken without the app learning its
// id (the response was lost, or the app was killed) is saved first as a marker with
// id null and `lostSubmit` set; the flag stays on the job that replaces it, since
// the lost job may fetch the book first.
const JOBS_KEY = 'crosspoint-acsm-jobs'
const UPLOADS_KEY = 'crosspoint-acsm-uploads'
const jobKey = (reader, path, owner) => `${reader}\n${path}\n${owner ?? ''}`
const sameOwner = (entry, owner) => (entry.owner ?? null) === (owner ?? null)
// An orphan the reader never reports on (it restarted while nothing watched) is
// dropped after a day, so it can't hold up a later import.
const ORPHAN_MS = 24 * 60 * 60_000

function load(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '{}')
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

function store(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // storage unavailable: jobs are still remembered until the app closes
  }
}

// Only jobs that may still finish or finished unread are worth keeping.
const jobs = new Map(
  Object.entries(load(JOBS_KEY)).filter(
    ([, e]) =>
      (Number.isInteger(e?.id) || (e?.id === null && e.lostSubmit)) &&
      (e.orphaned ? !e.final && Date.now() - e.orphaned < ORPHAN_MS : !e.final || e.final.state === 'done'),
  ),
)
const saveJobs = () => store(JOBS_KEY, Object.fromEntries(jobs))
function setJob(key, entry) {
  jobs.set(key, entry)
  saveJobs()
}
function dropJob(key, id) {
  if (id !== undefined && jobs.get(key)?.id !== id) return
  if (jobs.delete(key)) saveJobs()
}
const keyOf = (entry) => [...jobs].find(([, e]) => e === entry)?.[0]

// Where each queued .acsm import was uploaded, by import id, so a resend after a
// relaunch can find its job.
export const uploadedPath = (importId) => load(UPLOADS_KEY)[importId] ?? null
export function rememberUpload(importId, path) {
  store(UPLOADS_KEY, { ...load(UPLOADS_KEY), [importId]: path })
}
/** Drops everything remembered for a queued import that was sent or removed. */
export function forgetImport(importId) {
  const uploads = load(UPLOADS_KEY)
  if (importId in uploads) {
    delete uploads[importId]
    store(UPLOADS_KEY, uploads)
  }
  let changed = false
  for (const [key, entry] of [...jobs]) {
    if (!sameOwner(entry, importId)) continue
    jobs.delete(key)
    changed = true
    // Removing the import doesn't stop the reader's job: keep it until it ends.
    // (A lost submission has no id to watch or adopt.)
    if (entry.final === null && entry.id !== null && importId !== null) {
      entry.owner = null
      entry.orphaned = Date.now()
      jobs.set(jobKey(entry.reader, entry.path, null), entry)
    }
  }
  if (changed) saveJobs()
}

/**
 * Forgets every import not in `importIds` (the whole queue), as forgetImport would
 * have when it was removed: its live jobs become orphans, the rest are dropped.
 */
export function reconcileImports(importIds) {
  const present = new Set(importIds)
  const owners = new Set([...jobs.values()].map((e) => e.owner).filter((o) => o != null && !present.has(o)))
  for (const owner of Object.keys(load(UPLOADS_KEY))) if (!present.has(owner)) owners.add(owner)
  for (const owner of owners) forgetImport(owner)
}

/**
 * The reader (readerKey) of another reader's job for this import that may still
 * run or already fetched the book, or null. Sending the import to a different
 * reader then would fetch the same loan twice.
 */
export function jobElsewhere(reader, owner) {
  const entry = [...jobs.values()].find(
    (e) => e.owner != null && sameOwner(e, owner) && e.reader !== reader && (e.final === null || e.final.state === 'done'),
  )
  return entry?.reader ?? null
}

/** True while this import's fetch job for the .acsm may still finish, or finished unread. */
export function hasOutstandingJob(reader, path, owner = null) {
  const entry = jobs.get(jobKey(reader, path, owner))
  return !!entry && (entry.final === null || entry.final?.state === 'done')
}

// Another import's job for the same .acsm on the same reader that may still be running.
const liveJobOfAnother = (reader, path, owner) =>
  [...jobs.values()].some(
    (e) => e.reader === reader && e.path === path && !sameOwner(e, owner) && !e.orphaned && e.final === null,
  )

// A timed-out job may still be waiting for Protected Content to load (the host
// loads plugins one at a time, 30 s each) or be mid-fetch; closing its runner
// would strand or interrupt it. Keep the runner open while the reader reports the
// job pending or running, up to the claim lease, and keep how it ended so a
// retry picks that up instead of submitting a second job. A job still going when
// the watch ends stays outstanding: the reader may yet run it, so a retry resumes it.
// So does one the reader no longer knows: only a retry in the foreground can check
// whether its .acsm is gone. The entry may be orphaned or adopted while watched.
function watchInBackground(base, key, entry, { sleep, now }) {
  setJob(key, entry)
  const id = entry.id
  const settle = (final) => {
    const at = keyOf(entry)
    if (at === undefined) return
    if (entry.orphaned) dropJob(at, id)
    else {
      entry.final = final
      saveJobs()
    }
  }
  const until = now() + LEASE_MS
  ;(async () => {
    try {
      while (now() < until) {
        await sleep(POLL_MS)
        try {
          const status = await jobStatus(base, id)
          if (status.state === 'done' || status.state === 'error') {
            settle(status)
            return
          }
          if (status.state !== 'pending' && status.state !== 'running') return
        } catch (e) {
          if (!transient(e)) return
        }
      }
    } finally {
      releaseRunner(base)
    }
  })()
}

// Whether the .acsm is still on the reader. Unsure counts as yes: a duplicate job
// fails harmlessly.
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

/**
 * Asks the reader to fetch the book for the .acsm at `path` (an absolute SD path).
 * `reader` identifies the reader across address changes (readerKey of the host the
 * user entered); `base` is where to reach it now.
 * Resolves {title?, dest?} when the book is on the reader, or {skipped: guidance}
 * when this reader can't do it (old firmware, no plugin, plugins off). Throws when
 * the fetch fails.
 */
export async function fulfillAcsm({ base, reader = base, version, path, owner = null, onPhase = () => {}, onLog = () => {}, sleep = wait, now = Date.now }) {
  if (!supportsPluginJobs(version)) return { skipped: NEEDS_FIRMWARE }
  const args = { path }
  if (utf8Bytes(JSON.stringify(args)) > ARGS_MAX_BYTES) {
    throw new Error('The reader path is too long for Protected Content. Use a shorter folder or file name.')
  }
  const key = jobKey(reader, path, owner)
  // Whether an earlier submission for this import may have queued a job whose id
  // the app never got.
  let lostSubmit = !!jobs.get(key)?.lostSubmit
  const entry = (id, final = null) => ({ id, owner, reader, path, final, ...(lostSubmit && { lostSubmit }) })
  // A finished job is kept for its import until the import is removed; without an
  // import nothing would remove it.
  const finish = (id, result) => {
    if (owner === null) dropJob(key, id)
    else setJob(key, entry(id, { state: 'done', result }))
    return done(id, result, onLog)
  }
  let earlier = jobs.get(key)
  // A removed import's job for this .acsm that may still run: adopt it rather than
  // queue a second fetch of the same file.
  const orphan = jobs.get(jobKey(reader, path, null))
  if (!earlier && owner !== null && orphan?.orphaned && orphan.final === null) {
    // Only while no host has claimed it: the plugin hasn't touched its .acsm, so
    // the file at the path is still the one it will fetch. A running job may
    // already have deleted its .acsm and let this import's upload take the path,
    // so this import waits until it ends. A finished one fetched a file that is
    // gone, and its result isn't this import's.
    const { state } = await jobStatus(base, orphan.id)
    if (state === 'running') throw new Error(BUSY)
    if (state === 'pending') {
      jobs.delete(jobKey(reader, path, null))
      orphan.owner = owner
      delete orphan.orphaned
      setJob(key, orphan)
      earlier = orphan
    } else {
      dropJob(jobKey(reader, path, null), orphan.id)
    }
  }
  if (earlier?.final?.state === 'done') return finish(earlier.id, earlier.final.result)
  // Leaves this import's saved entry as it is until the marker below replaces it:
  // if a check fails first, a lost submission's mark must survive it.
  const submit = async () => {
    // Two queued copies of one .acsm share its path on the reader. While the other
    // copy's job may still run, a second job would fetch the same book twice.
    if (liveJobOfAnother(reader, path, owner)) throw new Error(BUSY)
    if (!hasProtectedContent(await listPlugins(base))) return { skipped: NEEDS_PLUGIN }
    // Marked before sending: if the reply never arrives, the reader may still have
    // queued the job, and a resend must not take that for a clean start.
    const before = lostSubmit
    lostSubmit = true
    setJob(key, entry(null))
    try {
      const queued = await submitJob(base, args)
      lostSubmit = before
      // Saved before waiting, so a relaunch mid-wait still finds this job.
      setJob(key, entry(queued))
      onLog(`Queued ${PLUGIN}/${ACTION} job ${queued} for ${path}`)
      return { id: queued }
    } catch (e) {
      // An HTTP error means the reader refused it: nothing was queued.
      if (e instanceof HttpError) {
        lostSubmit = before
        if (before) setJob(key, entry(null))
        else dropJob(key)
      }
      if (e.status === 403) return { skipped: NEEDS_PLUGINS_ENABLED }
      throw e
    }
  }
  let id
  // A job from before a timeout or a relaunch: the reader may still be running it.
  let resumed = !!earlier && !earlier.final && earlier.id !== null
  if (!resumed && lostSubmit && !(await onReader(base, path))) {
    // A job the app lost track of may have fetched the book (the plugin deletes the
    // .acsm once it is saved): nothing confirms it, so don't fetch again.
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
  let mayBeRunning = true
  try {
    let started = false
    let since = now()
    while (true) {
      await sleep(POLL_MS)
      let state, result
      try {
        ;({ state, result } = await jobStatus(base, id))
      } catch (e) {
        if (e.status === 403) throw new Error('Plugins were turned off on the reader.')
        if (!transient(e)) throw e
        if (now() - since > TIMEOUT_MS) throw new Error(TIMED_OUT)
        continue
      }
      const elapsed = now() - since
      if (state === 'pending') {
        if (elapsed > (started ? TIMEOUT_MS : START_TIMEOUT_MS)) throw new Error(started ? TIMED_OUT : NOT_STARTED)
      } else if (state === 'running') {
        if (!started) {
          started = true
          // The fetch window starts now: time spent pending doesn't count against it.
          since = now()
          onLog(`Job ${id} started on the reader`)
          onPhase('fetching')
        }
        if (now() - since > TIMEOUT_MS) throw new Error(TIMED_OUT)
      } else if (state === 'done') {
        mayBeRunning = false
        return finish(id, result)
      } else if (state === 'error') {
        mayBeRunning = false
        // A lost job may have fetched the book first, leaving this one without its .acsm.
        if (lostSubmit && !(await onReader(base, path))) {
          lostSubmit = false
          throw new Error(GONE)
        }
        throw new Error(pluginError(result))
      } else if (resumed && !started) {
        // The reader no longer knows the earlier job (its slot was recycled, or the
        // reader restarted). With the .acsm still there, queue anew. Without it the
        // book probably arrived (the plugin deletes the .acsm after saving it), but
        // nothing confirms that, so keep the import queued and say so.
        resumed = false
        if (!(await onReader(base, path))) {
          mayBeRunning = false
          onLog(`Job ${id} is gone and ${path} is no longer on the reader`)
          throw new Error(GONE)
        }
        // Until a new job is queued there is nothing to watch: if submitting
        // fails, the lost job must not be handed to the background watch.
        mayBeRunning = false
        const queued = await submit()
        if (queued.skipped) return queued
        id = queued.id
        mayBeRunning = true
        since = now()
      } else {
        // The firmware recycles finished slots and a restart drops every job, so a
        // vanished job proves nothing either way.
        mayBeRunning = false
        throw new Error(
          started
            ? "The reader finished the fetch job without a result the app could read. Check the reader's library before sending the .acsm again."
            : 'The reader lost the fetch job before it ran.',
        )
      }
    }
  } finally {
    if (mayBeRunning) watchInBackground(base, key, entry(id), { sleep, now })
    else {
      // Keep a finished job's result; drop one that failed or vanished, but keep
      // the mark of a lost submission that may still fetch the book.
      if (jobs.get(key)?.final?.state !== 'done') {
        if (lostSubmit) setJob(key, entry(null))
        else dropJob(key, id)
      }
      releaseRunner(base)
    }
  }
}
