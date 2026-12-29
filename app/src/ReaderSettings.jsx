import { useEffect, useState } from 'react'
import { listReaderSettings, updateReaderSettings } from './device.js'
import { ChevronDown, Search } from 'lucide-react'
import { t, translateError } from './i18n.js'
import { ActionSheet, Card, Toggle } from './ui.jsx'

const isSecret = item => item?.type === 'string' && (typeof item.hasPassword === 'boolean' || ['koPassword', 'opdsPassword'].includes(item.key))

export default function ReaderSettings({ device }) {
  const [query, setQuery] = useState('')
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
    catch (e) { setError(translateError(e.message)) }
    finally { setBusy(false) }
  }
  useEffect(() => {
    let live = true
    setItems(undefined)
    setError('')
    setMessage('')
    if (base) listReaderSettings(base).then(v => { if (live) setItems(v) }, e => { if (live) setError(translateError(e.message)) })
    return () => { live = false }
  }, [base])

  async function change(key, value) {
    setBusy(true)
    setError('')
    setMessage('')
    let writeError
    const secret = isSecret(items?.find(item => item.key === key))
    try { await updateReaderSettings(base, { [key]: value }) }
    catch (e) { writeError = e }
    try {
      const next = await reload()
      const current = next?.find(item => item.key === key)
      if (!current) {
        setItems(undefined)
        setError(t('readerSettings.unverified'))
        return null
      }
      // The reader does not return a stored password. A successful write plus
      // hasPassword can verify set/clear, but cannot verify an ambiguous overwrite.
      const applied = secret && typeof current.hasPassword === 'boolean'
        ? !writeError && current.hasPassword === Boolean(value)
        : current.value === value
      if (!applied) setError(translateError(writeError?.message) ?? t('readerSettings.notApplied'))
      else setMessage(t('readerSettings.updated'))
      return secret ? '' : current.value
    } catch (e) {
      setItems(undefined)
      setError(t('readerSettings.connectionLost', { reason: translateError(e.message) }))
      return null
    } finally { setBusy(false) }
  }

  if (!base) return <p className="mt-5 text-sm text-stone-500">{t('readerSettings.connect')}</p>
  const visibleItems = (items ?? []).filter(item => typeof item.category === 'string' && item.category.trim())
  const categories = new Map()
  const term = query.trim().toLowerCase()
  const matches = item => item.name.toLowerCase().includes(term) || item.category.toLowerCase().includes(term)
  for (const item of visibleItems) {
    const category = item.category.trim()
    if (!categories.has(category)) categories.set(category, [])
    categories.get(category).push(item)
  }
  return <section className="mt-5 space-y-3">
    {visibleItems.length > 0 && <>
      <label className="flex min-h-11 items-center gap-2 rounded-xl bg-surface px-3 ring-1 ring-stone-950/10 focus-within:ring-2 focus-within:ring-brand-500">
        <Search className="size-4 shrink-0 text-stone-500" />
        <input type="search" aria-label={t('readerSettings.search')} placeholder={t('readerSettings.search')} value={query} onChange={e => setQuery(e.target.value)} className="h-11 min-w-0 flex-1 text-stone-900 outline-none placeholder:text-stone-500 md:text-sm" />
      </label>
      <p className="text-xs/5 text-stone-500">{t('readerSettings.hint')}</p>
    </>}
    {items && !visibleItems.length && <p role="status" className="text-sm text-stone-500">{t('readerSettings.empty')}</p>}
    {visibleItems.length > 0 && !visibleItems.some(matches) && <p role="status" className="text-sm text-stone-500">{t('readerSettings.noMatch')}</p>}
    {items === undefined && !error && <p role="status" className="text-sm text-stone-500">{t('readerSettings.loading')}</p>}
    {items === null && <p className="text-sm text-amber-700">{t('readerSettings.updateFirmware')}</p>}
    {error && <p role="alert" className="wrap-anywhere text-sm text-red-700">{error} <button type="button" disabled={busy} onClick={retryLocal} className="min-h-11 underline disabled:opacity-50">{t('common.retry')}</button></p>}
    {message && <p role="status" className="text-sm text-brand-700">{message}</p>}
    {[...categories].map(([category, settings], index) => (
      <SettingGroup key={category} title={category} count={settings.filter(matches).length} searching={!!term} initiallyOpen={index === 0}>
        {settings.map(item => <div key={item.key} hidden={!matches(item)}>
          <SettingRow item={item} disabled={busy} onChange={value => busy ? null : change(item.key, value)} onInvalid={() => setError(t('readerSettings.range', { min: item.min, max: item.max, step: item.step }))} />
        </div>)}
      </SettingGroup>
    ))}
  </section>
}

