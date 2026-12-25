import { useId, useState } from 'react'
import { ActionSheet } from '../ui.jsx'
import { useNativeSheet } from '../nativeSheet.js'

const fits = text => new TextEncoder().encode(text).length <= 4096

// A small bar at a passage. Each entry: { id, title, Icon, sfSymbol, destructive?, run }.
// With onClose it stays until closed, and opens as the system menu on iPhone and iPad.
export function ClippingMenu({ box, entries, onClose }) {
  const native = useNativeSheet(useId(), onClose && {
    anchor: box, rows: entries.map(({ id, title, sfSymbol, destructive }) => ({ id, label: title, sfSymbol, destructive })),
  }, { onRow: id => entries.find(e => e.id === id).run(), onDismiss: onClose })
  if (native && onClose) return null
  // Under the passage, clear of the selection handles on a touch screen; above it when there is no room.
  const gap = matchMedia('(pointer: coarse)').matches ? 28 : 8
  const below = box.y + box.height + gap
  const top = below + 48 < innerHeight - 24 ? below : Math.max(64, box.y - gap - 48)
  return <>
    {onClose && <button type="button" aria-label="Close menu" className="fixed inset-0 z-30" onClick={onClose} />}
    <div role="toolbar" aria-label="Clipping" className="reader-glass fixed z-40 flex -translate-x-1/2 overflow-hidden rounded-full px-1 whitespace-nowrap select-none"
      style={{ top, left: `clamp(9rem, ${box.x + box.width / 2}px, calc(100vw - 9rem))` }}>
      {entries.map(({ id, title, Icon, destructive, run }) =>
        // The selection stays while a button is pressed.
        <button key={id} type="button" onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()} onClick={() => { onClose?.(); run() }}
          className={`flex min-h-11 items-center gap-1.5 px-3 text-sm font-medium active:bg-stone-950/5 md:hover:bg-stone-950/5 ${destructive ? 'text-red-600' : ''}`}>
          <Icon aria-hidden="true" className="size-4" />{title}
        </button>)}
    </div>
  </>
}

export function NoteSheet({ clip, onSave, onClose }) {
  const [note, setNote] = useState(clip.note ?? '')
  return <ActionSheet title={clip.note ? 'Edit note' : 'Add note'} check actionLabel="Save note" pendingLabel="Saving…"
    rows={[{ id: 'note', kind: 'textarea', label: 'Your note', value: note, focus: true }]} onField={(_, value) => setNote(value)}
    isValid={() => fits(note)} onConfirm={() => onSave(note.trim() || null)} onClose={onClose}>
    <textarea autoFocus aria-label="Your note" rows={4} value={note} onChange={e => setNote(e.target.value)}
      className="block w-full rounded-xl bg-surface px-3 py-2 text-base text-stone-900 ring-1 ring-stone-950/10 outline-none focus:ring-2 focus:ring-brand-500/60" />
  </ActionSheet>
}
