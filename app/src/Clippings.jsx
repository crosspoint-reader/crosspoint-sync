import { useId, useMemo, useRef, useState } from 'react'
import { ChevronsUpDown, Copy, FileDown, ListFilter, MessageSquareQuote, MoreHorizontal, Search, X } from 'lucide-react'
import { api, cached, sortClippings } from './api.js'
import { savedMessage, saveFile } from './shareCard.js'
import { crossPaperCredit } from './crossPaperAttribution.js'
import { ClipMenu, ClipShare, dateInput, DeleteClip, field, hold, textWidth } from './Book.jsx'
import ClippingNoteEditor, { AddNote, SavedNote } from './ClippingNoteEditor.jsx'
import { useNativeSheet } from './nativeSheet.js'
import { useNativeButton } from './tabbar.js'
import { ActionSheet, Cover, EmptyState, ErrorNote, MenuList, OfflineNote, SearchField, SearchToggle, ShareIcon, Sheet, Spinner, useLoad } from './ui.jsx'

const date = (unix) => unix && new Date(unix * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

// Same clipping all day, a different one tomorrow.
function ofTheDay(items) {
  const d = new Date()
  const seed = d.getFullYear() * 400 + d.getMonth() * 31 + d.getDate()
  return items[(seed * 2654435761) % items.length]
}

function markdown(groups) {
  return groups
    .map(({ book, clips }) =>
      [
        `## ${bookName(book)}${book.author ? ` by ${book.author}` : ''}`,
        ...clips.map((c) => [`> ${c.text.replace(/\n/g, '\n> ')}`, c.chapter ? `\n*${c.chapter}*` : '', c.source ? `\n${crossPaperCredit(c.source)}` : '', c.note ? `\n${c.note}` : ''].join('')),
      ].join('\n\n')
    )
    .join('\n\n---\n\n')
}

const bookName = (book) => book.title || book.filename || 'Untitled book'

// Long titles get smaller on a phone, as on the book page.
function headingSize(title) {
  const width = textWidth(title)
  return `${width > 60 ? 'text-base/tight' : width > 32 ? 'text-lg/tight' : 'text-xl/tight'} md:text-xl/tight`
}

const DATES = { today: 'Today', week: 'Past 7 days', month: 'This month', range: 'Custom range' }

const day = (iso) => new Date(`${iso}T12:00`)
function rangeName({ from, to }) {
  const format = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
  if (from && to && from <= to) return format.formatRange(day(from), day(to))
  if (from && to) return DATES.range
  return from ? `From ${format.format(day(from))}` : to ? `Until ${format.format(day(to))}` : DATES.range
}

// First and last day to show, or null for any time. A reader without a set clock
// dates clippings to 1970, so an open start still leaves those out.
function dayRange(when, { from, to }) {
  const now = new Date()
  const today = dateInput(now / 1000)
  if (when === 'today') return [today, today]
  if (when === 'week') return [dateInput(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6) / 1000), today]
  if (when === 'month') return [`${today.slice(0, 8)}01`, today]
  return when === 'range' && (from || to) ? [from || '2000-01-01', to || '9999-12-31'] : null
}

// A book's chapters in reading order. A name that comes back after another
// chapter is a new chapter ("Notes" in part one and in part two).
function chaptersOf(clips) {
  const chapters = []
  const seen = {}
  for (const clip of clips) {
    if (!clip.chapter) continue
    if (chapters.at(-1)?.name !== clip.chapter) {
      seen[clip.chapter] = (seen[clip.chapter] ?? 0) + 1
      chapters.push({ id: `${clip.document} ${seen[clip.chapter]} ${clip.chapter}`, name: clip.chapter, clips: new Set() })
    }
    chapters.at(-1).clips.add(clip)
  }
  return chapters
}

const topButton = 'native-hide grid size-11 place-items-center rounded-full active:bg-stone-200/70 md:hover:bg-stone-100'

// The buttons next to the search, right to left: iOS places its own in this order.
function MoreButton({ entries }) {
  const [open, setOpen] = useState(false)
  useNativeButton('clippings-more', { sfSymbol: 'ellipsis', anchor: 'topTrailing', label: 'More', menu: entries.map(({ id, title, sfSymbol }) => ({ id, title, sfSymbol })) },
    () => setOpen(!open), (id) => entries.find((e) => e.id === id)?.run())
  return (
    <div className="relative">
      <button type="button" aria-label="More" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} className={`${topButton} text-stone-600`}>
        <MoreHorizontal className="size-6" strokeWidth={1.75} />
      </button>
      {open && <MenuList entries={entries} onClose={() => setOpen(false)} width="w-52" />}
    </div>
  )
}

