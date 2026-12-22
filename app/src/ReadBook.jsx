import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { BookOpen, ChevronRight, FolderOpen, Search } from 'lucide-react'
import { filesOnly, notify } from './ui.jsx'
import { downloads, keepBook } from './catalogs.js'
import { listImports } from './importQueue.js'
import { useNativeButton } from './tabbar.js'

const loadReader = () => import('./epub/Reader.jsx')
const Reader = lazy(loadReader)
// The reader over the current page, for pages that open it themselves.
export const preloadReader = loadReader
export function ReaderSheet({ session, file, onClose }) {
  return <Suspense fallback={null}><Reader session={session} file={file} onClose={onClose} /></Suspense>
}
export const catalogSearchHref = title => `#/browse/search/${encodeURIComponent(title)}`

// card: the Library's "Open an EPUB" card, styled like the reading cards above it.
export function ReadBook({ session, file, card = false }) {
  const input = useRef(null)
  const [open, setOpen] = useState(null)
  useEffect(() => { if (file) loadReader() }, [file])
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
    {open && <Suspense fallback={null}>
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
// again: change it to look again, e.g. after a copy was added.
export function useLocalEpub(book, again = 0) {
  const [file, setFile] = useState()
  // A saved position replaces the book object; look again only when the book itself changes.
  const id = book ? [book.document, book.filename, book.title, book.author].join('\n') : ''
  const latest = useRef(book)
  latest.current = book
  useEffect(() => setFile(undefined), [id])
  useEffect(() => {
    if (!id) return
    let live = true
    localEpubs().then(find => { if (live) setFile(find(latest.current)) })
    return () => { live = false }
  }, [id, again])
  return file
}

// The book page's book button, in the top bar beside the menu (a system button on iOS).
// With the EPUB on this phone it opens the reader; without, it offers to add the
// file from Files or to search the OPDS catalogs for the title.
export function TopRead({ session, book, file, onAdded }) {
  const input = useRef(null)
  const [open, setOpen] = useState(null)
  const [menu, setMenu] = useState(false)
  // Loaded ahead, so Read opens the reader without a wait.
  useEffect(() => { if (file) loadReader() }, [file])
  const title = book.title || book.filename?.replace(/\.epub$/i, '')
  const entries = [
    { id: 'files', title: 'Add from Files', Icon: FolderOpen, sfSymbol: 'folder', run: () => input.current.click() },
    title && { id: 'opds', title: 'Search in OPDS', Icon: Search, sfSymbol: 'magnifyingglass', run: () => { location.hash = catalogSearchHref(title) } },
  ].filter(Boolean)
  const tap = () => file ? setOpen(file) : setMenu(m => !m)
  useNativeButton('read', {
    sfSymbol: 'book', anchor: 'topTrailing', label: file ? 'Read' : 'Get this book',
    menu: file ? [] : entries.map(({ id, title, sfSymbol }) => ({ id, title, sfSymbol })),
  }, tap, id => entries.find(e => e.id === id)?.run())
  return <div className="relative">
    <input ref={input} type="file" className="hidden" accept={filesOnly('.epub')} aria-label="Choose this book's EPUB" onChange={e => {
      const selected = e.target.files[0]
      e.target.value = ''
      if (!selected) return
      if (!/\.epub$/i.test(selected.name)) return notify({ error: true, title: 'Choose an EPUB file' })
      keepBook(selected, { title: book.title, author: book.author }).then(onAdded, () => {})
      // Read and sync it as this book, whatever the file is called.
      selected.document = book.document
      setOpen(selected)
    }} />
    <button type="button" aria-label={file ? `Read ${file.name}` : 'Get this book'} aria-haspopup={file ? undefined : 'menu'} aria-expanded={file ? undefined : menu} onClick={tap} className="native-hide inline-flex h-11 items-center gap-1.5 rounded-full px-3 text-base font-semibold text-brand-600 transition active:bg-stone-200/70 md:hover:bg-stone-100">
      <BookOpen className="size-5" /> {file ? 'Read' : 'Get'}
    </button>
    {menu && <>
      <div className="fixed inset-0 z-30" onClick={() => setMenu(false)} />
      <div role="menu" className="native-menu absolute top-12 right-0 z-30 w-56 divide-y divide-stone-100 overflow-hidden rounded-xl bg-surface shadow-lg ring-1 ring-stone-950/10">
        {entries.map(({ id, title, Icon, run }) => (
          <button key={id} type="button" role="menuitem" onClick={() => { setMenu(false); run() }} className="flex w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium text-stone-800 active:bg-stone-50 md:hover:bg-stone-50">
            <Icon className="size-4 text-stone-400" /> {title}
          </button>
        ))}
      </div>
    </>}
    {open && <Suspense fallback={null}>
      <Reader session={session} file={open} onClose={() => setOpen(null)} />
    </Suspense>}
  </div>
}
