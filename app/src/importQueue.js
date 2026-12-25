import { invoke } from '@tauri-apps/api/core'
import { ipcBytes } from './api.js'

export const listImports = () => invoke('list_imports')
export const removeImport = id => invoke('remove_import', { id })
// Files added in the app wait in the same queue, but are not incoming.
const own = new Set()
let adding = 0
export async function addImport(file) {
  adding++
  try {
    const entry = await invoke('add_import', await ipcBytes(file), { headers: { 'x-name': encodeURIComponent(file.name) } })
    own.add(entry.id)
    // Also when the app closes before the next check.
    try { localStorage.setItem(HANDLED, JSON.stringify([...handledImports(), entry.id])) } catch { /* may open again */ }
    return entry
  } finally { adding-- }
}
export async function readImport(entry) {
  const bytes = await invoke('read_import', { id: entry.id })
  return new File([bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes)], entry.name)
}

const QUEUED_CROSSPAPER = 'crosspoint-queued-crosspaper'
const paperKey = (session, name) => JSON.stringify([session.server, session.username, name])
const queuedPapers = () => {
  try { return JSON.parse(localStorage.getItem(QUEUED_CROSSPAPER)) ?? {} } catch { return {} }
}
const saveQueuedPapers = papers => {
  try { localStorage.setItem(QUEUED_CROSSPAPER, JSON.stringify(papers)) } catch { /* queue remains available for manual Send */ }
}

export function trackQueuedCrossPaper(session, name, id) {
  const papers = queuedPapers()
  const key = paperKey(session, name)
  papers[key] = [...new Set([...(papers[key] ?? []), id])]
  saveQueuedPapers(papers)
}

export async function clearQueuedCrossPaper(session, name) {
  const papers = queuedPapers()
  const key = paperKey(session, name)
  const ids = papers[key] ?? []
  if (!ids.length) return 0
  const entries = new Map((await listImports()).map(entry => [entry.id, entry.name]))
  const remaining = []
  let removed = 0, failure
  for (const id of ids) {
    if (entries.get(id) !== name) continue
    try { await removeImport(id); removed++ } catch (error) { remaining.push(id); failure ??= error }
  }
  const latest = queuedPapers()
  const processed = new Set(ids)
  const next = [...(latest[key] ?? []).filter(id => !processed.has(id)), ...remaining]
  if (next.length) latest[key] = next
  else delete latest[key]
  saveQueuedPapers(latest)
  if (removed) window.dispatchEvent(new Event('crosspoint-imports-changed'))
  if (failure) throw failure
  return removed
}

// The EPUB, when it came in alone.
export const newEpub = (entries) => (entries.length === 1 && /\.epub$/i.test(entries[0].name) ? entries[0] : null)

// Seen ids are kept across launches: a file still waiting is not incoming again when the app
// starts, but one opened from Files is, also when that starts the app.
const HANDLED = 'crosspoint-handled-imports'
const handledImports = () => {
  try { return new Set(JSON.parse(localStorage.getItem(HANDLED)) ?? []) } catch { return new Set() }
}

// One observer lives above the tabs. Native producers need no WebView to be
// running; startup and foreground checks discover their durable files as well.
export function watchImports(onIncoming, onError) {
  let live = true, busy = false, seen = handledImports()
  const check = async () => {
    if (!live || busy || adding || document.visibilityState === 'hidden') return
    busy = true
    try {
      const entries = await listImports()
      if (!live || adding) return // the list may hold a file whose id is not known yet
      const added = entries.filter(e => !seen.has(e.id))
      const incoming = added.filter(e => !own.has(e.id))
      const changed = added.length > 0 || entries.length !== seen.size
      seen = new Set(entries.map(e => e.id))
      if (changed) {
        try { localStorage.setItem(HANDLED, JSON.stringify([...seen])) } catch { /* may open again */ }
        window.dispatchEvent(new Event('crosspoint-imports-changed'))
      }
      if (incoming.length) onIncoming(incoming)
    } catch (error) { if (live) onError(error) }
    finally { busy = false }
  }
  const timer = setInterval(check, 1500)
  window.addEventListener('focus', check)
  document.addEventListener('visibilitychange', check)
  check()
  return () => {
    live = false
    clearInterval(timer)
    window.removeEventListener('focus', check)
    document.removeEventListener('visibilitychange', check)
  }
}
