import { useEffect, useState } from 'react'
import { ChevronRight, Pencil, Trash2, X } from 'lucide-react'
import { saveFile, savedMessage } from '../shareCard.js'
import { Toggle } from '../ui.jsx'
import { dictionaries, importDictionary, lookup } from './dictionary.js'
import { kindleEntry } from './annotations.js'
import { defineWord } from './platform.js'
import { Preferences } from './preferences.jsx'

const action = 'min-h-11 text-sm font-semibold text-brand-700 disabled:opacity-50'
const field = 'h-11 min-w-0 flex-1 rounded-xl bg-surface px-3 text-base ring-1 ring-stone-950/10'

function Dictionary({ selected }) {
  const [word, setWord] = useState(selected)
  const [names, setNames] = useState([])
  const [name, setName] = useState('')
  const [message, setMessage] = useState('')
  const [result, setResult] = useState('')
  const reload = async () => {
    const list = await dictionaries('getAllKeys')
    setNames(list)
    const preferred = localStorage.getItem('crosspoint-dictionary')
    setName(list.includes(preferred) ? preferred : preferred === '' ? '' : list[0] || '')
  }
  useEffect(() => { reload().catch(e => setMessage(e.message)) }, [])
  async function run() {
    setMessage('')
    setResult('')
    try {
      if (name) setResult(lookup(await dictionaries('get', name), word))
      else if (!await defineWord(word)) setMessage('No dictionary app available. Import a StarDict dictionary below.')
    } catch (e) { setMessage(e.message) }
  }
  return <div className="space-y-4">
    <form className="flex gap-3" onSubmit={e => { e.preventDefault(); run() }}>
      <input aria-label="Word" placeholder="Word" className={field} maxLength={200} value={word} onChange={e => setWord(e.target.value)} />
      <button className={action} disabled={!word.trim()}>Look up</button>
    </form>
    <div className="flex gap-2">
      <select aria-label="Dictionary" className={field} value={name} onChange={e => { setName(e.target.value); localStorage.setItem('crosspoint-dictionary', e.target.value) }}>
        <option value="">System dictionary</option>
        {names.map(n => <option key={n}>{n}</option>)}
      </select>
      {name && <button aria-label="Remove dictionary" className="grid size-11 place-items-center" onClick={async () => {
        try { await dictionaries('delete', name); await reload() } catch (e) { setMessage(e.message) }
      }}><Trash2 className="size-4" /></button>}
    </div>
    {message && <p role="alert">{message}</p>}
    {result && <p role="status" className="whitespace-pre-wrap">{result}</p>}
    <label className="block text-sm">Import a StarDict ZIP or TAR archive, or select the dictionary files together.
      <input className="mt-2 block min-h-11 w-full" type="file" multiple onChange={async e => {
        try {
          const dict = await importDictionary([...e.target.files])
          await dictionaries('put', dict)
          await reload()
          setName(dict.name)
          localStorage.setItem('crosspoint-dictionary', dict.name)
          setMessage('')
        } catch (error) { setMessage(error.message) }
      }} />
    </label>
  </div>
}

function MarkRow({ item, edit, go }) {
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(item.name || '')
  const label = item.name || item.summary || item.text || 'Bookmark'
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
    <button aria-label={item.xpath ? 'Remove bookmark' : 'Remove highlight'} className="grid size-11 place-items-center" onClick={() => edit({ id: item.id, deleted: 1 })}><Trash2 className="size-4" /></button>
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

export default function Panels({ panel, close, open, book, index, links, go, prefs, fonts, change, bookmarks, clips, edit, selected, session, syncClips, toggleClips, append, toggleAppend, manual, status }) {
  const [message, setMessage] = useState('')
  const [percent, setPercent] = useState('')
  const [busy, setBusy] = useState(false)
  const items = panel === 'Bookmarks' ? bookmarks : clips
  return <section className="absolute inset-0 z-10 mx-auto flex max-w-2xl flex-col bg-stone-50 reader-safe text-stone-900" aria-label={panel}>
    <div className="flex items-center border-b border-stone-200 py-2">
      <h2 className="flex-1 font-display text-2xl">{panel}</h2>
      <button autoFocus className="grid size-11 place-items-center" aria-label="Close panel" onClick={close}><X className="size-5" /></button>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-3">
      {panel === 'Reading tools' && <>
        {['Contents', 'Bookmarks', 'Highlights', 'Links and footnotes', 'Dictionary', 'Appearance'].map(name => <button key={name} className="flex min-h-12 w-full items-center justify-between border-b border-stone-200 text-sm" onClick={() => open(name)}>{name}<ChevronRight className="size-4 text-stone-500" /></button>)}
        {session && <>
          <div className="mt-4 flex min-h-12 items-center justify-between text-sm">Sync highlights<Toggle label="Sync highlights" checked={syncClips} onChange={toggleClips} /></div>
          <button className={action} disabled={busy} onClick={async () => { setBusy(true); await manual(); setBusy(false) }}>{busy ? 'Syncing…' : 'Sync now'}</button>
          <p className="text-sm text-stone-500" role="status">{status}</p>
        </>}
      </>}
      {panel === 'Appearance' && <Preferences prefs={prefs} fonts={fonts} change={change} />}
      {panel === 'Dictionary' && <Dictionary selected={selected} />}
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
      {['Bookmarks', 'Highlights'].includes(panel) && <>
        {!items.length && <p className="text-sm text-stone-500">{panel === 'Bookmarks' ? 'Use the bookmark button to save a place.' : 'Select text in the book to highlight it.'}</p>}
        {items.map(item => <MarkRow key={item.id} item={item} edit={item => edit(panel === 'Bookmarks' ? 'bookmarks' : 'clippings', item)} go={go} />)}
        {panel === 'Highlights' && <div className="flex min-h-14 items-center justify-between gap-3 text-sm">
          <span>Append new highlights to My Clippings.txt<span className="block text-xs text-stone-500">Saves a plain text copy outside the app for this book.</span></span>
          <Toggle label="Append new highlights to My Clippings.txt" checked={append} onChange={toggleAppend} />
        </div>}
        {panel === 'Highlights' && !!items.length && <button className={action} onClick={async () => {
          const text = items.map(c => kindleEntry(book, c)).join('')
          try { setMessage(savedMessage(await saveFile(new Blob([text], { type: 'text/plain' }), 'My Clippings.txt'))) } catch (e) { setMessage(String(e)) }
        }}>Export My Clippings.txt</button>}
        {message && <p role="status">{message}</p>}
      </>}
    </div>
  </section>
}
