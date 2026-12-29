import { useId, useMemo, useRef, useState } from 'react'
import { ChevronsUpDown, Copy, FileDown, ListFilter, MessageSquareQuote, MoreHorizontal, Search } from 'lucide-react'
import { api, cached, sortClippings } from './api.js'
import { savedMessage, saveFile } from './shareCard.js'
import { crossPaperCredit } from './crossPaperAttribution.js'
import { ClipMenu, ClipShare, dateInput, DeleteClip, field, hold, textWidth } from './Book.jsx'
import ClippingNoteEditor, { AddNote, SavedNote } from './ClippingNoteEditor.jsx'
import { locale, t, translateError } from './i18n.js'
import { useNativeSheet } from './nativeSheet.js'
import { useNativeButton } from './tabbar.js'
import { ActionSheet, Chip, Cover, EmptyState, ErrorNote, MenuList, OfflineNote, SearchField, SearchToggle, ShareIcon, Sheet, Spinner, useLoad } from './ui.jsx'

const date = (unix) => unix && new Date(unix * 1000).toLocaleDateString(locale, { month: 'short', day: 'numeric', year: 'numeric' })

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
        `## ${book.author ? t('clippings.byline', { title: bookName(book), author: book.author }) : bookName(book)}`,
        ...clips.map((c) => [`> ${c.text.replace(/\n/g, '\n> ')}`, c.chapter ? `\n*${c.chapter}*` : '', c.source ? `\n${crossPaperCredit(c.source)}` : '', c.note ? `\n${c.note}` : ''].join('')),
      ].join('\n\n')
    )
    .join('\n\n---\n\n')
}

const bookName = (book) => book.title || book.filename || t('common.untitledBook')

// Long titles get smaller on a phone, as on the book page.
function headingSize(title) {
  const width = textWidth(title)
  return `${width > 60 ? 'text-base/tight' : width > 32 ? 'text-lg/tight' : 'text-xl/tight'} md:text-xl/tight`
}

const DATES = { today: t('clippings.dates.today'), week: t('clippings.dates.week'), month: t('clippings.dates.month'), range: t('clippings.dates.range') }

const day = (iso) => new Date(`${iso}T12:00`)
function rangeName({ from, to }) {
  // A browser's date field takes years past 9999, which Date cannot read.
  if ([from, to].some((iso) => iso && isNaN(day(iso)))) return DATES.range
  const format = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric' })
  if (from && to && from <= to) return format.formatRange(day(from), day(to))
  if (from && to) return DATES.range
  return from ? t('clippings.dates.since', { date: format.format(day(from)) }) : to ? t('clippings.dates.until', { date: format.format(day(to)) }) : DATES.range
}

// First and last day to show, or null for any time. A reader without a set clock
// dates clippings to 1970, so a range never starts before 2000.
function dayRange(when, { from, to }) {
  const now = new Date()
  const today = dateInput(now / 1000)
  if (when === 'today') return [today, today]
  if (when === 'week') return [dateInput(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6) / 1000), today]
  if (when === 'month') return [`${today.slice(0, 8)}01`, today]
  return when === 'range' && (from || to) ? [from > '2000-01-01' ? from : '2000-01-01', to || '9999-12-31'] : null
}

// A book's chapters in reading order. A name that comes back after another
// chapter is a new chapter ("Notes" in part one and in part two), numbered to tell them apart.
function chaptersOf(clips) {
  const chapters = []
  const seen = {}
  for (const clip of clips) {
    if (!clip.chapter) continue
    if (chapters.at(-1)?.chapter !== clip.chapter) {
      seen[clip.chapter] = (seen[clip.chapter] ?? 0) + 1
      chapters.push({ id: `${clip.document} ${seen[clip.chapter]} ${clip.chapter}`, chapter: clip.chapter, nth: seen[clip.chapter], clips: new Set() })
    }
    chapters.at(-1).clips.add(clip)
  }
  return chapters.map((c) => ({ ...c, name: seen[c.chapter] > 1 ? t('clippings.chapterNumber', { chapter: c.chapter, number: c.nth, total: seen[c.chapter] }) : c.chapter }))
}

const topButton = 'native-hide grid size-11 place-items-center rounded-full active:bg-stone-200/70 md:hover:bg-stone-100'

