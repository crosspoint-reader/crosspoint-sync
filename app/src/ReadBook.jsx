import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { BookOpen, ChevronRight, Search } from 'lucide-react'
import { filesOnly, notify } from './ui.jsx'
import { downloads, keepBook } from './catalogs.js'
import { listImports } from './importQueue.js'
import { useNativeButton } from './tabbar.js'

const Reader = lazy(() => import('./epub/Reader.jsx'))
export const catalogSearchHref = title => `#/browse/search/${encodeURIComponent(title)}`

// card: the Library's "Open an EPUB" card, styled like the reading cards above it.
export function ReadBook({ session, file, card = false }) {
  const input = useRef(null)
  const [open, setOpen] = useState(null)
  if (file && !/\.epub$/i.test(file.name)) return null
  return <>
    {!file && <input ref={input} type="file" className="hidden" accept={filesOnly('.epub')} aria-label="Choose an EPUB" onChange={e => {
      const selected = e.target.files[0]
      e.target.value = ''
      if (!selected) return
      if (!/\.epub$/i.test(selected.name)) return notify({ error: true, title: 'Choose an EPUB file' })
      // A kept copy lets the book page open it again; reading works without one.
      keepBook(selected).catch(() => {})
      setOpen(selected)
    }} />}
    {card ? <OpenCard onClick={() => input.current.click()} /> : <button type="button" aria-label={file ? `Read ${file.name}` : 'Open EPUB'} onClick={() => file ? setOpen(file) : input.current.click()} className="inline-flex min-h-11 shrink-0 items-center gap-1 text-sm font-semibold text-brand-600">
      <BookOpen className="size-4" /> {file ? 'Read' : 'Open EPUB'}
    </button>}
    {open && <Suspense fallback={<span role="status">Opening…</span>}>
      <Reader session={session} file={open} onClose={() => setOpen(null)} />
    </Suspense>}
  </>
}

function OpenCard({ onClick }) {
  return (
    <button type="button" onClick={onClick} className="mt-5 flex min-h-12 w-full items-center gap-3 rounded-xl border-2 border-dashed border-brand-200 bg-brand-50 px-4 py-3 text-left text-sm font-medium text-stone-800 active:bg-brand-100">
      <BookOpen className="size-5 text-brand-600" />
      <span className="flex-1">Open an EPUB</span>
      <ChevronRight className="size-4 text-brand-600" />
    </button>
  )
}

// Lists the EPUBs on this phone once; the result finds a book's copy, or null when there is none or more than one.
export async function localEpubs() {
  const { matchBook } = await import('./epub/position.js')
  const files = [...await downloads().catch(() => []), ...await listImports().catch(() => [])]
  const epubs = files.filter(f => /\.epub$/i.test(f.name))
  return book => {
    const matches = epubs.filter(f => matchBook([book], { name: f.name, ...f.meta }))
    return matches.length === 1 ? { ...matches[0], document: book.document } : null
  }
}

// The book's EPUB on this phone: undefined while looking (or without a book), null when there is none.
export function useLocalEpub(book) {
  const [file, setFile] = useState()
  useEffect(() => {
    setFile(undefined)
    if (!book) return
    let live = true
    localEpubs().then(find => { if (live) setFile(find(book)) })
    return () => { live = false }
  }, [book])
  return file
}

// The book page's Read button, in the top bar beside the menu (a system button on iOS).
export function TopRead({ session, file }) {
  const [open, setOpen] = useState(null)
  useNativeButton('read', { sfSymbol: 'book', anchor: 'topTrailing', label: 'Read' }, () => setOpen(file))
  return <>
    <button type="button" aria-label={`Read ${file.name}`} onClick={() => setOpen(file)} className="native-hide inline-flex h-11 items-center gap-1.5 rounded-full px-3 text-base font-semibold text-brand-600 transition active:bg-stone-200/70 md:hover:bg-stone-100">
      <BookOpen className="size-5" /> Read
    </button>
    {open && <Suspense fallback={<span role="status">Opening…</span>}>
      <Reader session={session} file={open} onClose={() => setOpen(null)} />
    </Suspense>}
  </>
}

export function OpdsSearch({ book }) {
  const title = book.title || book.filename?.replace(/\.epub$/i, '')
  return title && <a href={catalogSearchHref(title)} className="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-brand-600">
    <Search className="size-4" /> Search in OPDS
  </a>
}
