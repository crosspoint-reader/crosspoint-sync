import { useState } from 'react'
import { api } from './api.js'
import { Sheet } from './ui.jsx'

export default function ClippingNoteEditor({ session, clip, onDone, onClose }) {
  const [note, setNote] = useState(clip.note ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const bytes = new TextEncoder().encode(note).length

  async function save(event) {
    event.preventDefault()
    if (busy || bytes > 4096) return
    setBusy(true)
    setError(null)
    try {
      const result = await api.saveClippingNote(session, clip.document, clip.id, note || null, clip.revision)
      onDone(result)
    } catch (err) {
      setError(err.message || 'Could not save note.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet title={clip.note ? 'Edit note' : 'Add note'} onClose={busy ? () => {} : onClose}>
      <form onSubmit={save}>
        <p className="mt-3 text-sm/6 text-stone-600">Notes edited here won’t appear on your reader. Linked external services may keep the previous note.</p>
        <label className="mt-4 block text-sm font-medium text-stone-700">
          Note
          <textarea autoFocus value={note} onChange={(event) => setNote(event.target.value)} disabled={busy}
            rows={5} className="mt-2 w-full rounded-xl bg-surface p-3 text-base text-stone-900 ring-1 ring-stone-950/10 outline-none focus:ring-2 focus:ring-brand-500/60 disabled:opacity-60" />
        </label>
        <p className={`mt-1 text-right text-xs ${bytes > 4096 ? 'text-red-600' : 'text-stone-500'}`}>{bytes} / 4096 bytes</p>
        {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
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
