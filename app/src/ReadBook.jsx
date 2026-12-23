import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { BookOpen, FolderOpen, Plus, Search } from 'lucide-react'
import { MenuList, filesOnly, notify } from './ui.jsx'
import { downloads, keepBook } from './catalogs.js'
import { listImports } from './importQueue.js'
import { useNativeButton } from './tabbar.js'
import { matchBook } from './epub/position.js'

const loadReader = () => import('./epub/Reader.jsx')
const Reader = lazy(loadReader)
// The reader over the current page, for pages that open it themselves.
export const preloadReader = loadReader
export function ReaderSheet({ session, file, onClose, onOpen }) {
  return <Suspense fallback={null}><Reader session={session} file={file} onClose={onClose} onOpen={onOpen} /></Suspense>
}
export const catalogSearchHref = title => `#/browse/search/${encodeURIComponent(title)}`

const isEpub = file => /\.epub$/i.test(file.name)
export const libraryMatchKey = books => books?.map((b) => [b.document, b.filename, b.title, b.author].join('\n')).join('\n')
// A file input's change handler: an EPUB goes to pick, any other file gets a notice.
const pickEpub = pick => e => {
  const selected = e.target.files[0]
  e.target.value = ''
  if (!selected) return
  if (!isEpub(selected)) return notify({ error: true, title: 'Choose an EPUB file' })
  pick(selected)
}

// Read for an EPUB on this phone; nothing for other files.
export function ReadBook({ session, file, onRead }) {
  const [open, setOpen] = useState(null)
  useEffect(() => { loadReader() }, [])
  if (!isEpub(file)) return null
  return <>
    <button type="button" aria-label={`Read ${file.name}`} onClick={() => onRead ? onRead(file) : setOpen(file)} className="inline-flex min-h-11 shrink-0 items-center gap-1 text-sm font-semibold text-brand-600">
      <BookOpen className="size-4" /> Read
    </button>
    {!onRead && open && <ReaderSheet session={session} file={open} onClose={() => setOpen(null)} />}
  </>
}

// The book page's main button, when its EPUB is on this phone.
export function ReadButton({ file, onRead }) {
  return (
    <button type="button" aria-label={`Read ${file.name}`} onClick={() => onRead(file)} className="mt-4 flex h-12.5 w-full items-center justify-center rounded-full bg-brand-500 text-base font-semibold text-white shadow-sm transition active:scale-[0.98] active:bg-brand-600 md:max-w-sm">
      Read
    </button>
  )
}

// Opens any EPUB from Files.
export function OpenEpub({ session }) {
  const input = useRef(null)
  const [open, setOpen] = useState(null)
  return <>
    <input ref={input} type="file" className="hidden" accept={filesOnly('.epub')} aria-label="Choose an EPUB" onChange={pickEpub(selected => {
      setOpen(selected)
    })} />
    <button type="button" onClick={() => input.current.click()} className="mt-3 flex min-h-13 w-full items-center gap-3 rounded-xl bg-surface px-5 py-3 text-left text-base text-brand-600 active:bg-stone-100">
      <span className="flex-1">Open an EPUB</span>
      <Plus className="size-4" />
    </button>
    {/* A copy kept with the book it opened as lets that book's page find it again; reading works without one. */}
    {open && <ReaderSheet session={session} file={open} onClose={() => setOpen(null)} onOpen={book => keepBook(open, book).catch(() => {})} />}
  </>
}

// Every EPUB on this phone: downloaded or opened here, and those waiting to be sent.
export async function epubFiles() {
  const kept = await downloads().catch(() => [])
  const queued = await listImports().catch(() => [])
  // A shared EPUB stays in Send's queue after its copy is kept for reading.
  return [...kept, ...queued.filter(f => !kept.some(copy => copy.name === f.name && copy.size === f.size))].filter(isEpub)
}
export const epubTitle = file => file.meta?.title || file.name.replace(/\.epub$/i, '')
// The library book a file on this phone belongs to, if there is one.
export const libraryBook = (books, file) =>
  file.meta?.document ? books.find(b => b.document === file.meta.document) : matchBook(books, { name: file.name, ...file.meta })

// Lists the EPUBs on this phone once; the result finds a book's copy, or null when there is none or more than one.
export async function localEpubs() {
  const epubs = await epubFiles()
  return (book, library) => {
    const matches = epubs.filter(f => {
      // A file kept from Files for a library book is that book, even beside another edition.
      if (f.meta?.document) return f.meta.document === book.document
      const match = matchBook(library ?? [book], { name: f.name, ...f.meta })
      return match && (!library || match.document === book.document)
    })
    return matches.length === 1 ? { ...matches[0], document: book.document } : null
  }
}

// The book's EPUB on this phone: undefined while looking (or without a book), null when there is none.
// again: change it to look again, e.g. after a copy was added.
export function useLocalEpub(book, again = 0, books) {
  const [file, setFile] = useState()
  // A saved position replaces the book object; look again only when the book itself changes.
  const id = book ? libraryMatchKey([book]) : ''
  const libraryId = libraryMatchKey(books)
  const latest = useRef()
  latest.current = [book, books]
  useEffect(() => setFile(undefined), [id])
  useEffect(() => {
    if (!id) return
    let live = true
    localEpubs().then(find => { if (live) setFile(find(...latest.current)) })
    return () => { live = false }
  }, [id, libraryId, again])
  return file
}

// The book page's book button, in the top bar beside the menu (a system button on iOS).
// It offers to add the file from Files or to search the OPDS catalogs for the title.
// With the EPUB on this phone ReadButton takes over; this stays mounted for a reader it opened.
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
  const tap = () => setMenu(m => !m)
  useNativeButton('read', {
    sfSymbol: 'book', anchor: 'topTrailing', label: 'Get this book', hidden: !!file,
    menu: entries.map(({ id, title, sfSymbol }) => ({ id, title, sfSymbol })),
  }, tap, id => entries.find(e => e.id === id)?.run())
  return <div className="relative">
    <input ref={input} type="file" className="hidden" accept={filesOnly('.epub')} aria-label="Choose this book's EPUB" onChange={pickEpub(selected => {
      keepBook(selected, { title: book.title, author: book.author, document: book.document }).then(onAdded, () => {})
      // Read and sync it as this book, whatever the file is called.
      selected.document = book.document
      setOpen(selected)
    })} />
    {!file && <button type="button" aria-label="Get this book" aria-haspopup="menu" aria-expanded={menu} onClick={tap} className="native-hide inline-flex h-11 items-center gap-1.5 rounded-full px-3 text-base font-semibold text-brand-600 transition active:bg-stone-200/70 md:hover:bg-stone-100">
      <BookOpen className="size-5" /> Get
    </button>}
    {menu && !file && <MenuList entries={entries} onClose={() => setMenu(false)} width="w-56" />}
    {open && <ReaderSheet session={session} file={open} onClose={() => setOpen(null)} />}
  </div>
}
