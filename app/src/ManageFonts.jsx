import { useEffect, useRef, useState } from 'react'
import { FileUp, Loader2, Trash2, Type } from 'lucide-react'
import { saveFontFiles } from './fonts/google.js'
import { fontDetails, forgetFont, savedFonts } from './fonts/saved.js'
import { ActionSheet, Card, EmptyState, filesOnly, notify } from './ui.jsx'

// The fonts saved on this phone: add your own files, or delete a family. ReaderFonts sends them to a reader.
export default function ManageFonts() {
  const picker = useRef(null)
  const [fonts, setFonts] = useState() // undefined while loading
  const [error, setError] = useState('')
  const [adding, setAdding] = useState(false)
  const [deleting, setDeleting] = useState(null)
  const reload = () => savedFonts().then((list) => { setFonts(list); setError('') }, (e) => setError(e?.message || String(e)))
  useEffect(() => { reload() }, [])

  async function add(files) {
    setAdding(true)
    try {
      const added = await saveFontFiles(files)
      notify({ title: `Saved ${added.map((f) => f.family).join(', ')}`, detail: 'Pick it in a book under Appearance' })
    } catch (e) {
      notify({ error: true, title: "Couldn't add those fonts", detail: e?.message || String(e) })
    } finally {
      await reload()
      setAdding(false)
    }
  }

  return (
    <>
      <p className="mt-3 text-sm/6 text-stone-500">Fonts saved on this phone, to read books in or send to your reader.</p>
      <input ref={picker} type="file" multiple className="hidden" aria-label="Choose font files" accept={filesOnly('.ttf,.otf')} onChange={(e) => {
        const files = [...e.target.files]
        e.target.value = ''
        if (files.length) add(files)
      }} />
      <Card className="mt-4 divide-y divide-stone-100">
        {error ? <p role="alert" className="px-5 py-4 text-sm text-red-600">Couldn&apos;t list your fonts: {error}</p>
          : !fonts ? <Loader2 aria-label="Loading" className="mx-auto my-6 size-5 motion-safe:animate-spin text-stone-400" />
          : !fonts.length ? <EmptyState compact icon={Type} title="No fonts yet">Add .ttf or .otf files to read your books in them.</EmptyState>
          : fonts.map((font) => (
            <div key={font.family} className="flex min-h-13 items-center gap-3 py-2 pr-2 pl-5">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-base text-stone-900">{font.family}</span>
                <span className="block text-xs/5 text-stone-500">{fontDetails(font)}</span>
              </span>
              <button type="button" disabled={adding} onClick={() => setDeleting(font.family)} aria-label={`Delete ${font.family}`} className="grid size-11 shrink-0 place-items-center rounded-full text-stone-500 active:bg-stone-100 disabled:opacity-40">
                <Trash2 className="size-4" />
              </button>
            </div>
          ))}
        <button type="button" disabled={adding} onClick={() => picker.current.click()} className="flex min-h-13 w-full items-center gap-3 px-5 py-3 text-left text-base font-medium text-brand-600 active:bg-stone-100 disabled:opacity-50">
          {adding ? <Loader2 className="size-5 motion-safe:animate-spin" /> : <FileUp className="size-5" strokeWidth={1.75} />}
          {adding ? 'Adding…' : 'Add font files'}
        </button>
      </Card>
      <p role="status" className="sr-only">{adding && 'Adding…'}</p>
      {deleting && (
        <ActionSheet title={`Delete ${deleting}?`} actionLabel="Delete" pendingLabel="Deleting…" danger onClose={() => setDeleting(null)} onConfirm={() => forgetFont(deleting).then(reload)}>
          Books in this font will use a standard one. A copy on your reader stays there.
        </ActionSheet>
      )}
    </>
  )
}
