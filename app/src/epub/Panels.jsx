import { useState } from 'react'
import { ChevronRight, Pencil, Trash2, X } from 'lucide-react'
import { Preferences } from './preferences.jsx'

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
    <div className="flex gap-4">
      <button className="min-h-11 flex-1 text-left" onClick={() => go(link)}>{link.label}</button>
      <button className={action} onClick={async () => {
        if (text) return setText('')
        try { setText(await book.preview(link)) } catch (e) { setText(e.message) }
      }}>{text ? 'Hide' : 'Preview'}</button>
    </div>
    {text && <p className="mb-2 text-sm/6 whitespace-pre-wrap">{text}</p>}
  </div>
}

export default function Panels({ panel, close, open, book, index, links, go, prefs, fonts, change, bookmarks, edit, session, manual, status }) {
  const [percent, setPercent] = useState('')
  const [busy, setBusy] = useState(false)
  return <section className="absolute inset-0 z-10 mx-auto flex max-w-2xl flex-col bg-stone-50 reader-safe text-stone-900" aria-label={panel}>
    <div className="flex items-center border-b border-stone-200 py-2">
      <h2 className="flex-1 font-display text-2xl">{panel}</h2>
      <button autoFocus className="grid size-11 place-items-center" aria-label="Close panel" onClick={close}><X className="size-5" /></button>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-3">
      {panel === 'Reading tools' && <>
        {['Contents', 'Bookmarks', 'Links and footnotes', 'Appearance'].map(name => <button key={name} className="flex min-h-12 w-full items-center justify-between border-b border-stone-200 text-sm" onClick={() => open(name)}>{name}<ChevronRight className="size-4 text-stone-500" /></button>)}
        {session && <>
          <button className={action} disabled={busy} onClick={async () => { setBusy(true); await manual(); setBusy(false) }}>{busy ? 'Syncing…' : 'Sync now'}</button>
          <p className="text-sm text-stone-500" role="status">{status}</p>
        </>}
      </>}
      {panel === 'Appearance' && <Preferences prefs={prefs} fonts={fonts} change={change} />}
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
  </section>
}
