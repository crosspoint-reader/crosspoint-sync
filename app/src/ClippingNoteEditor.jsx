import { useState } from 'react'
import { NotebookPen } from 'lucide-react'
import { api } from './api.js'

const stop = (event) => event.stopPropagation()
// A tray hanging off the card under a perforated edge, with a small pull tab at its centre.
const pocket = "relative rounded-b-xl border-t border-dashed border-stone-300 bg-stone-100/60 before:absolute before:-top-px before:left-1/2 before:h-[3px] before:w-8 before:-translate-x-1/2 before:rounded-b before:border before:border-t-0 before:border-dashed before:border-stone-300 before:bg-surface before:bg-clip-padding before:content-['']"
const inset = 'shadow-[inset_0_3px_8px_rgb(0_0_0/0.035)]'

export default function ClippingNoteEditor({ session, clip, onDone, onClose }) {
  const [note, setNote] = useState(clip.note ?? '')
  const [revision, setRevision] = useState(clip.revision)
  const [latest, setLatest] = useState(null)
  const [conflict, setConflict] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const bytes = new TextEncoder().encode(note).length

  // A reviewed server note is newer than the clipping snapshot used to open the editor.
  const saved = latest !== null ? latest : clip.note

  async function save(event, text = note) {
    event.preventDefault()
    if (busy || new TextEncoder().encode(text).length > 4096) return
    setBusy(true)
    setError(null)
    setLatest(null)
    try {
      const result = await api.saveClippingNote(session, clip.document, clip.id, text || null, revision)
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
    <form aria-label={clip.note ? 'Edit note' : 'Add a note'} onSubmit={save} onPointerDown={stop}
      className={`${pocket} ${inset} px-5 py-4 text-left select-text [-webkit-touch-callout:default] motion-safe:animate-[pocket-open_240ms_cubic-bezier(0.22,1,0.36,1)]`}>
        <textarea autoFocus aria-label="Your note" value={note} onChange={(event) => setNote(event.target.value)} disabled={busy}
          placeholder="What stood out to you? Add a thought, make a connection, ask a question, or write down something you want to remember"
          rows={4} className="block w-full rounded-xl bg-surface px-3.5 py-3 text-left text-base/relaxed text-stone-900 caret-brand-500 ring-1 ring-stone-300 outline-none placeholder:text-stone-400 focus:ring-2 focus:ring-brand-500/60 disabled:opacity-60" />
        {bytes > 3600 && <p className={`mt-1 text-left text-xs ${bytes > 4096 ? 'text-red-600' : 'text-stone-500'}`}>{bytes} / 4096 bytes</p>}
        {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
        {conflict && <button type="button" disabled={busy} onClick={reviewLatest} className="mt-2 text-sm font-medium text-brand-600">Review latest note</button>}
        {latest !== null && <p className="mt-3 text-sm text-stone-600">Latest saved note: {latest || '(empty)'}. Your draft is still above; save it to replace this note.</p>}
        <div className="mt-3 flex flex-wrap items-center justify-end gap-1 font-sans">
          {saved && <button type="button" disabled={busy || conflict} onClick={(event) => save(event, '')} className="mr-auto min-h-11 rounded-xl px-3.5 text-sm font-medium text-stone-500 hover:bg-stone-950/5 hover:text-red-600 disabled:opacity-60">Delete</button>}
          <button type="button" disabled={busy} onClick={onClose} className="min-h-11 rounded-xl px-3 text-sm font-medium text-stone-600 hover:bg-stone-950/5 disabled:opacity-60">Cancel</button>
          <button type="submit" disabled={busy || bytes > 4096} className="min-h-11 rounded-xl bg-brand-500 px-5 text-sm font-semibold text-white active:bg-brand-600 disabled:opacity-60">
            {busy ? 'Saving…' : 'Save note'}
          </button>
        </div>
    </form>
  )
}

// Sits next to Share. The tray at the foot of the card only opens for the editor or a saved note.
export function AddNote({ onClick }) {
  return (
    <button type="button" aria-label="Add a note" title="Add a note" onPointerDown={stop} onClick={onClick} className="grid size-11 place-items-center rounded-full text-brand-600 active:bg-stone-100">
      <NotebookPen aria-hidden="true" className="size-4.5" />
    </button>
  )
}

export function SavedNote({ note, onEdit }) {
  return (
    <div className={`${pocket} ${inset} flex items-start gap-2 py-4 pr-2 pl-5`}>
      <p className="min-w-0 flex-1 border-l-2 border-brand-500/45 pl-3 font-hand text-xl/7 break-words whitespace-pre-wrap text-stone-800">{note}</p>
      <button type="button" aria-label="Edit note" title="Edit note" onPointerDown={stop} onClick={onEdit} className="-my-2 grid size-11 shrink-0 place-items-center rounded-full text-brand-600 active:bg-stone-200/60"><NotebookPen aria-hidden="true" className="size-4.5" /></button>
    </div>
  )
}
