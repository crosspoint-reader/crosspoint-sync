import { useEffect, useRef, useState } from 'react'
import { api } from './api.js'
import { listReaderSettings, updateReaderSettings } from './device.js'
import { makeSnapshot, planSettingsApply } from './readerSettings.js'
import { Sheet } from './ui.jsx'

export default function ReaderSettings({ device, session }) {
  const [items, setItems] = useState()
  const [saved, setSaved] = useState(null)
  const [preview, setPreview] = useState(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [accountError, setAccountError] = useState('')
  const accountReadSeq = useRef(0)
  const base = device.state === 'ok' ? device.base : null

  async function reload() {
    setError('')
    const next = await listReaderSettings(base)
    setItems(next)
    return next
  }
  async function retryLocal() {
    setBusy(true)
    try { await reload() }
    catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }
  useEffect(() => {
    let live = true
    setItems(undefined)
    setError('')
    setPreview(null)
    if (base) listReaderSettings(base).then(v => { if (live) setItems(v) }, e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [base])
  async function loadSaved() {
    const seq = ++accountReadSeq.current
    setAccountError('')
    try {
      const value = await api.readerSettings(session)
      if (seq === accountReadSeq.current) setSaved(value)
    } catch (e) {
      if (seq === accountReadSeq.current) setAccountError(e.message)
    }
  }
  useEffect(() => {
    setSaved(null)
    setAccountError('')
    if (session) loadSaved()
    return () => { accountReadSeq.current++ }
  }, [session?.username, session?.server])

  async function change(key, value) {
    setBusy(true)
    setError('')
    setMessage('')
    let writeError
    try { await updateReaderSettings(base, { [key]: value }) }
    catch (e) { writeError = e }
    try {
      const next = await reload()
      const current = next?.find(item => item.key === key)
      if (!current) {
        setItems(undefined)
        setError('Could not verify the reader setting. Retry to load current settings.')
        return null
      }
      if (current.value !== value) setError(writeError?.message ?? 'Reader did not apply the requested setting.')
      else setMessage('Reader setting updated')
      return current.value
    } catch (e) {
      setItems(undefined)
      setError(`Reader settings may have changed, but the connection was lost before verification: ${e.message}`)
      return null
    }
    finally { setBusy(false) }
  }
  async function save() {
    setBusy(true)
    setError('')
    try {
      const live = await reload()
      const { snapshot, omitted } = makeSnapshot(live)
      const result = await api.saveReaderSettings(session, {
        snapshot, source_device: String(device.status.device ?? 'Reader'),
        firmware_family: String(device.status.firmwareFamily ?? 'crosspoint'),
        firmware_version: String(device.status.version ?? 'unknown'),
      })
      accountReadSeq.current++
      setSaved(result)
      setAccountError('')
      setPreview(null)
      setConfirmDelete(false)
      setMessage(`Saved ${snapshot.settings.length} settings to your account${omitted ? `; ${omitted} device-specific or private settings omitted` : ''}.`)
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }
  async function openPreview() {
    setConfirmDelete(false)
    setBusy(true)
    setError('')
    try {
      const live = await reload()
      const byKey = new Map(live.map(x => [x.key, x]))
      const plan = planSettingsApply(saved.snapshot, live)
      setPreview({ ...plan, apply: plan.apply.map(x => {
        const current = byKey.get(x.key)
        return { ...x, name: current?.name ?? x.key,
          currentValue: current.value,
          before: settingValueLabel(current, current.value), after: settingValueLabel(current, x.value) }
      }) })
    }
    catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }
  async function apply() {
    setBusy(true)
    setError('')
    try {
      const live = await reload()
      const plan = planSettingsApply(saved.snapshot, live)
      const reviewed = new Map(preview.apply.map(x => [x.key, x]))
      const currentByKey = new Map(live.map(x => [x.key, x]))
      const plannedByKey = new Map(plan.apply.map(x => [x.key, x]))
      if (preview.apply.some(x => {
        const current = currentByKey.get(x.key)
        const next = plannedByKey.get(x.key)
        return !current || !next || current.value !== x.currentValue || current.name !== x.name ||
          next.value !== x.value || settingValueLabel(current, current.value) !== x.before ||
          settingValueLabel(current, next.value) !== x.after
      })) {
        setPreview(null)
        setMessage('Reader settings changed since the preview. Review the changes again before applying.')
        return
      }
      const selected = plan.apply.filter(x => reviewed.has(x.key))
      const patch = Object.fromEntries(selected.map(x => [x.key, plan.patch[x.key]]))
      let writeError
      if (selected.length) {
        try { await updateReaderSettings(base, patch) }
        catch (e) { writeError = e.message }
      }
      let after
      try { after = await reload() }
      catch (e) {
        setItems(undefined)
        setError(`Reader settings may have changed, but the connection was lost before verification: ${e.message}`)
        setPreview(null)
        return
      }
      const byKey = new Map(after.map(x => [x.key, x]))
      const applied = selected.filter(x => {
        const current = byKey.get(x.key)
        return current && (x.type === 'enum' ? current.options?.[current.value] === x.option : current.value === x.value)
      })
      const failed = selected.filter(x => !applied.includes(x))
      const failedNames = failed.map(x => reviewed.get(x.key).name).join(', ')
      setMessage(failed.length ? `${applied.length} ${applied.length === 1 ? 'setting' : 'settings'} applied; ${failed.length} did not take effect: ${failedNames}.${writeError ? ` Reader said: ${writeError}` : ''}` : `${applied.length} ${applied.length === 1 ? 'setting' : 'settings'} applied.`)
      setPreview(null)
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }
  async function deleteSaved() {
    setBusy(true)
    setError('')
    try {
      await api.deleteReaderSettings(session)
      accountReadSeq.current++
      setSaved({ snapshot: null })
      setAccountError('')
      setPreview(null)
      setConfirmDelete(false)
      setMessage('Saved settings deleted from your sync server account. Settings on this reader are unchanged.')
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }

  if (!base) return <p className="mt-5 text-sm text-stone-500">Open File Transfer on your reader, then connect it on the same Wi-Fi.</p>
  const categories = Object.groupBy?.(items ?? [], x => x.category || 'Other') ?? (items ?? []).reduce((a, x) => { (a[x.category || 'Other'] ??= []).push(x); return a }, {})
  return <section className="mt-5 space-y-5">
    <p className="text-sm text-stone-500">Settings on this connected reader. Some settings may not sync across different hardware devices.</p>
    {items === undefined && !error && <p role="status" className="text-sm text-stone-500">Loading reader settings…</p>}
    {items === null && <p className="text-sm text-amber-700">Update your reader firmware to manage settings in the app.</p>}
    {error && <p role="alert" className="text-sm text-red-700">{error} <button disabled={busy} onClick={retryLocal} className="underline disabled:opacity-50">Retry</button></p>}
    {accountError && <p role="alert" className="text-sm text-red-700">{accountError} <button onClick={loadSaved} className="underline">Retry saved settings</button></p>}
    {message && <p role="status" className="text-sm text-brand-700">{message}</p>}
    {items?.length > 0 && <>
      {Object.entries(categories).map(([category, settings]) => <div key={category}>
        <h2 className="font-display text-xl font-semibold text-stone-900">{category}</h2>
        <div className="mt-2 divide-y divide-stone-100 rounded-2xl bg-surface px-4 ring-1 ring-stone-950/10">
          {settings.map(item => <SettingRow key={item.key} item={item} disabled={busy} onChange={value => busy ? null : change(item.key, value)} onInvalid={() => setError(`Choose a whole number from ${item.min} to ${item.max} in steps of ${item.step}.`)} />)}
        </div>
      </div>)}
      {session ? <div className="space-y-3 border-t border-stone-200 pt-5">
        <div className="flex flex-wrap items-start gap-3">
          <div>
            <button type="button" disabled={busy} onClick={save} className="h-11 rounded-xl bg-brand-500 px-4 text-sm font-semibold text-white disabled:opacity-50">Sync settings</button>
            <p className="mt-2 max-w-sm text-sm text-stone-500">Save compatible settings from this reader to your sync server account. You can apply them to another reader later.</p>
          </div>
          {saved?.snapshot && <div>
            <button type="button" disabled={busy} onClick={openPreview} className="h-11 rounded-xl px-3 text-sm font-semibold text-brand-700 disabled:opacity-50">Apply saved settings</button>
            <p className="mt-2 max-w-sm text-sm text-stone-500">Send settings previously saved to your sync server account to this reader. You’ll review changes before applying them.</p>
          </div>}
          {saved?.snapshot && <div>
            <button type="button" disabled={busy} onClick={() => { setError(''); setPreview(null); setConfirmDelete(true) }} className="h-11 rounded-xl px-3 text-sm font-semibold text-red-700 disabled:opacity-50">Delete saved settings</button>
            <p className="mt-2 max-w-sm text-sm text-stone-500">Remove the saved copy from your sync server account. Settings already on this reader stay unchanged.</p>
          </div>}
        </div>
        {confirmDelete && <Sheet title="Delete saved settings" onClose={() => { if (!busy) setConfirmDelete(false) }}>
          <p className="mt-2 text-sm text-stone-600">Delete the saved copy from your sync server account? Settings already on this reader stay unchanged.</p>
          {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
          <div className="sticky bottom-0 -mx-5 mt-5 flex gap-2 border-t border-stone-200 bg-stone-50 px-5 pt-3 pb-2 md:-mx-6 md:px-6">
            <button type="button" disabled={busy} onClick={deleteSaved} className="rounded-lg bg-red-700 px-3 py-2 font-semibold text-white disabled:opacity-50">Delete from sync account</button>
            <button type="button" disabled={busy} onClick={() => setConfirmDelete(false)} className="px-3 py-2">Cancel</button>
          </div>
        </Sheet>}
        {preview && <Sheet title="Apply saved settings" onClose={() => { if (!busy) setPreview(null) }}>
          <p className="mt-2 text-sm text-stone-500">From {saved.source_device} to this reader. Only these changes will be sent.</p>
          {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
          {preview.apply.length > 0
            ? <ul className="mt-4 divide-y divide-stone-200 rounded-xl bg-white px-4 text-sm text-stone-900">{preview.apply.map(x => <li key={x.key} className="flex justify-between gap-4 py-3"><span>{x.name}</span><span className="text-right font-semibold">{x.before} → {x.after}</span></li>)}</ul>
            : <p className="mt-4 text-sm text-stone-600">No compatible changes to apply.</p>}
          {preview.skipped.length > 0 && <details className="mt-4 text-sm text-stone-600">
            <summary className="cursor-pointer">{preview.skipped.length} skipped {preview.skipped.length === 1 ? 'setting' : 'settings'}</summary>
            <p className="mt-2">Some settings may not sync across different hardware devices.</p>
            <ul className="mt-2 list-inside list-disc">{preview.skipped.map(x => <li key={x.key}>{x.key}: {x.reason}</li>)}</ul>
          </details>}
          <div className="sticky bottom-0 -mx-5 mt-5 flex gap-2 border-t border-stone-200 bg-stone-50 px-5 pt-3 pb-2 md:-mx-6 md:px-6">
            <button type="button" disabled={busy || !preview.apply.length} onClick={apply} className="rounded-lg bg-brand-500 px-3 py-2 font-semibold text-white disabled:opacity-50">Apply {preview.apply.length} {preview.apply.length === 1 ? 'setting' : 'settings'}</button>
            <button type="button" disabled={busy} onClick={() => setPreview(null)} className="px-3 py-2">Cancel</button>
          </div>
        </Sheet>}
      </div> : <p className="text-sm text-stone-500">Sign in to save settings to your account and apply them to another reader.</p>}
    </>}
  </section>
}

function settingValueLabel(item, value) {
  if (item.type === 'enum') return item.options?.[value] ?? String(value)
  if (item.type === 'toggle') return value ? 'On' : 'Off'
  return String(value)
}

function SettingRow({ item, disabled, onChange, onInvalid }) {
  const [draft, setDraft] = useState(item.value)
  useEffect(() => setDraft(item.value), [item.value])
  return <div className="flex min-h-12 items-center gap-3 py-2 text-sm">
    <label htmlFor={`reader-setting-${item.key}`} className="min-w-0 flex-1 text-stone-900">{item.name}</label>
    {item.type === 'toggle' ? <input id={`reader-setting-${item.key}`} aria-label={item.name} type="checkbox" checked={item.value === 1} disabled={disabled} onChange={e => onChange(e.target.checked ? 1 : 0)} />
      : item.type === 'enum' ? <select id={`reader-setting-${item.key}`} aria-label={item.name} value={item.value} disabled={disabled} onChange={e => onChange(Number(e.target.value))} className="max-w-[55%] bg-transparent text-right text-stone-600">{item.options?.map((label, i) => <option key={i} value={i}>{label}</option>)}</select>
      : item.type === 'value' ? <input id={`reader-setting-${item.key}`} aria-label={item.name} type="number" min={item.min} max={item.max} step={item.step} value={draft} disabled={disabled} onChange={e => setDraft(e.target.value)} onBlur={async () => {
        const n = Number(draft)
        if (draft === '') { setDraft(item.value); onInvalid(); return }
        if (n === item.value) { setDraft(item.value); return }
        if (!Number.isInteger(n) || n < item.min || n > item.max || !Number.isInteger((n - item.min) / item.step)) {
          setDraft(item.value)
          onInvalid()
          return
        }
        const actual = await onChange(n)
        if (actual !== null) setDraft(actual)
      }} className="w-20 rounded-lg bg-stone-50 p-2 text-right" />
      : item.type === 'string' ? <input id={`reader-setting-${item.key}`} aria-label={item.name} type="text" value={draft} disabled={disabled} onChange={e => setDraft(e.target.value)} onBlur={async () => { if (draft !== item.value) { const actual = await onChange(draft); if (actual !== null) setDraft(actual) } }} className="w-1/2 rounded-lg bg-stone-50 p-2" />
      : <span className="text-stone-500">{String(item.value ?? '')}</span>}
  </div>
}
