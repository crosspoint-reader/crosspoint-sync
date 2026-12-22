import { useState } from 'react'
import { ChevronDown, Pencil, Trash2 } from 'lucide-react'
import { Sheet } from '../ui.jsx'
import { Preferences, appearanceGroups } from './preferences.jsx'

const action = 'min-h-11 text-sm font-semibold text-brand-700 disabled:opacity-50'
const field = 'h-11 min-w-0 flex-1 rounded-xl bg-surface px-3 text-base ring-1 ring-stone-950/10'

function MarkRow({ item, edit, go }) {
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(item.name || '')
  const label = item.name || item.summary || 'Bookmark'
  return <div className="flex items-center gap-1 border-b border-stone-200 py-2">
    {editing ? <form className="flex min-w-0 flex-1 gap-2" onSubmit={e => { e.preventDefault(); edit({ ...item, name }); setEditing(false) }}>
      <input aria-label="Bookmark name" autoFocus value={name} onChange={e => setName(e.target.value)} className={field} />
      <button className={action} disabled={new TextEncoder().encode(name).length > 128}>Save</button>
    </form> : <>
      <button className="min-h-11 min-w-0 flex-1 text-left text-sm wrap-anywhere" onClick={() => go(item)}>
        <span className="line-clamp-3">{label}</span>
        <span className="text-xs text-stone-500">{item.xpath ? Math.round(item.percentage * 100) + '%' : item.chapter}</span>
      </button>
      {item.xpath && <button aria-label="Rename bookmark" className="grid size-11 place-items-center" onClick={() => setEditing(true)}><Pencil className="size-4" /></button>}
    </>}
    <button aria-label="Remove bookmark" className="grid size-11 place-items-center" onClick={() => edit({ id: item.id, deleted: 1 })}><Trash2 className="size-4" /></button>
  </div>
}

function Preview({ link, book, go }) {
  const [text, setText] = useState('')
  return <div className="border-b border-stone-200 py-2">
    <div className="flex items-center gap-2">
      <button className="min-h-11 flex-1 text-left" onClick={() => go(link)}>{link.label}</button>
      <button aria-label="Preview" aria-expanded={!!text} className="grid size-11 shrink-0 place-items-center text-stone-500" onClick={async () => {
        if (text) return setText('')
        try { setText(await book.preview(link)) } catch (e) { setText(e.message) }
      }}><ChevronDown className={`size-5 transition-transform ${text ? 'rotate-180' : ''}`} /></button>
    </div>
    {text && <p className="mb-2 text-sm/6 whitespace-pre-wrap">{text}</p>}
  </div>
}

// Each reader panel opens as the app's bottom sheet.
export default function Panels({ panel, close, book, index, links, go, prefs, fonts, change, bookmarks, edit, duo }) {
  const [percent, setPercent] = useState('')
  const [more, setMore] = useState(false)
  return <Sheet title={panel} onClose={close} onBack={more ? () => setMore(false) : undefined}>
    <div className="mt-3">
      {appearanceGroups.includes(panel) && <Preferences group={panel} prefs={prefs} fonts={fonts} change={change} duo={duo} more={more} setMore={setMore} />}
      {panel === 'Contents' && <>
        <form className="mb-4 flex gap-3" onSubmit={e => {
          e.preventDefault()
          const percentage = +percent / 100
          go({ index: Math.min(book.chapters.length - 1, Math.floor(percentage * book.chapters.length)), position: { percentage } })
        }}>
          <input className={field} aria-label="Book percentage" placeholder="Book percentage" type="number" min="0" max="100" required value={percent} onChange={e => setPercent(e.target.value)} />
          <button className={action}>Go to %</button>
        </form>
        {book.toc.map((entry, i) => <button key={i} className={`block min-h-12 w-full border-b border-stone-200 py-2 text-left text-sm ${index === entry.index ? 'font-bold text-brand-700' : ''}`} onClick={() => go(entry)}>{entry.label}</button>)}
      </>}
      {panel === 'Links and footnotes' && (links.length ? links.map((link, i) => <Preview key={i} link={link} book={book} go={go} />) : <p>No links in this chapter.</p>)}
      {panel === 'Bookmarks' && <>
        {!bookmarks.length && <p className="text-sm text-stone-500">Use the bookmark button to save a place.</p>}
        {bookmarks.map(item => <MarkRow key={item.id} item={item} edit={edit} go={go} />)}
      </>}
    </div>
  </Sheet>
}