function FilterButton({ on, searching, onClick }) {
  const label = on ? 'Filter, on' : 'Filter'
  // A new id when the search icon changes: iOS adds that one again, and this one has to follow it.
  useNativeButton(`filter-${searching}`, { sfSymbol: on ? 'line.3.horizontal.decrease.circle.fill' : 'line.3.horizontal.decrease', anchor: 'topTrailing', label }, onClick)
  return (
    <button type="button" aria-label={label} aria-haspopup="dialog" onClick={onClick} className={`${topButton} ${on ? 'text-brand-600' : 'text-stone-600'}`}>
      <span className="relative">
        <ListFilter className="size-6" strokeWidth={1.75} />
        {on && <span className="absolute -top-0.5 -right-1 size-2.5 rounded-full bg-brand-500 ring-2 ring-stone-50" />}
      </span>
    </button>
  )
}

// fields: { id, label, value, options } for a list, without options a date.
function FilterSheet({ fields, count, filtered, onChange, onClear, onClose }) {
  const show = count === 1 ? 'Show 1 clipping' : `Show ${count} clippings`
  const native = useNativeSheet(useId(), {
    title: 'Filter clippings',
    rows: [
      ...fields.map(({ options, ...f }) => ({ ...f, kind: options ? 'select' : 'datetime', options })),
      { id: 'show', kind: 'submit', label: show },
      filtered && { id: 'clear', label: 'Clear filters', link: true },
    ].filter(Boolean),
  }, { onField: onChange, onRow: onClear, onSubmit: onClose, onDismiss: onClose })
  if (native) return null
  return (
    <Sheet title="Filter clippings" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); onClose() }} className="mt-4 grid grid-cols-2 gap-3">
        {fields.map(({ id, label, value, options }) => (
          <label key={id} className={`relative min-w-0 text-sm font-medium text-stone-600 ${options ? 'col-span-2' : ''}`}>
            {label}
            {options ? (
              <>
                <select value={value} onChange={(e) => onChange(id, e.target.value)} className={`${field} mt-1 appearance-none truncate pr-10`}>
                  {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                <ChevronsUpDown aria-hidden="true" className="pointer-events-none absolute right-3 bottom-3.5 size-4 text-stone-500" />
              </>
            ) : <input type="date" value={value} onChange={(e) => onChange(id, e.target.value)} className={`${field} mt-1`} />}
          </label>
        ))}
        <button className="col-span-2 mt-2 h-12 rounded-xl bg-brand-500 text-base font-semibold text-white active:bg-brand-600">{show}</button>
        {filtered && <button type="button" onClick={onClear} className="col-span-2 h-11 text-base font-medium text-brand-600">Clear filters</button>}
      </form>
    </Sheet>
  )
}

// A filter that is on. With children (a picker laid over the name) the name can be changed, too.
function Chip({ name, onRemove, children }) {
  return (
    <span className="relative flex h-9 min-w-0 items-center rounded-full bg-brand-50 pl-3.5 text-brand-700 focus-within:ring-2 focus-within:ring-brand-500/60">
      <span className="truncate">{name}</span>
      {children}
      <button type="button" aria-label={`Remove filter: ${name}`} onClick={onRemove} className="relative grid h-full w-9 shrink-0 place-items-center rounded-full outline-none before:absolute before:-inset-y-1 before:inset-x-0 active:bg-brand-100">
        <X aria-hidden="true" className="size-4" />
      </button>
    </span>
  )
}

