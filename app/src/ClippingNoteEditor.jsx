import { useState } from 'react'
import { Pencil } from 'lucide-react'
import { api } from './api.js'
import { t, translateError } from './i18n.js'

const stop = (event) => event.stopPropagation()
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
      setError(translateError(err.message) || t('clippingNote.saveFailed'))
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
      if (!current) throw new Error(t('clippingNote.notFound'))
      setLatest(current.note ?? '')
      setRevision(current.revision)
      setConflict(false)
    } catch (err) {
      setError(translateError(err.message) || t('clippingNote.loadFailed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form aria-label={clip.note ? t('clippingNote.edit') : t('clippingNote.add')} onSubmit={save} onPointerDown={stop}
      className={`rounded-b-xl border-t border-stone-200 px-5 py-4 text-left select-text [-webkit-touch-callout:default] motion-safe:animate-[pocket-open_240ms_cubic-bezier(0.22,1,0.36,1)]`}>
        <textarea autoFocus aria-label={t('clippingNote.label')} value={note} onChange={(event) => setNote(event.target.value)} disabled={busy}
          placeholder={t('clippingNote.placeholder')}
          rows={4} className="block w-full rounded-xl bg-surface px-3.5 py-3 text-left text-base/relaxed text-stone-900 caret-brand-500 ring-1 ring-stone-300 outline-none placeholder:text-stone-400 focus:ring-2 focus:ring-brand-500/60 disabled:opacity-60" />
        {bytes > 3600 && <p className={`mt-1 text-left text-xs ${bytes > 4096 ? 'text-red-600' : 'text-stone-500'}`}>{t('clippingNote.bytes', { bytes })}</p>}
        {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
        {conflict && <button type="button" disabled={busy} onClick={reviewLatest} className="mt-2 text-sm font-medium text-brand-600">{t('clippingNote.review')}</button>}
        {latest !== null && <p className="mt-3 text-sm text-stone-600">{t('clippingNote.latest', { note: latest || t('clippingNote.empty') })}</p>}
        <div className="mt-3 flex flex-wrap items-center justify-end gap-1 font-sans">
          {saved && <button type="button" disabled={busy || conflict} onClick={(event) => save(event, '')} className="mr-auto min-h-11 rounded-xl px-3.5 text-sm font-medium text-stone-500 hover:bg-stone-950/5 hover:text-red-600 disabled:opacity-60">{t('common.delete')}</button>}
          <button type="button" disabled={busy} onClick={onClose} className="min-h-11 rounded-xl px-3 text-sm font-medium text-stone-600 hover:bg-stone-950/5 disabled:opacity-60">{t('common.cancel')}</button>
          <button type="submit" disabled={busy || bytes > 4096} className="min-h-11 rounded-xl bg-brand-500 px-5 text-sm font-semibold text-white active:bg-brand-600 disabled:opacity-60">
            {busy ? t('common.saving') : t('clippingNote.save')}
          </button>
        </div>
    </form>
  )
}

// Under the quote; opens the editor at the foot of the card.
export function AddNote({ onClick }) {
  return (
    <button type="button" onPointerDown={stop} onClick={onClick} className="-mb-2 -ml-1 mt-2 inline-flex min-h-11 items-center gap-1.5 self-start rounded-full px-1 text-sm font-medium text-brand-600">
      <Pencil aria-hidden="true" className="size-4" /> {t('clippingNote.add')}
    </button>
  )
}

export function SavedNote({ note, onEdit }) {
  return (
    <div className="flex items-start gap-2 border-t border-stone-200 py-3 pr-2 pl-5">
      <p className="min-w-0 flex-1 py-1 text-sm/6 break-words whitespace-pre-wrap text-stone-600">{note}</p>
      <button type="button" aria-label={t('clippingNote.edit')} title={t('clippingNote.edit')} onPointerDown={stop} onClick={onEdit} className="-my-1 grid size-11 shrink-0 place-items-center rounded-full text-brand-600 active:bg-stone-200/60"><Pencil aria-hidden="true" className="size-4" /></button>
    </div>
  )
}
