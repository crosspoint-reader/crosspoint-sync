import { useId, useState } from 'react'
import { ActionSheet } from '../ui.jsx'
import { useNativeSheet } from '../nativeSheet.js'
import { isIos } from '../shareCard.js'
import { t } from '../i18n.js'

const fits = text => new TextEncoder().encode(text).length <= 4096

// A small bar at a passage. Each entry: { id, title, Icon, sfSymbol, destructive?, run }.
// With onClose it stays until closed, and opens as the system menu on iPhone and iPad.
export function ClippingMenu({ box, entries, onClose }) {
  const native = useNativeSheet(useId(), onClose && {
    anchor: box, rows: entries.map(({ id, title, sfSymbol, destructive }) => ({ id, label: title, sfSymbol, destructive })),
  }, { onRow: id => entries.find(e => e.id === id).run(), onDismiss: onClose })
  if (native && onClose) return null
  // Under the passage, clear of the selection handles on a touch screen; above it when there is no room.
  // At a selection the system shows its own menu too, up to 84 px away: above it on Android, on either side on iPhone and iPad.
  const touch = matchMedia('(pointer: coarse)').matches
  const gap = touch ? 28 : 8, clear = touch && !onClose ? 84 : gap
  const bars = parseFloat(document.documentElement.style.getPropertyValue('--android-bottom')) || 0
  const below = box.y + box.height + (isIos() ? clear : gap)
  const top = below + 52 < innerHeight - bars - 24 ? below : Math.max(64, box.y - clear - 52)
  return <>
    {onClose && <button type="button" aria-label={t('reading.closeMenu')} className="fixed inset-0 z-30" onClick={onClose} />}
    <div role="toolbar" aria-label={t('reading.clipping')} className="reader-glass fixed z-40 flex -translate-x-1/2 rounded-full p-1 whitespace-nowrap select-none"
      style={{ top, left: `clamp(9rem, ${box.x + box.width / 2}px, calc(100vw - 9rem))` }}>
      {entries.map(({ id, title, Icon, destructive, run }) =>
        // The selection stays while a button is pressed.
        <button key={id} type="button" onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()} onClick={() => { onClose?.(); run() }}
          className={`flex min-h-11 items-center gap-1.5 rounded-full px-3 text-sm font-medium active:bg-stone-950/5 md:hover:bg-stone-950/5 ${destructive ? 'text-red-600' : ''}`}>
          <Icon aria-hidden="true" className="size-4" />{title}
        </button>)}
    </div>
  </>
}

export const changedNote = note => note ? t('reading.noteChanged', { note }) : t('reading.noteCleared')

export function NoteSheet({ clip, saving, onSave, onClose }) {
  const [note, setNote] = useState(clip.draft ?? clip.note ?? '')
  const [changed] = useState(clip.draft && clip.draft !== clip.note && changedNote(clip.note))
  return <ActionSheet title={clip.note ? t('reading.editNote') : t('reading.addNote')} check actionLabel={t('reading.saveNote')} pendingLabel={t('common.saving')}
    rows={[...(changed ? [{ id: 'changed', kind: 'text', label: changed }] : []), { id: 'note', kind: 'textarea', label: t('reading.yourNote'), value: note, focus: true, disabled: saving }]} onField={(_, value) => setNote(value)}
    isValid={() => fits(note)} onConfirm={() => onSave(note.trim() || null)} onClose={onClose}>
    {changed && <span className="mb-3 block">{changed}</span>}
    <textarea autoFocus aria-label={t('reading.yourNote')} rows={4} readOnly={saving} value={note} onChange={e => setNote(e.target.value)}
      className="block w-full rounded-xl bg-surface px-3 py-2 text-base text-stone-900 ring-1 ring-stone-950/10 outline-none focus:ring-2 focus:ring-brand-500/60" />
  </ActionSheet>
}