// The buttons next to the search, right to left: iOS places its own in this order.
function MoreButton({ entries }) {
  const [open, setOpen] = useState(false)
  useNativeButton('clippings-more', { sfSymbol: 'ellipsis', anchor: 'topTrailing', label: t('common.more'), menu: entries.map(({ id, title, sfSymbol }) => ({ id, title, sfSymbol })) },
    () => setOpen(!open), (id) => entries.find((e) => e.id === id)?.run())
  return (
    <div className="relative">
      <button type="button" aria-label={t('common.more')} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} className={`${topButton} text-stone-600`}>
        <MoreHorizontal className="size-6" strokeWidth={1.75} />
      </button>
      {open && <MenuList entries={entries} onClose={() => setOpen(false)} width="w-52" />}
    </div>
  )
}

function FilterButton({ on, onClick }) {
  const label = on ? t('clippings.filter.on') : t('clippings.filter.label')
  useNativeButton('filter', { sfSymbol: `line.3.horizontal.decrease.circle${on ? '.fill' : ''}`, anchor: 'topTrailing', label }, onClick)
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
function FilterSheet({ fields, count, filtered, onChange, onClear, onCancel, onClose }) {
  const show = t('clippings.filter.show', { count })
  const native = useNativeSheet(useId(), {
    title: t('clippings.filter.title'),
    rows: [
      ...fields.flatMap(({ options, ...f }, i) => [
        // The dates get a box of their own.
        f.id === 'date' && i > 0 && { id: 'dates', kind: 'section' },
        { ...f, kind: options ? 'select' : 'datetime', options },
      ]),
      { id: 'show', kind: 'submit', check: true, label: show },
      filtered && { id: 'clear', label: t('clippings.filter.clear'), link: true },
    ].filter(Boolean),
  }, { onField: onChange, onRow: onClear, onSubmit: onClose, onDismiss: onCancel })
  if (native) return null
  return (
    <Sheet title={t('clippings.filter.title')} onClose={onCancel}>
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
        {filtered && <button type="button" onClick={onClear} className="col-span-2 h-11 text-base font-medium text-brand-600">{t('clippings.filter.clear')}</button>}
      </form>
    </Sheet>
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
          <button onClick={() => onShare(clip)} aria-label={t('common.share')} title={t('common.share')} className="grid size-11 place-items-center rounded-full text-brand-600 active:bg-stone-100">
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
          {t('clippings.microblog.add')}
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
  const [filtering, setFiltering] = useState(null) // the filters from before the sheet, for its X
  const setOnly = (document) => {
    setPicked(document)
    setChapter(null)
  }
  const clearFilters = () => {
    setOnly(null)
    setWhen(null)
    setRange({ from: '', to: '' })
  }
  const cancelFilters = () => {
    setPicked(filtering.picked)
    setChapter(filtering.pickedChapter)
    setWhen(filtering.when)
    setRange(filtering.range)
    setFiltering(null)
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
  const filtered = !!(only || days || chapter)
  const q = query.trim().toLowerCase()
  const matches = all.filter((c) => {
    if (only && c.document !== only) return false
    if (chapter && !chapter.clips.has(c)) return false
    if (days) {
      const day = dateInput(c.created_at)
      if (day < days[0] || day > days[1]) return false
    }
    // Search the clipped text only; the filter sheet has the books.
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
        ? t('clippings.microblog.waiting')
        : result.queued ? t('clippings.microblog.queued')
          : t('clippings.microblog.selected'))
    } catch (error) {
      setSendError(translateError(error.message) || t('clippings.microblog.addFailed'))
    } finally {
      pending.current = false
      setSending(false)
    }
  }

  const option = (value, label) => ({ value, label })
  const fields = [
    counts.size > 1 && { id: 'book', label: t('clippings.filter.book'), value: only ?? '', options: [option('', t('clippings.filter.allBooks')), ...[...counts].map(([doc, n]) => option(doc, `${bookName(byDoc.get(doc))} (${n})`))] },
    chapters.length > 1 && { id: 'chapter', label: t('clippings.filter.chapter'), value: chapter?.id ?? '', options: [option('', t('clippings.filter.allChapters')), ...chapters.map((c) => option(c.id, `${c.name} (${c.clips.size})`))] },
    { id: 'date', label: t('clippings.filter.date'), value: when ?? '', options: [option('', t('clippings.filter.anyTime')), ...Object.entries(DATES).map(([id, name]) => option(id, name))] },
    ...(when === 'range' ? [{ id: 'from', label: t('clippings.filter.from'), value: range.from }, { id: 'to', label: t('clippings.filter.to'), value: range.to }] : []),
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

  async function exportMd(save) {
    const md = `# ${t('clippings.title')}\n\n${markdown(groups)}\n`
    if (save) {
      setNote(savedMessage(await saveFile(new Blob([md], { type: 'text/markdown' }), 'CrossPoint clippings.md')))
    } else {
      await navigator.clipboard.writeText(md)
      setNote(t('clippings.copied', { count: matches.length }))
    }
  }

  function savedNote(clip, saved) {
    const newer = (item) => item.id === clip.id && (item.revision ?? 0) <= (saved.revision ?? 0)
    updateMemo?.(`clippings:${session.username}`, (current) => current?.map((item) => newer(item) && item.document === clip.document ? { ...item, ...saved } : item))
    updateMemo?.(`clips:${clip.document}`, (current) => current?.map((item) => newer(item) ? { ...item, ...saved } : item))
  }

  return (
    <div className="px-4 pt-4 pb-4 md:px-8 md:pt-6 lg:px-12">
      <h1 className="font-display text-[2.125rem]/11 font-semibold text-title md:flex md:h-11 md:items-center md:text-4xl">{t('clippings.title')}</h1>
      <OfflineNote error={!items && error} />
      {all.length > 0 && (
        <div className="absolute top-4 right-3 z-20 flex flex-row-reverse md:top-6 md:right-8 lg:right-12">
          <MoreButton entries={[
            { id: 'copy', title: t('clippings.copyMarkdown'), Icon: Copy, sfSymbol: 'doc.on.doc', run: () => exportMd(false) },
            { id: 'save', title: t('clippings.saveMarkdown'), Icon: FileDown, sfSymbol: 'arrow.down.doc', run: () => exportMd(true) },
          ]} />
          <FilterButton on={filtered} onClick={() => setFiltering({ picked, when, range, pickedChapter })} />
          {/* The key adds it again after the filter button, which iOS adds again when its icon changes. */}
          <SearchToggle key={filtered} open={searching} onToggle={toggleSearch} className="static!" />
        </div>
      )}
      {filtering && <FilterSheet fields={fields} count={matches.length} filtered={filtered} onChange={setFilter} onClear={clearFilters} onCancel={cancelFilters} onClose={() => setFiltering(null)} />}
      {all.length > 0 && searching && <SearchField value={query} onChange={setQuery} label={t('clippings.search')} />}
      {sendError && <p role="alert" className="mt-3 text-sm text-red-600">{sendError}</p>}
      {postError && microblog && <p role="alert" className="mt-3 text-sm text-red-600">{t('clippings.microblog.statusFailed', { error: translateError(postError.message) })}</p>}
      {note && <p role="status" className="mt-2 text-sm text-stone-600">{note}</p>}
      {missingPosts.length > 0 && <section aria-label={t('clippings.microblog.pausedPosts')} className="mt-6 rounded-xl bg-surface p-4 ring-1 ring-stone-200">
        <h2 className="font-medium text-stone-900">{t('clippings.microblog.paused')}</h2>
        {missingPosts.map((post) => {
          const book = byDoc.get(post.document)
          return <div key={post.document} className="mt-3 text-sm">
            <a href={`#/book/${post.document}`} className="font-medium text-stone-900">{bookName(book)}</a>
            {book.author && <p className="text-stone-500">{book.author}</p>}
            <p className="mt-1 text-stone-600">{t('clippings.microblog.deleted')}</p>
            <button type="button" onClick={() => setRecreating(post)} className="min-h-11 font-medium text-brand-600">{t('clippings.microblog.recreate')}</button>
          </div>
        })}
      </section>}

      {error && !items ? (
        !error.unreachable && <ErrorNote error={error} />
      ) : !items ? (
        <Spinner />
      ) : all.length === 0 ? (
        <div className="mt-6 md:max-w-2xl">
          <EmptyState icon={MessageSquareQuote} note={t('clippings.empty.note')} title={t('clippings.empty.title')}>
            {t('clippings.empty.text')}
          </EmptyState>
        </div>
      ) : (
        <>
          {daily && !q && !filtered && (
            <section className="mt-6 md:mt-10 md:text-center">
              <h2 className="font-display text-xl font-semibold text-stone-900">{t('clippings.ofTheDay')}</h2>
              <div className="mt-2 md:mx-auto md:max-w-3xl">
                <Clip key={`${daily.document}:${daily.id}`} session={session} clip={daily} book={byDoc.get(daily.document)} onShare={setSharing} onDelete={setDeleting} onSaved={savedNote} showBook onMicroblog={microblog ? addToMicroblog : null} sending={sending} />
              </div>
            </section>
          )}

          {filtered && (
            <div className="mt-4 flex min-h-11 flex-wrap items-center gap-2 text-sm font-medium">
              {only && <Chip name={bookName(byDoc.get(only))} onRemove={() => setOnly(null)} />}
              {chapter && <Chip name={chapter.name} onRemove={() => setChapter(null)} />}
              {days && <Chip name={when === 'range' ? rangeName(range) : DATES[when]} onRemove={() => setWhen(null)} />}
              <p role="status" className="sr-only">{t('clippings.shown', { shown: matches.length, count: all.length })}</p>
            </div>
          )}
          {groups.length === 0 && (
            <EmptyState compact icon={Search} title={t('clippings.noMatch.title')}>
              {filtered ? t('clippings.noMatch.filtered') : t('clippings.noMatch.text')}
            </EmptyState>
          )}
          {groups.map(({ book, clips }, i) => (
            <section key={book.document} className={i ? 'mt-12' : filtered ? 'mt-4' : 'mt-8'}>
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
        setNote(t('clippings.microblog.recreated'))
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
  const intro = t('clippings.recreate.intro')
  const currentName = currentBlog ? `${currentBlog.name} (${currentBlog.uid})` : blogs ? t('clippings.recreate.chooseBlog') : t('common.loading')
  const same = currentBlog?.uid === post.destination && t('clippings.recreate.sameBlog')
  const rows = [
    { id: 'text', kind: 'text', label: intro },
    { id: 'original', label: t('clippings.recreate.previous'), detail: original, on: target === 'original', disabled: busy },
    currentBlog?.uid !== post.destination && { id: 'current', label: t('clippings.recreate.current'), detail: currentName, on: target === 'current', disabled: busy || !currentBlog },
    same && { id: 'same', kind: 'text', label: same },
    error && { id: 'failed', kind: 'text', label: t('clippings.recreate.loadFailed'), destructive: true },
    error && { id: 'retry', label: t('common.retry'), button: true },
  ].filter(Boolean)
  return (
    <ActionSheet title={t('clippings.recreate.title')} actionLabel={t('clippings.recreate.action')} pendingLabel={t('clippings.recreate.pending')} rows={rows} onRow={(id) => id === 'retry' ? reload() : setTarget(id)} onClose={onClose} onConfirm={async () => {
      setBusy(true)
      try {
        await api.recreateMicroblogPost(session, post.document, target)
        onDone()
      } finally { setBusy(false) }
    }}>
      {intro}
      <label className="mt-3 flex items-start gap-2">
        <input type="radio" name="recreate-blog" value="original" checked={target === 'original'} disabled={busy} onChange={() => setTarget('original')} className="mt-1" />
        <span className="break-all">{t('clippings.recreate.previousNamed', { name: original })}</span>
      </label>
      {currentBlog?.uid !== post.destination && <label className="mt-3 flex items-start gap-2">
        <input type="radio" name="recreate-blog" value="current" checked={target === 'current'} disabled={busy || !currentBlog} onChange={() => setTarget('current')} className="mt-1" />
        <span className="break-all">{t('clippings.recreate.currentNamed', { name: currentName })}</span>
      </label>}
      {same && <span className="mt-3 block">{same}</span>}
      {error && <span className="mt-3 block">{t('clippings.recreate.loadFailed')} <button type="button" onClick={reload} className="font-medium text-brand-600">{t('common.retry')}</button></span>}
    </ActionSheet>
  )
}
