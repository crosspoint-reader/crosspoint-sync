import { useMemo, useRef, useState } from 'react'
import { ChevronDown, Copy, FileDown, MessageSquareQuote, PenLine, Search } from 'lucide-react'
import { api, cached, isApp } from './api.js'
import { saveFile } from './shareCard.js'
import { crossPaperCredit } from './crossPaperAttribution.js'
import { ClipMenu, ClipShare, DeleteClip, hold } from './Book.jsx'
import ClippingNoteEditor from './ClippingNoteEditor.jsx'
import { ActionSheet, Cover, EmptyState, ErrorNote, ShareIcon, Spinner, useLoad } from './ui.jsx'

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
        `## ${book.title || book.filename}${book.author ? ` by ${book.author}` : ''}`,
        ...clips.map((c) => [`> ${c.text.replace(/\n/g, '\n> ')}`, c.chapter ? `\n*${c.chapter}*` : '', c.source ? `\n${crossPaperCredit(c.source)}` : '', c.note ? `\n${c.note}` : ''].join('')),
      ].join('\n\n')
    )
    .join('\n\n---\n\n')
}

function Clip({ session, clip, book, onShare, onDelete, onSaved, showBook, onMicroblog, sending }) {
  const [editing, setEditing] = useState(null)
  return (
    <article className={`group relative pointer-coarse:select-none [-webkit-touch-callout:none] ${showBook
      ? 'border-b border-stone-200 pt-6 pb-4 md:px-8 md:pt-4'
      : 'border-b border-stone-200 py-5 md:pr-8'}`} {...hold(() => onDelete(clip))}>
      <ClipMenu onDelete={() => onDelete(clip)} />
      <blockquote className={`font-display text-lg/relaxed text-stone-800 ${showBook ? 'md:text-xl/relaxed' : ''}`}>{clip.text}</blockquote>
      {clip.note && !editing && <div className="mt-4 rounded-r-lg border-l-4 border-brand-500 bg-brand-50 px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[11px] font-bold tracking-widest text-brand-700 uppercase">Note</p>
          <button type="button" aria-label="Edit note" title="Edit note" onPointerDown={(event) => event.stopPropagation()} onClick={() => setEditing({})} className="-my-2 grid size-11 place-items-center rounded-full text-brand-600 hover:bg-brand-100"><PenLine aria-hidden="true" className="size-4" /></button>
        </div>
        <p className="mt-1 whitespace-pre-wrap text-base/6 font-medium text-stone-900">{clip.note}</p>
      </div>}
      {editing && <ClippingNoteEditor session={session} clip={clip} onClose={() => setEditing((current) => current === editing ? null : current)} onDone={(saved) => {
        onSaved(clip, saved)
        setEditing((current) => current === editing ? null : current)
      }} />}
      {showBook && (
        <a href={`#/book/${book.document}`} className="mt-6 flex items-center gap-3 pr-5 text-left md:justify-center md:pr-0">
          <Cover session={session} book={book} small className="w-8" />
          <div className="min-w-0">
            <p className="text-sm font-medium text-stone-900">{book.title || book.filename}</p>
            <p className="truncate text-xs text-stone-500">{book.author}</p>
          </div>
        </a>
      )}
      <div className={`mt-2 flex flex-wrap items-center justify-between gap-3 ${showBook ? 'md:justify-center md:gap-6' : ''}`}>
        <button onClick={() => onShare(clip)} className="-ml-2 flex h-11 items-center gap-1.5 rounded-full px-2 text-sm font-medium text-brand-600 active:bg-stone-100">
          <ShareIcon className="size-4" /> Share
        </button>
        {!clip.note && !editing && <button type="button" onPointerDown={(event) => event.stopPropagation()} onClick={() => setEditing({})} className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-brand-600"><PenLine aria-hidden="true" className="size-4" />Add note</button>}
        {onMicroblog && (
          <button type="button" disabled={sending} onClick={() => onMicroblog(clip)} className="min-h-11 rounded-full px-2 text-sm font-medium text-brand-600 disabled:opacity-50">
            Add clipping to Micro.blog
          </button>
        )}
        {!clip.source && <p className="truncate text-xs text-stone-500">{[clip.chapter, date(clip.created_at)].filter(Boolean).join(' · ')}</p>}
      </div>
      {clip.source && <p className={`mt-1 text-xs text-stone-500 ${showBook ? 'md:text-center' : ''}`}>{[crossPaperCredit(clip.source), date(clip.created_at)].filter(Boolean).join(' · ')}</p>}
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
  const [only, setOnly] = useState(null) // document
  const [sharing, setSharing] = useState(null)
  const [deleting, setDeleting] = useState(null)
  const [note, setNote] = useState(null)
  const [sending, setSending] = useState(false)
  const pending = useRef(false)
  const [sendError, setSendError] = useState(null)
  const byDoc = useMemo(() => new Map(books.map((b) => [b.document, b])), [books])
  const missingPosts = microblog ? (postData?.items || []).filter((post) => post.missing && byDoc.has(post.document)) : []

  // Only clippings of books the library shows (metadata-less ones are hidden everywhere unless Settings shows them).
  const all = (items ?? []).filter((c) => byDoc.has(c.document))
  const q = query.trim().toLowerCase()
  const matches = all.filter((c) => {
    if (only && c.document !== only) return false
    // Search the clipped text only; the book dropdown filters by book.
    return !q || [c.text, c.note].some((s) => s?.toLowerCase().includes(q))
  })
  const groups = [...new Set(matches.map((c) => c.document))].map((doc) => ({ book: byDoc.get(doc), clips: matches.filter((c) => c.document === doc) }))
  const counts = all.reduce((m, c) => m.set(c.document, (m.get(c.document) ?? 0) + 1), new Map())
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

  async function exportMd(save, e) {
    // A <details> menu stays open until toggled; close it so the note shows.
    e.currentTarget.closest('details').open = false
    const md = `# Clippings\n\n${markdown(groups)}\n`
    if (save) {
      await saveFile(new Blob([md], { type: 'text/markdown' }), 'CrossPoint clippings.md')
      setNote(/iphone|ipad/i.test(navigator.userAgent) ? 'Saved in the Files app: On My iPhone › CrossPoint Sync.' : 'Saved to your Downloads folder.')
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
    <div className="px-4 pt-6 pb-4 md:px-8 md:pt-6 lg:px-12">
      <h1 className="mt-1 font-display text-3xl font-semibold tracking-tight text-stone-900 md:mt-0 md:flex md:h-11 md:items-center md:text-4xl">Clippings</h1>
      {sendError && <p role="alert" className="mt-3 text-sm text-red-600">{sendError}</p>}
      {postError && microblog && <p role="alert" className="mt-3 text-sm text-red-600">Could not load Micro.blog post status: {postError.message}</p>}
      {note && <p role="status" className="mt-2 text-sm text-stone-600">{note}</p>}
      {missingPosts.length > 0 && <section aria-label="Paused Micro.blog posts" className="mt-6 rounded-xl bg-surface p-4 ring-1 ring-stone-200">
        <h2 className="font-medium text-stone-900">Micro.blog publishing paused</h2>
        {missingPosts.map((post) => {
          const book = byDoc.get(post.document)
          return <div key={post.document} className="mt-3 text-sm">
            <a href={`#/book/${post.document}`} className="font-medium text-stone-900">{book.title || book.filename}</a>
            {book.author && <p className="text-stone-500">{book.author}</p>}
            <p className="mt-1 text-stone-600">The Micro.blog post was deleted. Clippings are retained while publishing is paused.</p>
            <button type="button" onClick={() => setRecreating(post)} className="min-h-11 font-medium text-brand-600">Recreate clippings post</button>
          </div>
        })}
      </section>}

      {error && !items ? (
        <ErrorNote error={error} />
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
          {daily && !q && !only && (
            <section className="mt-6 md:mt-10 md:text-center">
              <p className="inline-block -rotate-1 font-hand text-xl text-brand-600">Clipping of the day</p>
              <div className="mt-2 md:mx-auto md:max-w-3xl">
                <Clip key={`${daily.document}:${daily.id}`} session={session} clip={daily} book={byDoc.get(daily.document)} onShare={setSharing} onDelete={setDeleting} onSaved={savedNote} showBook onMicroblog={microblog ? addToMicroblog : null} sending={sending} />
              </div>
            </section>
          )}

          <div className="mt-6 flex flex-wrap items-center gap-3 md:flex-nowrap">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-3.5 left-4 size-5 text-stone-400" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search clippings"
                placeholder="Search clippings"
                enterKeyHint="search"
                className="h-12 w-full rounded-xl bg-surface pr-4 pl-12 text-base text-stone-900 ring-1 ring-stone-950/10 outline-none placeholder:text-stone-400 focus:ring-2 focus:ring-brand-500/60"
              />
            </div>
            <div className="relative order-last mt-1 min-w-0 basis-full md:order-none md:mt-0 md:w-48 md:basis-auto md:shrink-0 lg:w-64">
              <select
                aria-label="Filter clippings by book"
                value={only ?? ''}
                onChange={(e) => setOnly(e.target.value || null)}
                className="h-12 w-full min-w-0 rounded-xl bg-surface px-3 text-base text-stone-900 ring-1 ring-stone-950/10 outline-none focus:ring-2 focus:ring-brand-500/60 md:appearance-none md:pr-10"
              >
                <option value="">All books ({all.length})</option>
                {[...counts].map(([doc, n]) => (
                  <option key={doc} value={doc}>{byDoc.get(doc).title || byDoc.get(doc).filename} ({n})</option>
                ))}
              </select>
              <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-3.5 right-3.5 hidden size-5 text-stone-400 md:block" />
            </div>
            <details className="relative shrink-0 md:order-last">
              <summary aria-label="Export clippings" title="Export clippings" className="grid size-11 cursor-pointer list-none place-items-center rounded-full text-stone-600 hover:bg-stone-100 active:bg-stone-200 [&::-webkit-details-marker]:hidden">
                <FileDown aria-hidden="true" className="size-5" strokeWidth={1.75} />
              </summary>
              <div className="absolute right-0 z-20 mt-1 w-48 rounded-xl bg-surface p-2 shadow-lg ring-1 ring-stone-950/10">
                <button onClick={(e) => exportMd(false, e)} className="flex h-11 w-full items-center gap-2 rounded-lg px-3 text-sm font-medium text-stone-700 hover:bg-stone-100">
                  <Copy className="size-4" /> Copy Markdown
                </button>
                {isApp && (
                  <button onClick={(e) => exportMd(true, e)} className="flex h-11 w-full items-center gap-2 rounded-lg px-3 text-sm font-medium text-stone-700 hover:bg-stone-100">
                    <FileDown className="size-4" /> Save .md
                  </button>
                )}
              </div>
            </details>
          </div>

          {groups.length === 0 && (
            <EmptyState compact icon={Search} title="No clippings match">
              Try another word, or clear the book filter.
            </EmptyState>
          )}
          {groups.map(({ book, clips }) => (
            <section key={book.document} className="mt-8">
              <a href={`#/book/${book.document}`} className="flex items-center gap-3">
                <Cover session={session} book={book} small className="w-10" />
                <div className="min-w-0">
                  <h2 className="truncate font-display text-lg font-semibold text-stone-900">{book.title || book.filename}</h2>
                  <p className="truncate text-sm text-stone-500">{book.author}</p>
                </div>
              </a>
              <div className="mt-3 grid grid-cols-1 gap-x-8 md:grid-cols-2">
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
  return (
    <ActionSheet title="Recreate clippings post?" actionLabel="Recreate post" pendingLabel="Queuing…" onClose={onClose} onConfirm={async () => {
      setBusy(true)
      try {
        await api.recreateMicroblogPost(session, post.document, target)
        onDone()
      } finally { setBusy(false) }
    }}>
      This republishes this book’s collected clippings. Future clippings for this book will update the replacement on the chosen blog.
      <label className="mt-3 flex items-start gap-2">
        <input type="radio" name="recreate-blog" value="original" checked={target === 'original'} disabled={busy} onChange={() => setTarget('original')} className="mt-1" />
        <span className="break-all">Previous blog: {original}</span>
      </label>
      {currentBlog?.uid !== post.destination && <label className="mt-3 flex items-start gap-2">
        <input type="radio" name="recreate-blog" value="current" checked={target === 'current'} disabled={busy || !currentBlog} onChange={() => setTarget('current')} className="mt-1" />
        <span className="break-all">Current clippings blog: {currentBlog ? `${currentBlog.name} (${currentBlog.uid})` : blogs ? 'Choose an available blog in Settings first.' : 'Loading…'}</span>
      </label>}
      {currentBlog?.uid === post.destination && <span className="mt-3 block">The current clippings blog is also the previous blog.</span>}
      {error && <span className="mt-3 block">Could not load the current clippings blog. <button type="button" onClick={reload} className="font-medium text-brand-600">Retry</button></span>}
    </ActionSheet>
  )
}