function Clip({ session, clip, book, onShare, onDelete, onSaved, showBook, onMicroblog, sending }) {
  const [editing, setEditing] = useState(null)
  return (
    <article className="group relative flex flex-col rounded-xl bg-surface pointer-coarse:select-none [-webkit-touch-callout:none]" {...hold(() => onDelete(clip))}>
      <div className="p-5">
      <div className="-mt-3 -mr-3 flex items-center justify-between gap-2 text-left">
        <p className="min-w-0 py-3 text-xs text-pretty text-stone-500">{[clip.source ? crossPaperCredit(clip.source) : clip.chapter, date(clip.created_at)].filter(Boolean).join(' · ')}</p>
        <div className="flex shrink-0 items-center">
          <ClipMenu onDelete={() => onDelete(clip)} />
          <button onClick={() => onShare(clip)} aria-label="Share" title="Share" className="grid size-11 place-items-center rounded-full text-brand-600 active:bg-stone-100">
            <ShareIcon className="size-4.5" />
          </button>
        </div>
      </div>
      <blockquote className={`font-serif text-lg/relaxed text-stone-900 ${showBook ? 'md:px-3 md:text-xl/relaxed' : ''}`}>{clip.text}</blockquote>
      {!editing && !clip.note && <AddNote onClick={() => setEditing({})} />}
      {showBook && (
        <a href={`#/book/${book.document}`} className="mt-6 flex items-center gap-3 pr-5 text-left md:justify-center md:pr-0">
          <Cover session={session} book={book} small className="w-8" />
          <div className="min-w-0">
            <p className="text-sm font-medium text-stone-900">{bookName(book)}</p>
            <p className="truncate text-xs text-stone-500">{book.author}</p>
          </div>
        </a>
      )}
      {onMicroblog && (
        <button type="button" disabled={sending} onClick={() => onMicroblog(clip)} className="mt-1 -mb-3 -ml-2 min-h-11 rounded-full px-2 text-sm font-medium text-brand-600 disabled:opacity-50">
          Add clipping to Micro.blog
        </button>
      )}
      </div>
      <div className="mt-auto text-left">
        {editing ? <ClippingNoteEditor session={session} clip={clip} onClose={() => setEditing((current) => current === editing ? null : current)} onDone={(saved) => {
        onSaved(clip, saved)
        setEditing((current) => current === editing ? null : current)
      }} />
          : clip.note && <SavedNote note={clip.note} onEdit={() => setEditing({})} />}
      </div>
    </article>
  )
}

