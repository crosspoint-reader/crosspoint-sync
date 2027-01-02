import { useRef, useState } from 'react'
import { api } from './api.js'
import { t, translateError } from './i18n.js'
import { reason, useLoad } from './ui.jsx'

export default function MicroblogPosting({ session, onChange }) {
  const [data, loadError, reload] = useLoad(() => api.microblogDestinations(session), [session])
  const [override, setOverride] = useState(undefined)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const [error, setError] = useState(null)
  const value = override === undefined ? data?.selected || '' : override
  async function change(destination) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError(null)
    try {
      await api.setMicroblogDestination(session, destination)
      setOverride(destination)
      onChange?.()
    } catch (e) { setError(translateError(e.message) || t('services.microblog.saveError')) }
    finally { pending.current = false; setBusy(false) }
  }
  return (
    <div className="mt-3 space-y-2 text-sm text-stone-700">
      <label className="flex flex-wrap items-center justify-between gap-2">
        {t('services.microblog.postTo')}
        <select aria-label={t('services.microblog.postTo')} disabled={busy || !data} value={value} onChange={(e) => change(e.target.value)} className="h-10 max-w-full rounded-lg bg-stone-50 px-2 text-sm text-stone-900 ring-1 ring-stone-950/10 disabled:opacity-50">
          <option value="" disabled>{data ? t('services.microblog.choose') : t('services.microblog.loading')}</option>
          {value && !data?.items?.some((d) => d.uid === value) && <option value={value}>{t('services.microblog.unavailable', { blog: value })}</option>}
          {data?.items?.map((d) => <option key={d.uid} value={d.uid}>{d.name}</option>)}
        </select>
      </label>
      <p className="text-xs text-stone-500">{t('services.microblog.note')}</p>
      {data?.items?.length === 0 && <p>{t('services.microblog.none')}</p>}
      {(error || loadError) && <p role="alert" className="text-xs text-red-700">{error || t('services.microblog.loadError', { reason: reason(loadError) })}</p>}
      {loadError && <button type="button" onClick={reload} className="min-h-10 text-brand-600">{t('services.microblog.retry')}</button>}
    </div>
  )
}
