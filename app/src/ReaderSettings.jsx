import { useEffect, useState } from 'react'
import { listReaderSettings, updateReaderSettings } from './device.js'
import { ActionSheet } from './ui.jsx'

const isPassword = item => item?.type === 'string' && (typeof item.hasPassword === 'boolean' || ['koPassword', 'opdsPassword'].includes(item.key))

export default function ReaderSettings({ device }) {
  const [items, setItems] = useState()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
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
    setMessage('')
    if (base) listReaderSettings(base).then(v => { if (live) setItems(v) }, e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [base])

  async function change(key, value) {
    setBusy(true)
    setError('')
    setMessage('')
    let writeError
    const password = isPassword(items?.find(item => item.key === key))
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
      // The reader does not return a stored password. A successful write plus
      // hasPassword can verify set/clear, but cannot verify an ambiguous overwrite.
      const applied = password && typeof current.hasPassword === 'boolean'
        ? !writeError && current.hasPassword === Boolean(value)
        : current.value === value
      if (!applied) setError(writeError?.message ?? 'Reader did not apply the requested setting.')
      else setMessage('Reader setting updated')
      return password ? '' : current.value
    } catch (e) {
      setItems(undefined)
      setError(`Reader settings may have changed, but the connection was lost before verification: ${e.message}`)
      return null
    } finally { setBusy(false) }
  }

  if (!base) return <p className="mt-5 text-sm text-stone-500">Open File Transfer or Calibre Wireless on your reader, then connect it on the same Wi-Fi.</p>
  const visibleItems = (items ?? []).filter(item => typeof item.category === 'string' && item.category.trim())
  const categories = Object.groupBy?.(visibleItems, x => x.category) ?? visibleItems.reduce((a, x) => { (a[x.category] ??= []).push(x); return a }, {})
  return <section className="mt-5 space-y-5">
    <p className="text-sm text-stone-500">Settings on this connected reader. Changes take effect on this reader. Tap Save after editing text or numbers.</p>
    {items === undefined && !error && <p role="status" className="text-sm text-stone-500">Loading reader settings…</p>}
    {items === null && <p className="text-sm text-amber-700">Update your reader firmware to manage settings in the app.</p>}
    {error && <p role="alert" className="text-sm text-red-700">{error} <button type="button" disabled={busy} onClick={retryLocal} className="underline disabled:opacity-50">Retry</button></p>}
    {message && <p role="status" className="text-sm text-brand-700">{message}</p>}
    {Object.entries(categories).map(([category, settings]) => <div key={category}>
      <h2 className="font-display text-xl font-semibold text-stone-900">{category}</h2>
      <div className="mt-2 divide-y divide-stone-100 rounded-2xl bg-surface px-4 ring-1 ring-stone-950/10">
        {settings.map(item => <SettingRow key={item.key} item={item} disabled={busy} onChange={value => busy ? null : change(item.key, value)} onInvalid={() => setError(`Choose a whole number from ${item.min} to ${item.max} in steps of ${item.step}.`)} />)}
      </div>
    </div>)}
  </section>
}

function SettingRow({ item, disabled, onChange, onInvalid }) {
  const password = isPassword(item)
  const [draft, setDraft] = useState(password ? '' : item.value)
  const [confirmClear, setConfirmClear] = useState(false)
  useEffect(() => setDraft(password ? '' : item.value), [item.value, item.hasPassword, password])
  const editable = item.type === 'value' || item.type === 'string'
  const changed = editable && (password ? draft !== '' : String(draft) !== String(item.value))
  const passwordSet = password && (typeof item.hasPassword === 'boolean' ? item.hasPassword : Boolean(item.value))
  async function saveDraft() {
    if (item.type === 'value') {
      const n = Number(draft)
      if (draft === '' || !Number.isInteger(n) || n < item.min || n > item.max || !Number.isInteger((n - item.min) / item.step)) {
        setDraft(item.value)
        onInvalid()
        return
      }
      const actual = await onChange(n)
      if (actual !== null) setDraft(actual)
    } else {
      const actual = await onChange(draft)
      if (actual !== null) setDraft(actual)
    }
  }
  return <div className="flex min-h-12 flex-wrap items-center gap-3 py-2 text-sm">
    <label htmlFor={`reader-setting-${item.key}`} className="min-w-0 flex-1 text-stone-900">{item.name}</label>
    {item.type === 'toggle' ? <input id={`reader-setting-${item.key}`} aria-label={item.name} type="checkbox" checked={item.value === 1} disabled={disabled} onChange={e => onChange(e.target.checked ? 1 : 0)} />
      : item.type === 'enum' ? <select id={`reader-setting-${item.key}`} aria-label={item.name} value={item.value} disabled={disabled} onChange={e => onChange(Number(e.target.value))} className="max-w-[55%] bg-transparent text-right text-stone-600">{item.options?.map((label, i) => <option key={i} value={i}>{label}</option>)}</select>
      : item.type === 'value' ? <input id={`reader-setting-${item.key}`} aria-label={item.name} type="number" min={item.min} max={item.max} step={item.step} value={draft} disabled={disabled} onChange={e => setDraft(e.target.value)} className="w-20 rounded-lg bg-stone-50 p-2 text-right" />
      : item.type === 'string' ? <input id={`reader-setting-${item.key}`} aria-label={item.name} type={password ? 'password' : 'text'} value={draft} placeholder={password ? 'Enter new password' : undefined} autoComplete={password ? 'new-password' : undefined} disabled={disabled} onChange={e => setDraft(e.target.value)} className="w-1/2 rounded-lg bg-stone-50 p-2" />
      : <span className="text-stone-500">{String(item.value ?? '')}</span>}
    {password && <span className="text-stone-500">{passwordSet ? 'Set' : 'Not set'}</span>}
    {changed && <button type="button" disabled={disabled} onClick={saveDraft} aria-label={`Save ${item.name}`} className="shrink-0 font-semibold text-brand-700 disabled:opacity-50">Save</button>}
    {passwordSet && <button type="button" disabled={disabled} onClick={() => setConfirmClear(true)} aria-label="Clear stored password" className="shrink-0 font-semibold text-red-700 disabled:opacity-50">Clear</button>}
    {confirmClear && <ActionSheet title={`Clear ${item.name}?`} actionLabel="Confirm clear" pendingLabel="Clearing…" danger onClose={() => setConfirmClear(false)} onConfirm={async () => { await onChange(''); setDraft('') }}>Remove the stored password from this reader?</ActionSheet>}
  </div>
}
