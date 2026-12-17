import { useEffect, useState } from 'react'
import { api } from './api.js'
import { Sheet } from './ui.jsx'

const resendBehavior = {
  bookorbit: 'Updates the existing annotation when its position matches; otherwise creates a highlight.',
  readest: 'Resends the same note ID so Readest updates the highlight.',
  seekquel: 'Resends the same highlight ID so Seekquel updates it.',
  microblog: 'Updates the clippings post if this clipping is included in it.',
  hardcover: 'Creates a new journal quote; the previous quote is not edited.',
  'readwise-reader': 'Saves the clipping again; an existing highlight may remain.',
  readwise: 'Imports the clipping again; a duplicate may be created.',
}

export default function ClippingNoteEditor({ session, clip, onDone, onClose }) {
  const [note, setNote] = useState(clip.note ?? '')
  const [revision, setRevision] = useState(clip.revision)
  const [latest, setLatest] = useState(null)
  const [conflict, setConflict] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [services, setServices] = useState(null)
  const [externalSyncDisabled, setExternalSyncDisabled] = useState(false)
  const [servicesUnavailable, setServicesUnavailable] = useState(false)
  const bytes = new TextEncoder().encode(note).length

  useEffect(() => {
    let active = true
    api.connectors(session).then(({ connectors, encryption }) => {
      if (!active) return
      setExternalSyncDisabled(encryption === 'disabled')
      setServices(encryption === 'disabled' ? [] : (connectors || []).filter((service) =>
        service.linked && service.enabled && service.status !== 'error' &&
        service.capabilities?.write && service.carries?.includes('highlight') &&
        (service.id !== 'hardcover' || service.option_values?.highlights === true)))
    }).catch(() => { if (active) setServicesUnavailable(true) })
    return () => { active = false }
  }, [session])

  async function save(event) {
    event.preventDefault()
    if (busy || bytes > 4096) return
    setBusy(true)
    setError(null)
    try {
      const result = await api.saveClippingNote(session, clip.document, clip.id, note || null, revision)
      onDone(result)
    } catch (err) {
      setError(err.message || 'Could not save note.')
      setConflict(true)
    } finally {
      setBusy(false)
    }
  }

  async function reviewLatest() {
    setBusy(true)
    setError(null)
    try {
      const items = await api.clippings(session, clip.document, { requireOnline: true })
      const current = items.find((item) => item.id === clip.id)
      if (!current) throw new Error('Clipping could not be found. Refresh and try again.')
      setLatest(current.note ?? '')
      setRevision(current.revision)
      setConflict(false)
    } catch (err) {
      setError(err.message || 'Could not load the latest note.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet title={clip.note ? 'Edit note' : 'Add note'} onClose={busy ? () => {} : onClose}>
      <form onSubmit={save}>
        <p className="mt-3 text-sm/6 text-stone-600">Notes edited here won’t appear on your reader. Later reader note edits won’t replace a note saved here. {externalSyncDisabled ? 'External sync is disabled on this server.' : servicesUnavailable ? 'Could not check external sync status.' : services === null ? 'Checking linked external services…' : services.length ? 'Saving queues the update for linked external services that sync highlights.' : 'No active external highlight services will receive this edit.'}</p>
        {services?.length > 0 && <ul className="mt-2 list-disc space-y-1 pl-5 text-sm/6 text-stone-600">
          {services.map((service) => <li key={service.id}><strong>{service.name}</strong>: {resendBehavior[service.id] || 'Resends the clipping; the service may create a duplicate.'}</li>)}
        </ul>}
        <label className="mt-4 block text-sm font-medium text-stone-700">
          Note
          <textarea autoFocus value={note} onChange={(event) => setNote(event.target.value)} disabled={busy}
            rows={5} className="mt-2 w-full rounded-xl bg-surface p-3 text-base text-stone-900 ring-1 ring-stone-950/10 outline-none focus:ring-2 focus:ring-brand-500/60 disabled:opacity-60" />
        </label>
        <p className={`mt-1 text-right text-xs ${bytes > 4096 ? 'text-red-600' : 'text-stone-500'}`}>{bytes} / 4096 bytes</p>
        {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
        {conflict && <button type="button" disabled={busy} onClick={reviewLatest} className="mt-2 text-sm font-medium text-brand-600">Review latest note</button>}
        {latest !== null && <p className="mt-3 text-sm text-stone-600">Latest saved note: {latest || '(empty)'}. Your draft is still above; save it to replace this note.</p>}
        <div className="mt-5 grid gap-2">
          <button type="submit" disabled={busy || bytes > 4096} className="h-12 rounded-xl bg-brand-500 text-base font-semibold text-white active:bg-brand-600 disabled:opacity-60">
            {busy ? 'Saving…' : 'Save note'}
          </button>
          <button type="button" disabled={busy} onClick={onClose} className="h-12 rounded-xl bg-surface text-base font-semibold text-stone-700 ring-1 ring-stone-950/10 disabled:opacity-60">Cancel</button>
        </div>
      </form>
    </Sheet>
  )
}
