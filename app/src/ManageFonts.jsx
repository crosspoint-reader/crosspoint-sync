import { useEffect, useRef, useState } from 'react'
import { Loader2, Trash2, Type } from 'lucide-react'
import { deleteSavedFont } from './epub/preferences.jsx'
import { saveFontFiles, saveSystemFont, systemFonts } from './fonts/google.js'
import { findFont, fontDetails, isPrebuilt, savedFonts } from './fonts/saved.js'
import { ActionSheet, AddButton, Card, EmptyState, filesOnly, notify } from './ui.jsx'

// The fonts saved on this phone: add your own files, or delete a family. ReaderFonts sends them to a reader.
export default function ManageFonts() {
  const picker = useRef(null)
  const [fonts, setFonts] = useState() // undefined while loading
  const [error, setError] = useState('')
  const [system, setSystem] = useState([]) // the fonts that came with an Android phone
  const [adding, setAdding] = useState('') // what is being added: a family of the phone, or 'files'
  const [deleting, setDeleting] = useState(null)
  const reload = () => savedFonts().then((list) => { setFonts(list); setError('') }, (e) => setError(e?.message || String(e)))
  useEffect(() => {
    reload()
    systemFonts().then(setSystem, () => {})
  }, [])

  async function add(what, save) {
    setAdding(what)
    try {
      const added = await save()
      notify({ title: `Saved ${added.map((f) => f.family).join(', ')}`, detail: 'Pick it in a book under Appearance' })
    } catch (e) {
      notify({ error: true, title: "Couldn't add those fonts", detail: e?.message || String(e) })
    } finally {
      await reload()
      setAdding('')
    }
  }

  return (
    <>
      <p className="mt-3 text-sm/6 text-stone-500">You can add .ttf and .otf fonts and use them in the app or on your e-reader.</p>
      <input ref={picker} type="file" multiple className="hidden" aria-label="Choose font files" accept={filesOnly('.ttf,.otf')} onChange={(e) => {
        const files = [...e.target.files]
        e.target.value = ''
        if (files.length) add('files', () => saveFontFiles(files))
      }} />
      <Card className="mt-4 divide-y divide-stone-100">
        {error ? <p role="alert" className="px-5 py-4 text-sm text-red-600">Couldn&apos;t list your fonts: {error}</p>
          : !fonts ? <Loader2 aria-label="Loading" className="mx-auto my-6 size-5 motion-safe:animate-spin text-stone-400" />
          : !fonts.length ? <EmptyState compact icon={Type} title="No fonts yet" />
          : fonts.map((font) => (
            <div key={font.family} className="flex min-h-13 items-center gap-3 py-2 pr-2 pl-5">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-base text-stone-900">{font.family}</span>
                <span className="block text-xs/5 text-stone-500">{fontDetails(font)}</span>
              </span>
              <button type="button" disabled={!!adding} onClick={() => setDeleting(font.family)} aria-label={`Delete ${font.family}`} className="grid size-11 shrink-0 place-items-center rounded-full text-stone-500 active:bg-stone-100 disabled:opacity-40">
                <Trash2 className="size-4" />
              </button>
            </div>
          ))}
      </Card>
      <AddButton busy={adding === 'files'} disabled={!!adding} onClick={() => picker.current.click()}>{adding === 'files' ? 'Adding…' : 'Add font files'}</AddButton>
      <p role="status" className="sr-only">{adding && 'Adding…'}</p>
      {system.length > 0 && <>
        <h2 className="mt-8 font-display text-xl font-semibold text-stone-900">Came with This Phone</h2>
        <p className="mt-1 text-sm/6 text-stone-500">Add one to read books in it.</p>
        <Card className="mt-3 divide-y divide-stone-100">
          {system.map((font) => {
            const copy = findFont(fonts ?? [], font.family)
            const saved = !!copy && !isPrebuilt(copy) // a book cannot use a .cpfont
            return (
              <div key={font.family} className="flex min-h-13 items-center gap-3 py-1 pr-2 pl-5">
                <span className="min-w-0 flex-1 truncate text-base text-stone-900">{font.family}</span>
                <button type="button" disabled={!!adding || !fonts || saved} onClick={() => add(font.family, () => saveSystemFont(font))} aria-label={`${saved ? 'Added' : 'Add'} ${font.family}`} className={`grid h-11 min-w-11 shrink-0 place-items-center rounded-full px-3 text-sm font-semibold active:bg-stone-100 ${saved ? 'text-stone-500' : 'text-brand-600 disabled:opacity-50'}`}>
                  {adding === font.family ? <Loader2 aria-label="Adding" className="size-4 motion-safe:animate-spin" /> : saved ? 'Added' : 'Add'}
                </button>
              </div>
            )
          })}
        </Card>
      </>}
      {deleting && (
        <ActionSheet title={`Delete ${deleting}?`} actionLabel="Delete" pendingLabel="Deleting…" danger onClose={() => setDeleting(null)} onConfirm={() => deleteSavedFont(deleting).then(reload)}>
          Books in this font will use a standard one. A copy on your reader stays there.
        </ActionSheet>
      )}
    </>
  )
}