export default function Clippings({ session, books }) {
  const [items, error, reload, , , , updateMemo] = useLoad(() => api.allClippings(session, books), [session, books], `clippings:${session.username}`, () => cached.clippings(session), { retries: 2 })
  const [connectors] = useLoad(() => api.connectors(session).then((r) => r.connectors), [session], `clipping-connectors:${session.username}`)
  const microblog = connectors?.some((c) => c.id === 'microblog' && c.linked)
  const [postData, postError, reloadPosts] = useLoad(() => microblog ? api.microblogClippingPosts(session) : Promise.resolve({ items: [] }), [session, microblog])
  const [recreating, setRecreating] = useState(null)
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const toggleSearch = () => {
    setQuery('')
    setSearching(!searching)
  }
  const [picked, setPicked] = useState(null) // document
  const [when, setWhen] = useState(null) // a key of DATES
  const [range, setRange] = useState({ from: '', to: '' })
  const [pickedChapter, setChapter] = useState(null)
  const [filtering, setFiltering] = useState(false)
  const setOnly = (document) => {
    setPicked(document)
    setChapter(null)
  }
  const clearFilters = () => {
    setOnly(null)
    setWhen(null)
    setRange({ from: '', to: '' })
  }
  const [sharing, setSharing] = useState(null)
  const [deleting, setDeleting] = useState(null)
  const [note, setNote] = useState(null)
  const [sending, setSending] = useState(false)
  const pending = useRef(false)
  const [sendError, setSendError] = useState(null)
  const byDoc = useMemo(() => new Map(books.map((b) => [b.document, b])), [books])
  const missingPosts = microblog ? (postData?.items || []).filter((post) => post.missing && byDoc.has(post.document)) : []

  // Only clippings of books the library shows (metadata-less ones are hidden everywhere unless Settings shows them).
  const all = useMemo(() => (items ?? []).filter((c) => byDoc.has(c.document)), [items, byDoc])
  const ordered = useMemo(() => {
    const byBook = new Map()
    for (const clip of all) {
      if (!byBook.has(clip.document)) byBook.set(clip.document, [])
      byBook.get(clip.document).push(clip)
    }
    for (const clips of byBook.values()) sortClippings(clips)
    return byBook
  }, [all])
  const counts = all.reduce((m, c) => m.set(c.document, (m.get(c.document) ?? 0) + 1), new Map())
  // The filter ends with the book's last clipping.
  const only = counts.has(picked) ? picked : null
  const shownBook = only ?? (counts.size === 1 ? all[0].document : null)
  const chapters = shownBook ? chaptersOf(ordered.get(shownBook)) : []
  const chapter = chapters.find((c) => c.id === pickedChapter)
  const days = dayRange(when, range)
  const filtered = !!(only || when || chapter)
  const q = query.trim().toLowerCase()
  const matches = all.filter((c) => {
    if (only && c.document !== only) return false
    if (chapter && !chapter.clips.has(c)) return false
    if (days) {
      const day = dateInput(c.created_at)
      if (day < days[0] || day > days[1]) return false
    }
    // Search the clipped text only; the picker filters by book.
    return !q || [c.text, c.note].some((s) => s?.toLowerCase().includes(q))
  })
  const matching = new Set(matches)
  const groups = [...new Set(matches.map((c) => c.document))].map((doc) => ({
    book: byDoc.get(doc),
    clips: ordered.get(doc).filter((c) => matching.has(c)),
  }))
  const daily = all.length ? ofTheDay(all) : null

  async function addToMicroblog(clip) {
    if (pending.current) return
    pending.current = true
    setSending(true)
    setNote(null)
    setSendError(null)
    try {
      const result = await api.addMicroblogClipping(session, clip.document, clip.id)
      setNote(result.waiting_for_match
        ? 'Clipping saved for Micro.blog. Match this book in Settings; it will be included on the next sync.'
        : result.queued ? 'Clipping selected for the book’s Micro.blog post. The update is queued.'
          : 'Clipping is selected for the book’s Micro.blog post.')
    } catch (error) {
      setSendError(error.message || 'Could not add this clipping to Micro.blog.')
    } finally {
      pending.current = false
      setSending(false)
    }
  }

  const option = (value, label) => ({ value, label })
  const fields = [
    counts.size > 1 && { id: 'book', label: 'Book', value: only ?? '', options: [option('', 'All books'), ...[...counts].map(([doc, n]) => option(doc, `${bookName(byDoc.get(doc))} (${n})`))] },
    chapters.length > 1 && { id: 'chapter', label: 'Chapter', value: chapter?.id ?? '', options: [option('', 'All chapters'), ...chapters.map((c) => option(c.id, `${c.name} (${c.clips.size})`))] },
    { id: 'date', label: 'Date', value: when ?? '', options: [option('', 'Any time'), ...Object.entries(DATES).map(([id, name]) => option(id, name))] },
    ...(when === 'range' ? [{ id: 'from', label: 'From', value: range.from }, { id: 'to', label: 'To', value: range.to }] : []),
  ].filter(Boolean)
  function setFilter(id, value) {
    if (id === 'book') setOnly(value || null)
    else if (id === 'chapter') setChapter(value || null)
    else if (id !== 'date') setRange((r) => ({ ...r, [id]: value }))
    else {
      // A custom range starts as the days shown before, because iOS draws an empty date like a chosen one.
      if (value === 'range') {
        const [from, to] = days ?? dayRange('month', {})
        setRange({ from, to })
      }
      setWhen(value || null)
    }
  }

  const bookPicker = (
    // The native picker, invisible on top of the text.
    <select aria-label="Filter clippings by book" value={only ?? ''} onChange={(e) => setOnly(e.target.value || null)} className="absolute inset-0 w-full cursor-pointer text-base opacity-0">
      {fields[0].options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  )

  async function exportMd(save) {
    const md = `# Clippings\n\n${markdown(groups)}\n`
    if (save) {
      setNote(savedMessage(await saveFile(new Blob([md], { type: 'text/markdown' }), 'CrossPoint clippings.md')))
    } else {
      await navigator.clipboard.writeText(md)
      setNote(`Copied ${matches.length} clipping${matches.length === 1 ? '' : 's'} as Markdown.`)
    }
  }

  function savedNote(clip, saved) {
    const newer = (item) => item.id === clip.id && (item.revision ?? 0) <= (saved.revision ?? 0)
    updateMemo?.(`clippings:${session.username}`, (current) => current?.map((item) => newer(item) && item.document === clip.document ? { ...item, ...saved } : item))
    updateMemo?.(`clips:${clip.document}`, (current) => current?.map((item) => newer(item) ? { ...item, ...saved } : item))
  }

  return (
    <div className="px-4 pt-4 pb-4 md:px-8 md:pt-6 lg:px-12">
      <h1 className="font-display text-[2.125rem]/11 font-semibold text-title md:flex md:h-11 md:items-center md:text-4xl">Clippings</h1>
      <OfflineNote error={!items && error} />
      {all.length > 0 && (
        <div className="absolute top-4 right-3 z-20 flex flex-row-reverse md:top-6 md:right-8 lg:right-12">
          <MoreButton entries={[
            { id: 'copy', title: 'Copy Markdown', Icon: Copy, sfSymbol: 'doc.on.doc', run: () => exportMd(false) },
            { id: 'save', title: 'Save .md', Icon: FileDown, sfSymbol: 'arrow.down.doc', run: () => exportMd(true) },
          ]} />
          <SearchToggle open={searching} onToggle={toggleSearch} className="static!" />
          <FilterButton on={filtered} searching={searching} onClick={() => setFiltering(true)} />
        </div>
      )}
      {filtering && <FilterSheet fields={fields} count={matches.length} filtered={filtered} onChange={setFilter} onClear={clearFilters} onClose={() => setFiltering(false)} />}
      {all.length > 0 && searching && <SearchField value={query} onChange={setQuery} label="Search clippings" />}
      {sendError && <p role="alert" className="mt-3 text-sm text-red-600">{sendError}</p>}
      {postError && microblog && <p role="alert" className="mt-3 text-sm text-red-600">Could not load Micro.blog post status: {postError.message}</p>}
      {note && <p role="status" className="mt-2 text-sm text-stone-600">{note}</p>}
      {missingPosts.length > 0 && <section aria-label="Paused Micro.blog posts" className="mt-6 rounded-xl bg-surface p-4 ring-1 ring-stone-200">
        <h2 className="font-medium text-stone-900">Micro.blog publishing paused</h2>
        {missingPosts.map((post) => {
          const book = byDoc.get(post.document)
          return <div key={post.document} className="mt-3 text-sm">
            <a href={`#/book/${post.document}`} className="font-medium text-stone-900">{bookName(book)}</a>
            {book.author && <p className="text-stone-500">{book.author}</p>}
            <p className="mt-1 text-stone-600">The Micro.blog post was deleted. Clippings are retained while publishing is paused.</p>
            <button type="button" onClick={() => setRecreating(post)} className="min-h-11 font-medium text-brand-600">Recreate clippings post</button>
          </div>
        })}
      </section>}

      {error && !items ? (
        !error.unreachable && <ErrorNote error={error} />
      ) : !items ? (
        <Spinner />
      ) : all.length === 0 ? (
        <div className="mt-6 md:max-w-2xl">
          <EmptyState icon={MessageSquareQuote} note="Clean margins, for now" title="No clippings yet">
            Clippings saved on your reader land here, ready to search and share.
          </EmptyState>
        </div>
      ) : (
        <>
          {daily && !q && !filtered && (
            <section className="mt-6 md:mt-10 md:text-center">
              <h2 className="font-display text-xl font-semibold text-stone-900">Clipping of the Day</h2>
              <div className="mt-2 md:mx-auto md:max-w-3xl">
                <Clip key={`${daily.document}:${daily.id}`} session={session} clip={daily} book={byDoc.get(daily.document)} onShare={setSharing} onDelete={setDeleting} onSaved={savedNote} showBook onMicroblog={microblog ? addToMicroblog : null} sending={sending} />
              </div>
            </section>
          )}

          {(counts.size > 1 || filtered) && (
            <div className="mt-4 flex min-h-11 flex-wrap items-center gap-2 text-sm font-medium">
              {only ? <Chip name={bookName(byDoc.get(only))} onRemove={() => setOnly(null)}>{counts.size > 1 && bookPicker}</Chip> : counts.size > 1 && (
                <div className="relative mr-2 flex h-11 items-center gap-1.5 rounded-lg text-stone-700 focus-within:ring-2 focus-within:ring-brand-500/60">
                  All {counts.size} books
                  <ChevronsUpDown aria-hidden="true" className="size-4 text-stone-500" />
                  {bookPicker}
                </div>
              )}
              {chapter && <Chip name={chapter.name} onRemove={() => setChapter(null)} />}
              {when && <Chip name={when === 'range' ? rangeName(range) : DATES[when]} onRemove={() => setWhen(null)} />}
              {filtered && <p role="status" className="sr-only">{matches.length} of {all.length} clippings</p>}
            </div>
          )}
          {groups.length === 0 && (
            <EmptyState compact icon={Search} title="No clippings match">
              {filtered ? 'Try another word, or remove a filter.' : 'Try another word.'}
            </EmptyState>
          )}
          {groups.map(({ book, clips }, i) => (
            <section key={book.document} className={i ? 'mt-12' : counts.size > 1 || filtered ? 'mt-4' : 'mt-8'}>
              <a href={`#/book/${book.document}`} className="flex items-center gap-4">
                <Cover session={session} book={book} small className="w-12" />
                <div className="min-w-0">
                  <h2 className={`font-semibold break-words text-pretty! text-stone-900 ${headingSize(bookName(book))}`}>{bookName(book)}</h2>
                  <p className="mt-1 truncate text-sm text-stone-500">{book.author}</p>
                </div>
              </a>
              <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-5">
                {clips.map((c) => (
                  <Clip key={c.id} session={session} clip={c} book={book} onShare={setSharing} onDelete={setDeleting} onSaved={savedNote} onMicroblog={microblog ? addToMicroblog : null} sending={sending} />
                ))}
              </div>
            </section>
          ))}
        </>
      )}

      {recreating && <RecreateClippingsPost session={session} post={recreating} onClose={() => setRecreating(null)} onDone={() => {
        reloadPosts()
        setNote('Replacement clippings post queued for Micro.blog.')
      }} />}
      {sharing && <ClipShare session={session} book={byDoc.get(sharing.document)} clip={sharing} onClose={() => setSharing(null)} />}
      {deleting && (
        <DeleteClip
          session={session}
          clip={deleting}
          document={deleting.document}
          onDone={() => {
            setDeleting(null)
            reload()
          }}
          onClose={() => setDeleting(null)}
        />
      )}
    </div>
  )
}

function RecreateClippingsPost({ session, post, onClose, onDone }) {
  const [blogs, error, reload] = useLoad(() => api.microblogDestinations(session), [session])
  const [target, setTarget] = useState('original')
  const [busy, setBusy] = useState(false)
  const currentBlog = blogs?.items?.find((b) => b.uid === blogs.selected)
  const original = post.destination || post.url
  const intro = 'This republishes this book’s collected clippings. Future clippings for this book will update the replacement on the chosen blog.'
  const currentName = currentBlog ? `${currentBlog.name} (${currentBlog.uid})` : blogs ? 'Choose an available blog in Settings first.' : 'Loading…'
  const same = currentBlog?.uid === post.destination && 'The current clippings blog is also the previous blog.'
  const rows = [
    { id: 'text', kind: 'text', label: intro },
    { id: 'original', label: 'Previous blog', detail: original, on: target === 'original', disabled: busy },
    currentBlog?.uid !== post.destination && { id: 'current', label: 'Current clippings blog', detail: currentName, on: target === 'current', disabled: busy || !currentBlog },
    same && { id: 'same', kind: 'text', label: same },
    error && { id: 'failed', kind: 'text', label: 'Could not load the current clippings blog.', destructive: true },
    error && { id: 'retry', label: 'Retry', button: true },
  ].filter(Boolean)
  return (
    <ActionSheet title="Recreate clippings post?" actionLabel="Recreate post" pendingLabel="Queuing…" rows={rows} onRow={(id) => id === 'retry' ? reload() : setTarget(id)} onClose={onClose} onConfirm={async () => {
      setBusy(true)
      try {
        await api.recreateMicroblogPost(session, post.document, target)
        onDone()
      } finally { setBusy(false) }
    }}>
      {intro}
      <label className="mt-3 flex items-start gap-2">
        <input type="radio" name="recreate-blog" value="original" checked={target === 'original'} disabled={busy} onChange={() => setTarget('original')} className="mt-1" />
        <span className="break-all">Previous blog: {original}</span>
      </label>
      {currentBlog?.uid !== post.destination && <label className="mt-3 flex items-start gap-2">
        <input type="radio" name="recreate-blog" value="current" checked={target === 'current'} disabled={busy || !currentBlog} onChange={() => setTarget('current')} className="mt-1" />
        <span className="break-all">Current clippings blog: {currentName}</span>
      </label>}
      {same && <span className="mt-3 block">{same}</span>}
      {error && <span className="mt-3 block">Could not load the current clippings blog. <button type="button" onClick={reload} className="font-medium text-brand-600">Retry</button></span>}
    </ActionSheet>
  )
}
