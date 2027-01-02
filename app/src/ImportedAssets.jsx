import { useEffect, useState } from 'react'
import { listImports, readImport, removeImport } from './importQueue.js'
import { isApp } from './api.js'
import { importKind } from './importTypes.js'
import { X } from 'lucide-react'
import { notify } from './ui.jsx'
import { t } from './i18n.js'

// Shared between mounted editors, so navigating away cannot start a second
// upload of the same file. Native copies remain authoritative across restarts.
const active = new Set()
const changed = () => window.dispatchEvent(new Event('crosspoint-imports-changed'))
export async function runImportedAsset(id, action, removeAfter = true) {
  const ids = Array.isArray(id) ? id : [id]
  if (ids.some(id => active.has(id))) throw new Error(t('imports.busy'))
  for (const id of ids) active.add(id)
  changed()
  try {
    const result = await action()
    if (removeAfter) for (const id of ids) await removeImport(id)
    return result
  } finally { for (const id of ids) active.delete(id); changed() }
}

export default function ImportedAssets({ kind, title = t('imports.waiting'), actionLabel, onAction, actionDisabled = false, removalDisabled = false, removeAfter = true, groupEntries, onRemoved }) {
  const [entries, setEntries] = useState([])
  const [jobs, setJobs] = useState(new Set())
  useEffect(() => {
    if (!isApp) return
    let live = true, request = 0
    const load = async () => {
      const current = ++request
      setJobs(new Set(active))
      try {
        const all = await listImports()
        if (live && current === request) setEntries(all.filter(e => importKind(e) === kind))
      } catch (error) { if (live) notify({ error: true, title: t('imports.loadFailed'), detail: String(error) }) }
    }
    load()
    window.addEventListener('crosspoint-imports-changed', load)
    return () => { live = false; window.removeEventListener('crosspoint-imports-changed', load) }
  }, [kind])
  async function act(entry, remove = false) {
    try {
      const batch = !remove && groupEntries ? groupEntries(entry, entries) : [entry]
      await runImportedAsset(batch.map(e => e.id), async () => {
        if (!remove) {
          const files = await Promise.all(batch.map(readImport))
          await onAction(files[0], entry, files)
        }
      }, remove || removeAfter)
      if (remove) onRemoved?.(entry)
    } catch (error) { notify({ error: true, title: t(remove ? 'imports.removeFailed' : 'imports.processFailed', { name: entry.name }), detail: String(error) }) }
  }
  if (!entries.length) return null
  return (
    <section className="mb-8">
      <h3 className="font-display text-xl text-stone-900">{title}</h3>
      {groupEntries && <p className="text-xs/5 text-stone-500">{t('imports.savedTogether')}</p>}
      <div className="mt-1 divide-y divide-stone-200">
        {entries.map(entry => (
          <div key={entry.id} className="flex items-center gap-2 py-2">
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-stone-900">{entry.name}</span>
            <button disabled={actionDisabled || jobs.has(entry.id)} onClick={() => act(entry)} className="h-9 shrink-0 rounded-lg px-2 text-sm font-semibold text-brand-600 active:bg-stone-100 disabled:opacity-40">{jobs.has(entry.id) ? t('imports.processing') : actionLabel}</button>
            <button disabled={jobs.has(entry.id) || removalDisabled} onClick={() => act(entry, true)} aria-label={t('ui.removeName', { name: entry.name })} className="-mr-2 grid size-9 shrink-0 place-items-center rounded-full text-stone-400 active:bg-stone-100 disabled:opacity-40"><X className="size-4" /></button>
          </div>
        ))}
      </div>
    </section>
  )
}