// Keep fields mounted so searching and collapsing never discard a draft.
function SettingGroup({ title, count, searching, initiallyOpen, children }) {
  const [open, setOpen] = useState(initiallyOpen)
  const heading = <><span className="min-w-0 flex-1 wrap-anywhere font-display text-xl text-stone-900">{title}</span><span className="text-xs text-stone-500 tabular-nums">{count}</span></>
  const row = 'flex w-full items-center gap-3 py-3 text-left'
  return <Card className="px-4" hidden={!count}>
    <h2>
      {searching ? <span className={row}>{heading}</span> : (
        <button className={row} aria-expanded={open} onClick={() => setOpen(!open)}>
          {heading}
          <ChevronDown className={`size-4 shrink-0 text-stone-500 ${open ? 'rotate-180' : ''}`} />
        </button>
      )}
    </h2>
    <div hidden={!open && !searching} className="divide-y divide-stone-100 border-t border-stone-100">{children}</div>
  </Card>
}

function SettingRow({ item, disabled, onChange, onInvalid }) {
  const secret = isSecret(item)
  const [draft, setDraft] = useState(secret ? '' : item.value)
  const [confirmClear, setConfirmClear] = useState(false)
  useEffect(() => setDraft(secret ? '' : item.value), [item.value, item.hasPassword, secret])
  const editable = item.type === 'value' || item.type === 'string'
  const changed = editable && (secret ? draft !== '' : String(draft) !== String(item.value))
  const secretSet = secret && (typeof item.hasPassword === 'boolean' ? item.hasPassword : Boolean(item.value))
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
  return <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm text-stone-900">
    <label htmlFor={`reader-setting-${item.key}`} className={`min-w-0 flex-1 wrap-anywhere ${item.type === 'string' ? 'basis-full' : ''}`}>{item.name}</label>
    {item.type === 'toggle' ? <Toggle id={`reader-setting-${item.key}`} label={item.name} checked={item.value === 1} disabled={disabled} onChange={checked => onChange(checked ? 1 : 0)} />
      : item.type === 'enum' ? <select id={`reader-setting-${item.key}`} aria-label={item.name} value={item.value} disabled={disabled} onChange={e => onChange(Number(e.target.value))} className="h-11 max-w-[55%] bg-transparent text-right text-stone-600">{item.options?.map((label, i) => <option key={i} value={i}>{label}</option>)}</select>
      : item.type === 'value' ? <input id={`reader-setting-${item.key}`} aria-label={item.name} type="number" min={item.min} max={item.max} step={item.step} value={draft} disabled={disabled} onChange={e => setDraft(e.target.value)} className="h-11 w-20 rounded-lg bg-stone-50 p-2 text-right" />
      : item.type === 'string' ? <input id={`reader-setting-${item.key}`} aria-label={item.name} type={secret ? 'password' : 'text'} value={draft} placeholder={secret ? t('readerSettings.newValue') : undefined} autoComplete={secret ? 'off' : undefined} disabled={disabled} onChange={e => setDraft(e.target.value)} className="h-11 min-w-0 flex-1 rounded-lg bg-stone-50 p-2" />
      : <span className="max-w-[55%] wrap-anywhere text-stone-500">{String(item.value ?? '')}</span>}
    {secret && <span className="text-stone-500">{secretSet ? t('readerSettings.set') : t('readerSettings.notSet')}</span>}
    {changed && <button type="button" disabled={disabled} onClick={saveDraft} aria-label={t('readerSettings.save', { name: item.name })} className="h-11 shrink-0 font-semibold text-brand-700 disabled:opacity-50">{t('common.save')}</button>}
    {secretSet && <button type="button" disabled={disabled} onClick={() => setConfirmClear(true)} aria-label={t('readerSettings.clear', { name: item.name })} className="h-11 shrink-0 font-semibold text-red-700 disabled:opacity-50">{t('common.clear')}</button>}
    {confirmClear && <ActionSheet title={t('readerSettings.clearTitle', { name: item.name })} actionLabel={t('readerSettings.confirmClear')} pendingLabel={t('readerSettings.clearing')} danger onClose={() => setConfirmClear(false)} onConfirm={async () => { await onChange(''); setDraft('') }}>{t('readerSettings.clearText')}</ActionSheet>}
  </div>
}
