import { Component, lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { BookOpen, FolderOpen, Search } from 'lucide-react'
import { AddButton, MenuList, filesOnly, notify } from './ui.jsx'
import { isApp } from './api.js'
import { downloads, epubCover, keepBook, removeDownload } from './catalogs.js'
import { listImports, removeImport } from './importQueue.js'
import { useNativeButton } from './tabbar.js'
import { t } from './i18n.js'
import { fileDocument, matchBook } from './epub/position.js'

const loadReader = () => import('./epub/Reader.jsx')
const Reader = lazy(loadReader)
// Without this, an error while the reader draws a page would leave the whole app blank.
class CloseOnError extends Component {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(error) {
    notify({ error: true, title: t('reading.closedByError'), detail: String(error?.message ?? error) })
    this.props.onClose()
  }
  render() { return this.state.failed ? null : this.props.children }
}
// The reader over the current page, for pages that open it themselves.
export const preloadReader = loadReader
export function ReaderSheet({ session, file, onClose, onOpen }) {
  return <CloseOnError onClose={onClose}><Suspense fallback={null}><Reader session={session} file={file} onClose={onClose} onOpen={onOpen} /></Suspense></CloseOnError>
}
export const catalogSearchHref = title => `#/browse/search/${encodeURIComponent(title)}`

export const isEpub = file => /\.epub$/i.test(file.name)
export const libraryMatchKey = books => books?.map((b) => [b.document, b.filename, b.title, b.author].join('\n')).join('\n')
// A file input's change handler: an EPUB goes to pick, any other file gets a notice.
const pickEpub = pick => e => {
  const selected = e.target.files[0]
  e.target.value = ''
  if (!selected) return
  if (!isEpub(selected)) return notify({ error: true, title: t('reading.chooseEpubFile') })
  pick(selected)
}

// Read for an EPUB on this phone; nothing for other files.
export function ReadBook({ session, file, onRead }) {
  const [open, setOpen] = useState(null)
  useEffect(() => { loadReader() }, [])
  if (!isEpub(file)) return null
  return <>
    <button type="button" aria-label={t('reading.readFile', { name: file.name })} onClick={() => onRead ? onRead(file) : setOpen(file)} className="inline-flex min-h-11 shrink-0 items-center gap-1 text-sm font-semibold text-brand-600">
      <BookOpen className="size-4" /> {t('reading.read')}
    </button>
    {!onRead && open && <ReaderSheet session={session} file={open} onClose={() => setOpen(null)} />}
  </>
}

// The book page's main button, when its EPUB is on this phone.
export function ReadButton({ file, onRead }) {
  return (
    <button type="button" aria-label={t('reading.readFile', { name: file.name })} onClick={() => onRead(file)} className="mt-4 flex h-12.5 w-full items-center justify-center rounded-full bg-brand-500 text-base font-semibold text-white shadow-sm transition active:scale-[0.98] active:bg-brand-600 md:max-w-sm">
      {t('reading.read')}
    </button>
  )
}

// Opens any EPUB from Files.
export function OpenEpub({ session }) {
  const input = useRef(null)
  const [open, setOpen] = useState(null)
  return <>
    <input ref={input} type="file" className="hidden" accept={filesOnly('.epub')} aria-label={t('reading.chooseEpub')} onChange={pickEpub(selected => {
      setOpen(selected)
    })} />
    <AddButton onClick={() => input.current.click()}>{t('reading.openEpub')}</AddButton>
    {/* A copy kept with the book it opened as lets that book's page find it again; reading works without one. */}
    {open && <ReaderSheet session={session} file={open} onClose={() => setOpen(null)} onOpen={book => keepBook(open, book).catch(() => {})} />}
  </>
}

const isSameFile = (a, b) => a.name === b.name && a.size === b.size
// Every EPUB on this phone: downloaded or opened here, and those waiting to be sent.
export async function epubFiles() {
  const kept = await downloads().catch(() => [])
  const queued = await listImports().catch(() => [])
  // A shared EPUB stays in Send's queue after its copy is kept for reading.
  return [...kept, ...queued.filter(f => !kept.some(copy => isSameFile(copy, f)))].filter(isEpub)
}
export const epubTitle = file => file.meta?.title || file.name.replace(/\.epub$/i, '')
// The library book a file on this phone belongs to, if there is one.
export const libraryBook = (books, file) =>
  file.meta?.document ? books.find(b => b.document === file.meta.document) : matchBook(books, { name: file.name, ...file.meta })

// Covers picked by hand, by document. The library lists a book's cover only once it is read, so this keeps
// the picked one for a file you have not read yet.
const PICKED = 'crosspoint-picked-covers'
const pickedCovers = () => { try { return JSON.parse(localStorage.getItem(PICKED)) ?? {} } catch { return {} } }
// url: null goes back to the file's own cover.
export function rememberCover(document, url) {
  try { localStorage.setItem(PICKED, JSON.stringify({ ...pickedCovers(), [document]: url ?? undefined })) } catch { /* storage unavailable */ }
}

// What Cover, a list row and the book page need for a file: its library book, else what the file says about itself.
// A book in the library (it has a status) has its cover there; for others the file's own comes before one the server found.
export function fileBook(file, book) {
  const document = fileDocument(file.name)
  return {
    document, author: file.meta?.author, ...book, title: book?.title || book?.filename || epubTitle(file),
    cover_url: (book?.status && book.cover_url) || pickedCovers()[document] || file.cover || file.meta?.cover || book?.cover_url,
  }
}
let lastFiles = null // Shown at once when the Library opens again.
// The EPUBs on this phone with the covers inside them, once listed; none on the web.
export function usePhoneFiles() {
  const [files, setFiles] = useState(lastFiles)
  useEffect(() => {
    if (!isApp) return
    let live = true
    const list = async () => {
      const found = await epubFiles()
      const covers = await Promise.all(found.map(epubCover))
      if (!live) return
      lastFiles = found.map((file, i) => ({ ...file, cover: covers[i] }))
      setFiles(lastFiles)
    }
    list()
    // A book opened from Files is kept while this page stays mounted.
    const events = ['crosspoint-downloads-changed', 'crosspoint-imports-changed']
    events.forEach((e) => window.addEventListener(e, list))
    return () => { live = false; events.forEach((e) => window.removeEventListener(e, list)) }
  }, [])
  return files
}

// The library, where a book on this phone has the cover inside its file until the server knows one.
export function usePhoneCovers(books) {
  const files = usePhoneFiles()
  return useMemo(() => {
    if (!books || !files) return books
    const covers = new Map(files.map((f) => [libraryBook(books, f)?.document, f.cover || f.meta?.cover]))
    return books.map((b) => (b.cover_url || !covers.get(b.document) ? b : { ...b, cover_url: covers.get(b.document) }))
  }, [books, files])
}
// The EPUB on this phone that your account does not know yet, by its document: undefined while looking, null when there is none.
export function useNewFile(document) {
  const [file, setFile] = useState()
  useEffect(() => {
    setFile(undefined)
    if (!document) return
    let live = true
    const find = async () => {
      const found = (await epubFiles()).find(f => fileDocument(f.name) === document)
      const cover = found && await epubCover(found)
      if (live) setFile(found ? { ...found, cover } : null)
    }
    find()
    return () => { live = false }
  }, [document])
  return file
}

export const isCopyOf = (book, books) => f => (libraryBook(books, f)?.document ?? fileDocument(f.name)) === book.document
// Every copy of a book on this phone, also one that waits in Send beside its kept copy.
// strict: fails when the files cannot be listed, instead of finding none.
export async function bookFiles(book, books, strict = false) {
  const list = files => strict ? files : files.catch(() => [])
  const kept = (await list(downloads())).filter(isEpub).filter(isCopyOf(book, books))
  const queued = (await list(listImports())).filter(f => isEpub(f) && (isCopyOf(book, books)(f) || kept.some(copy => isSameFile(copy, f))))
  // Send's first: some are found only by their kept copy, also when removing is tried again.
  return [...queued, ...kept]
}
export async function removeFiles(files) {
  try {
    for (const f of files) await (f.id ? removeImport(f.id) : removeDownload(f.name))
  } finally {
    // A file can be gone even when removing it reports an error.
    window.dispatchEvent(new Event('crosspoint-downloads-changed'))
  }
}

// Lists the EPUBs on this phone once; the result finds a book's copy: the newest one saved for this book (the list is
// newest first), else the only one that looks like it. Null when there is none, or several that look like it.
export async function localEpubs() {
  const epubs = await epubFiles()
  return (book, library) => {
    const matches = epubs.filter(f => {
      // A file kept from Files for a library book is that book, even beside another edition.
      if (f.meta?.document) return f.meta.document === book.document
      const match = matchBook(library ?? [book], { name: f.name, ...f.meta })
      return match && (!library || match.document === book.document)
    })
    const copy = matches.find(f => f.meta?.document) ?? (matches.length === 1 ? matches[0] : null)
    return copy && { ...copy, document: book.document }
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
    { id: 'files', title: t('reading.addFromFiles'), Icon: FolderOpen, sfSymbol: 'folder', run: () => input.current.click() },
    title && { id: 'opds', title: t('reading.searchOpds'), Icon: Search, sfSymbol: 'magnifyingglass', run: () => { location.hash = catalogSearchHref(title) } },
  ].filter(Boolean)
  const tap = () => setMenu(m => !m)
  useNativeButton('read', {
    sfSymbol: 'book', anchor: 'topTrailing', label: t('reading.getBook'), hidden: !!file,
    menu: entries.map(({ id, title, sfSymbol }) => ({ id, title, sfSymbol })),
  }, tap, id => entries.find(e => e.id === id)?.run())
  return <div className="relative">
    <input ref={input} type="file" className="hidden" accept={filesOnly('.epub')} aria-label={t('reading.chooseBookEpub')} onChange={pickEpub(selected => {
      keepBook(selected, { title: book.title, author: book.author, document: book.document }).then(onAdded, () => {})
      // Read and sync it as this book, whatever the file is called.
      selected.document = book.document
      setOpen(selected)
    })} />
    {!file && <button type="button" aria-label={t('reading.getBook')} aria-haspopup="menu" aria-expanded={menu} onClick={tap} className="native-hide inline-flex h-11 items-center gap-1.5 rounded-full px-3 text-base font-semibold text-brand-600 transition active:bg-stone-200/70 md:hover:bg-stone-100">
      <BookOpen className="size-5" /> {t('reading.get')}
    </button>}
    {menu && !file && <MenuList entries={entries} onClose={() => setMenu(false)} width="w-56" />}
    {open && <ReaderSheet session={session} file={open} onClose={() => setOpen(null)} />}
  </div>
}
