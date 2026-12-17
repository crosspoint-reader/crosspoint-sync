import { useState } from 'react'
import { api } from './api.js'

export default function ClippingNoteEditor({ session, clip, onDone, onClose }) {
  const [note, setNote] = useState(clip.note ?? '')
  const [revision, setRevision] = useState(clip.revision)
  const [latest, setLatest] = useState(null)
  const [conflict, setConflict] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const bytes = new TextEncoder().encode(note).length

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
    <form aria-label={clip.note ? 'Edit note' : 'Add note'} onSubmit={save} onPointerDown={(event) => event.stopPropagation()}
      className="mt-4 rounded-r-xl border-l-4 border-brand-500 bg-brand-50 px-4 py-4 text-left select-text [-webkit-touch-callout:default]">
        <p className="text-left text-sm/6 italic text-stone-600">What stood out to you? Add a thought, make a connection, ask a question, or write down something you want to remember</p>
        <label className="mt-3 block text-left text-sm font-medium text-stone-700">
          Note
          <textarea autoFocus value={note} onChange={(event) => setNote(event.target.value)} disabled={busy}
            rows={4} className="mt-2 w-full rounded-xl bg-surface p-3 text-left text-base text-stone-900 ring-1 ring-stone-950/10 outline-none focus:ring-2 focus:ring-brand-500/60 disabled:opacity-60" />
        </label>
        <p className={`mt-1 text-left text-xs ${bytes > 4096 ? 'text-red-600' : 'text-stone-500'}`}>{bytes} / 4096 bytes</p>
        {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
        {conflict && <button type="button" disabled={busy} onClick={reviewLatest} className="mt-2 text-sm font-medium text-brand-600">Review latest note</button>}
        {latest !== null && <p className="mt-3 text-sm text-stone-600">Latest saved note: {latest || '(empty)'}. Your draft is still above; save it to replace this note.</p>}
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="submit" disabled={busy || bytes > 4096} className="min-h-11 rounded-xl bg-brand-500 px-5 text-sm font-semibold text-white active:bg-brand-600 disabled:opacity-60">
            {busy ? 'Saving…' : 'Save note'}
          </button>
          <button type="button" disabled={busy} onClick={onClose} className="min-h-11 rounded-xl bg-surface px-5 text-sm font-semibold text-stone-700 ring-1 ring-stone-950/10 disabled:opacity-60">Cancel</button>
        </div>
    </form>
  )
}
