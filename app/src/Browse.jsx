import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { impactFeedback, selectionFeedback } from '@tauri-apps/plugin-haptics'
import { BookOpen, ChevronRight, Download, GripVertical, Loader2, Pencil, Plus, Search, Send as SendIcon, Server, Trash2 } from 'lucide-react'
import { isApp } from './api.js'
import { t } from './i18n.js'
import { loadDevicePrefs } from './device.js'
import { browseRetryKey, checkCatalog, download, downloadAuthor, downloads, feed as fetchFeed, image, loadCatalogs, moveCatalog, navRows, needsAuthedImage, pendingBrowseCopy, person, pullCatalogs, pushCatalogs, readable, rememberBrowseCopy, saveCatalogs, search, sendBook } from './catalogs.js'
import { bookSentNotice, progressLabel } from './Send.jsx'
import { CrossPointOpds } from './Settings.jsx'
import ConversionLog from './ConversionLog.jsx'
import { useNativeButton } from './tabbar.js'
import { transferProgress } from './epub/log.js'
import { uuid } from './ids.js'
import { BackBar, Card, ConnectionLine, EmptyAction, EmptyState, lostConnection, OfflineNote, plainError, SearchField, SearchToggle, Sheet, Spinner, notify, segment, segments } from './ui.jsx'
import { useNativeSheet } from './nativeSheet.js'
import { ReaderSheet, localEpubs, preloadReader } from './ReadBook.jsx'

// Hash routes:
//   #/browse                         storefront: a block of rails per catalog
//   #/browse/search/<query>          search every catalog
//   #/browse/manage                  add / edit catalogs
//   #/browse/<catalog>               a catalog's root feed
//   #/browse/<catalog>/f/<feed url>  any feed in it
//   #/browse/<catalog>/s/<query>     search one catalog
//   #/browse/<catalog>/b/<entry id>  a book's publication page
const href = (cat, kind, value) => `#/browse/${cat.id}${kind ? `/${kind}/${encodeURIComponent(value)}` : ''}`
// Descriptions arrive as plain text, escaped HTML or tidied XHTML; keep paragraph breaks either way.
const text = (html) =>
  html
    ? new DOMParser()
        .parseFromString(html.replace(/<\/(p|div|li|h\d)>|<br\s*\/?>/gi, '$&\n\n'), 'text/html')
        .body.textContent.replace(/\n{3,}/g, '\n\n')
        .trim()
    : ''
// Facts the page already shows elsewhere (title, authors, tags, language).
const SHOWN = new Set(['Title', 'Author', 'Authors', 'Subject', 'Subjects', 'Language', 'EBook No.', 'Category', 'LoCC'])
// Split a description into prose and "Label: value" facts (Gutenberg-style metadata blocks).
function describe(raw) {
  const about = []
  const details = []
  let summary = null
  for (const p of text(raw).split(/\n{2,}/).map((x) => x.trim()).filter(Boolean)) {
    const m = /^([A-Z][A-Za-z .]{1,24}):\s+([\s\S]+)$/.exec(p)
    if (!m) about.push(p)
    else if (m[1] === 'Summary' || m[1] === 'Description') summary = m[2]
    else if (!SHOWN.has(m[1])) details.push([m[1], m[2]])
  }
  // With a real summary, loose lines ("This edition had all images removed.") are notes.
  if (summary) return { about: [summary], details: [...about.map((a) => [t('catalogs.book.note'), a]), ...details] }
  return { about, details }
}
const input =
  'h-12 w-full rounded-xl bg-surface px-4 text-base text-stone-900 ring-1 ring-stone-950/10 outline-none placeholder:text-stone-400 focus:ring-2 focus:ring-brand-500/60'
const MAX_RAILS = 6

// Entries opened from a list, by id, so the book page can render without refetching.
// ponytail: in-memory only; after an app restart a book URL falls back to "go back".
const opened = new Map()
const openBook = (cat) => (entry) => {
  const key = entry.id || entry.title
  opened.set(key, entry)
  location.hash = href(cat, 'b', key)
}

// The image to put in an <img>: the URL itself, or, behind a login, the data: URL the
// app fetched with the catalog's credentials (undefined while loading, null if it failed).
// Only fetched once the cover nears the screen, like <img loading="lazy">.
function useCoverSrc(cat, url, seen) {
  const authed = needsAuthedImage(cat, url)
  const [loaded, setLoaded] = useState(null) // { url, src }
  useEffect(() => {
    if (!authed || !seen) return
    let live = true
    image(cat, url).then(
      (src) => live && setLoaded({ url, src }),
      () => live && setLoaded({ url, src: null }),
    )
    return () => {
      live = false
    }
  }, [cat, url, authed, seen])
  if (!authed) return url
  return loaded?.url === url ? loaded.src : undefined
}

// Whether the element has come near the screen (stays true once it has).
function useSeen() {
  const ref = useRef(null)
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (seen || !ref.current) return
    const io = new IntersectionObserver(([e]) => e.isIntersecting && setSeen(true), { rootMargin: '300px' })
    io.observe(ref.current)
    return () => io.disconnect()
  }, [seen])
  return [ref, seen]
}

function Cover({ cat, entry, className = '' }) {
  const [broken, setBroken] = useState(false)
  const [ref, seen] = useSeen()
  // The full cover even in grids: some servers' thumbnails (Calibre's) are too small
  // for a phone screen. Covers only load as they near the screen.
  const src = useCoverSrc(cat, entry.cover ?? entry.thumbnail, seen)
  const frame = `aspect-[2/3] overflow-hidden rounded-md shadow-sm ring-1 ring-stone-950/10 ${className}`
  if (src && !broken) return <img ref={ref} src={src} alt="" loading="lazy" onError={() => setBroken(true)} className={`${frame} block h-auto max-w-full object-cover`} />
  return (
    <div ref={ref} className={`${frame} flex flex-col justify-between bg-cover p-2`}>
      <p className="line-clamp-4 font-serif text-xs/tight font-semibold text-stone-800">{entry.title}</p>
      <p className="line-clamp-2 text-[0.6rem]/tight text-stone-500">{entry.authors.map(person)[0]}</p>
    </div>
  )
}

// block + w-full: a button otherwise sizes to its content, and a wide cover image blows out its slot.
function Tile({ cat, entry, onOpen }) {
  return (
    <button onClick={() => onOpen(entry)} className="group block w-full min-w-0 text-left">
      <Cover cat={cat} entry={entry} className="w-full transition group-active:scale-[0.98] md:group-hover:-translate-y-0.5 md:group-hover:shadow-md" />
      <p className="mt-2 line-clamp-2 text-sm/5 font-semibold text-stone-900">{entry.title}</p>
      <p className="truncate text-xs text-stone-500">{entry.authors.map(person).join(', ')}</p>
    </button>
  )
}

const gridClass = 'grid grid-cols-3 gap-x-3 gap-y-5 sm:grid-cols-4 md:gap-x-5 lg:grid-cols-5 xl:grid-cols-6'

function Grid({ cat, entries, onOpen }) {
  return (
    <div className={gridClass}>
      {entries.map((e, i) => (
        <Tile key={`${e.id}-${i}`} cat={cat} entry={e} onOpen={onOpen} />
      ))}
    </div>
  )
}

// Horizontal, swipeable row that snaps to items; bleeds to the screen edge.
function Rail({ title, more, children }) {
  return (
    <section className="mt-7">
      <div className="flex items-baseline justify-between gap-4">
        <h3 className="min-w-0 truncate font-display text-xl font-semibold text-stone-900">{title}</h3>
        {more && (
          <a href={more} className="shrink-0 text-sm font-semibold text-brand-600">
            {t('catalogs.seeAll')}
          </a>
        )}
      </div>
      <div className="-mx-4 mt-3 flex snap-x snap-mandatory scroll-px-4 gap-3 overflow-x-auto px-4 pb-2 [scrollbar-width:none] md:-mx-8 md:scroll-px-8 md:gap-4 md:px-8 lg:-mx-12 lg:scroll-px-12 lg:px-12">
        {children}
      </div>
    </section>
  )
}

const railItem = 'w-28 shrink-0 snap-start sm:w-32 md:w-36'

function CoverRail({ cat, title, more, entries, onOpen }) {
  return (
    <Rail title={title} more={more}>
      {entries.map((e, i) => (
        <div key={`${e.id}-${i}`} className={railItem}>
          <Tile cat={cat} entry={e} onOpen={onOpen} />
        </div>
      ))}
    </Rail>
  )
}

function SkeletonRail({ title }) {
  return (
    <Rail title={title}>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className={railItem}>
          <div className="aspect-[2/3] animate-pulse rounded-md bg-stone-200" />
          <div className="mt-2 h-3 w-3/4 animate-pulse rounded bg-stone-200" />
        </div>
      ))}
    </Rail>
  )
}

// The catalog's own page for this book, when the list entry only summarises it:
// Gutenberg's per-book feed (no downloads in lists), an OPDS 1 "complete entry",
// or an OPDS 2 publication document.
function detailLink(entry) {
  return entry.navigation.find((l) => {
    const m = l.mime ?? ''
    if (l.rel === 'related') return false
    if (m.includes('type=entry') || m.includes('opds-publication')) return true
    return entry.acquisitions.length === 0 && (l.rel === 'subsection' || m.includes('opds-catalog'))
  })
}

// Publication page: common-stacks' Book screen, in this app's layout.
function BookPage({ cat, entryKey, session }) {
  const [entry, setEntry] = useState(() => opened.get(entryKey))
  const [resolving, setResolving] = useState(false)
  const [format, setFormat] = useState(null)
  const [job, setJob] = useState(null) // { state, progress, error, sent, reading }
  const [reading, setReading] = useState(null)
  useEffect(() => {
    const listed = opened.get(entryKey)
    const detail = listed && detailLink(listed)
    if (!detail) return
    let live = true
    setResolving(true)
    fetchFeed(cat, detail.href)
      .then((f) => {
        if (!live || !f.entries.length) return
        // Gutenberg splits one book into variants (with / without images); offer all their formats.
        const [main, ...rest] = f.entries
        const acquisitions = [...listed.acquisitions, ...main.acquisitions, ...rest.flatMap((e) => e.acquisitions)].filter(
          (a, i, all) => all.findIndex((b) => b.href === a.href) === i
        )
        const longer = (a, b) => ((a ?? '').length >= (b ?? '').length ? a : b)
        setEntry({
          ...listed,
          ...main,
          acquisitions,
          summary: longer(main.summary, listed.summary),
          authors: main.authors.length ? main.authors : listed.authors,
          cover: main.cover ?? listed.cover,
          thumbnail: listed.thumbnail ?? main.thumbnail,
          navigation: [...main.navigation, ...listed.navigation],
        })
      })
      .catch(() => {})
      .finally(() => live && setResolving(false))
    return () => {
      live = false
    }
  }, [cat, entryKey])

  // Loaded ahead, so Read opens the reader without a wait.
  useEffect(() => { if (isApp && entry && readable(entry)[0]?.rank === 0) preloadReader() }, [entry])

  if (!entry) {
    return (
      <div className="px-4 pt-6 md:px-8 md:pt-6 lg:px-12">
        <BackBar back={href(cat)} label={cat.name} />
        <p className="py-16 text-center text-sm text-stone-500">{t('catalogs.book.openAgain')}</p>
      </div>
    )
  }

  const formats = readable(entry)
  const chosen = formats.find((f) => f.href === format?.href) ?? formats[0]
  const secondary = 'flex h-14 min-w-0 items-center justify-center gap-2 rounded-2xl bg-surface px-4 text-base font-semibold whitespace-nowrap text-stone-700 ring-1 ring-stone-950/10 active:bg-stone-100 disabled:opacity-60'
  // Only EPUBs open in the app's reader.
  const canRead = isApp && chosen?.rank === 0
  async function read() {
    setJob({ state: 'working', progress: null, sent: false, reading: true, logs: [] })
    try {
      // A copy already on this phone (downloaded or opened before) is read again; otherwise
      // the chosen format is downloaded to the Send shelf first.
      const find = await localEpubs()
      const book = find({ title: entry.title, author: downloadAuthor(entry) })
        ?? await download(cat, entry, chosen, (progress) => setJob((j) => ({ ...j, progress })))
      setJob(null)
      setReading(book)
    } catch (e) {
      setJob((j) => ({ ...j, state: 'error', error: plainError(String(e)) }))
      notify({ error: true, title: t('catalogs.book.openFailed'), detail: String(e) })
    }
  }
  async function run(alsoSend) {
    setJob({ state: 'working', progress: null, sent: alsoSend, logs: [] })
    try {
      const retryKey = browseRetryKey(cat.id, entryKey, chosen.href)
      const kept = pendingBrowseCopy(retryKey)
      const onShelf = kept && (await downloads()).some(d => d.name === kept)
      if (kept && !onShelf) rememberBrowseCopy(kept, null)
      const book = onShelf ? { name: kept } : await download(cat, entry, chosen, (progress) => setJob((j) => ({ ...j, progress })))
      const prefs = loadDevicePrefs()
      if (alsoSend || !onShelf) rememberBrowseCopy(book.name, alsoSend ? retryKey : null)
      const result = alsoSend ? await sendBook(book.name, prefs, (event) => setJob((j) => transferProgress(j, event))) : null
      setJob((j) => ({ ...j, state: 'done', sent: alsoSend, skipped: result?.skipped }))
      notify(
        alsoSend
          ? bookSentNotice(result, prefs.folder)
          : { title: t('catalogs.book.downloaded'), detail: t('catalogs.book.onShelf', { title: entry.title }) }
      )
    } catch (e) {
      setJob((j) => ({ ...j, state: 'error', error: plainError(String(e)) }))
      notify({ error: true, title: alsoSend ? t('catalogs.book.sendFailed') : t('catalogs.book.downloadFailed'), detail: String(e) })
    }
  }

  const { about, details } = describe(entry.summary)
  // "More like this": same author / subject feeds the catalog links from the entry.
  const related = entry.navigation.filter((l, i, all) => l.rel === 'related' && l.title && all.findIndex((x) => x.href === l.href) === i).slice(0, 8)
  const facts = [entry.published?.slice(0, 4), entry.language?.toUpperCase(), cat.name].filter(Boolean)

  return (
    <div className="px-4 pt-6 pb-8 md:px-8 md:pt-6 lg:px-12">
      <BackBar back="history" label={t('common.back')} />
      {reading && <ReaderSheet session={session} file={reading} onClose={() => setReading(null)} />}
      <div className="mt-3 md:grid md:grid-cols-[15rem_1fr] md:items-start md:gap-10 lg:grid-cols-[18rem_1fr] lg:gap-14">
        <aside className="md:sticky md:top-8">
          <Cover cat={cat} entry={entry} className="mx-auto w-44 shadow-lg md:w-full" />
        </aside>

        <div className="@container mt-6 md:mt-0 md:max-w-2xl">
          <h1 className="text-center font-display text-3xl/tight font-semibold tracking-tight text-balance text-title md:text-left md:text-4xl/tight">{entry.title}</h1>
          <p className="mt-2 text-center text-base text-stone-600 md:text-left">{entry.authors.map(person).join(', ')}</p>
          {entry.series && <p className="mt-1 text-center text-sm text-stone-500 md:text-left">{entry.series}</p>}
          <p className="mt-3 text-center font-mono text-xs text-stone-400 md:text-left">{facts.join(' · ')}</p>

          {resolving && !formats.length ? (
            <Spinner />
          ) : formats.length === 0 ? (
            <Card className="mt-6 p-4 text-sm/6 text-stone-600">
              {t('catalogs.book.noFormat')}
            </Card>
          ) : (
            <div className="mt-6">
              {formats.length > 1 && (
                <label className="mb-4 flex min-h-11 items-center justify-between gap-4 border-y border-stone-200 text-sm text-stone-500">
                  {t('catalogs.book.format')}
                  <select
                    value={chosen?.href}
                    onChange={(e) => setFormat(formats.find((f) => f.href === e.target.value))}
                    className="min-h-11 min-w-0 truncate rounded-lg bg-transparent px-2 text-right text-base font-medium text-brand-700"
                  >
                    {formats.map((f) => <option key={f.href} value={f.href}>{f.label}</option>)}
                  </select>
                </label>
              )}
              <div className="grid gap-2">
                <button
                  disabled={job?.state === 'working'}
                  onClick={() => run(true)}
                  className="flex h-14 min-w-0 items-center justify-center gap-2 rounded-2xl bg-brand-500 px-4 text-base font-semibold whitespace-nowrap text-white shadow-sm active:scale-[0.98] disabled:opacity-60"
                >
                  {job?.state === 'working' && job.sent ? <Loader2 className="size-5 animate-spin" /> : <SendIcon className="size-5" />} {t('catalogs.book.send')}
                </button>
                <div className={`grid gap-2 ${canRead ? 'grid-cols-2' : ''}`}>
                  <button
                    disabled={job?.state === 'working'}
                    onClick={() => run(false)}
                    className={secondary}
                  >
                    {job?.state === 'working' && !job.sent && !job.reading ? <Loader2 className="size-5 animate-spin" /> : <Download className="size-5" />} {t('catalogs.book.download')}
                  </button>
                  {canRead && (
                    <button
                      disabled={job?.state === 'working'}
                      onClick={read}
                      className={secondary}
                    >
                      {job?.state === 'working' && job.reading ? <Loader2 className="size-5 animate-spin" /> : <BookOpen className="size-5" />} {t('catalogs.book.read')}
                    </button>
                  )}
                </div>
              </div>
              <ConversionLog entries={job?.logs}>
                {(details) => job && (
                  <p className={`mt-3 flex items-center justify-center text-sm ${job.state === 'error' ? 'text-red-600' : 'text-stone-600'}`}>
                    <span>
                      {job.state === 'working'
                        ? !job.sent && !job.progress ? t('catalogs.book.downloading') : progressLabel(job.progress)
                        : job.state === 'done'
                          ? job.sent
                            ? job.skipped || t('catalogs.book.onReader')
                            : t('catalogs.book.sendLater')
                          : job.error}
                    </span>
                    {details}
                  </p>
                )}
              </ConversionLog>
            </div>
          )}

          {about.length > 0 && (
            <section className="mt-8">
              <h2 className="font-display text-xl font-semibold text-stone-900">{t('catalogs.book.about')}</h2>
              {about.map((p, i) => (
                <p key={i} className="mt-2 text-[0.95rem]/7 text-stone-700">
                  {p}
                </p>
              ))}
            </section>
          )}

          {entry.categories.length > 0 && (
            <div className="mt-6 flex flex-wrap gap-2">
              {entry.categories.slice(0, 12).map((c) => (
                <span key={c} className="rounded-full bg-stone-200/60 px-3 py-1 text-xs font-medium text-stone-600">
                  {c}
                </span>
              ))}
            </div>
          )}

          {details.length > 0 && (
            <section className="mt-8">
              <h2 className="font-display text-xl font-semibold text-stone-900">{t('catalogs.book.details')}</h2>
              <Card className="mt-3 divide-y divide-stone-100">
                {details.map(([label, value], i) => (
                  <div key={i} className="px-4 py-3 sm:grid sm:grid-cols-[9rem_1fr] sm:gap-4">
                    <dt className="text-xs font-medium text-stone-500 sm:pt-0.5">{label}</dt>
                    <dd className="mt-0.5 text-sm/6 break-words text-stone-800 sm:mt-0">{value}</dd>
                  </div>
                ))}
              </Card>
            </section>
          )}


          {related.length > 0 && (
            <section className="mt-8">
              <h2 className="font-display text-xl font-semibold text-stone-900">{t('catalogs.book.related')}</h2>
              <Card className="mt-3 divide-y divide-stone-100">
                {related.map((l) => (
                  <a key={l.href} href={href(cat, 'f', l.href)} className="flex min-h-12 items-center gap-3 px-4 py-2.5 active:bg-stone-50">
                    <span className="min-w-0 flex-1 text-sm font-medium text-stone-800">{l.title.replace(/…$/, '')}</span>
                    <ChevronRight className="size-4 text-stone-300" />
                  </a>
                ))}
              </Card>
            </section>
          )}
        </div>
      </div>
    </div>
  )
}

// One rail on the storefront: a catalog section, loaded on its own.
function SectionRail({ cat, link }) {
  const [feed, setFeed] = useState(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    fetchFeed(cat, link.href).then(
      (f) => live && setFeed(f),
      () => live && setFailed(true)
    )
    return () => {
      live = false
    }
  }, [cat, link.href])
  const title = link.title ?? t('catalogs.browse')
  const more = href(cat, 'f', link.href)
  if (failed) return null
  if (!feed) return <SkeletonRail title={title} />
  const books = feed.groups.length ? feed.groups.flatMap((g) => g.entries) : feed.entries
  if (books.length) return <CoverRail cat={cat} title={title} more={more} entries={books.slice(0, 24)} onOpen={openBook(cat)} />
  // A section of sub-sections (genres, authors...): swipeable category tiles.
  const subs = navRows(feed.navigation).slice(0, 24)
  if (!subs.length) return null
  return (
    <Rail title={title} more={more}>
      {subs.map((l, i) => (
        <a
          key={`${l.href}-${i}`}
          href={href(cat, 'f', l.href)}
          className="flex h-20 w-40 shrink-0 snap-start items-end rounded-xl bg-surface p-3 ring-1 ring-stone-950/5 active:bg-stone-50"
        >
          <span className="line-clamp-2 text-sm/5 font-semibold text-stone-800">{l.title}</span>
        </a>
      ))}
    </Rail>
  )
}

// named: the page shows several catalogs, so say whose error it is.
function CatalogError({ cat, error, named, className = 'mt-3' }) {
  if (lostConnection(error)) return <ConnectionLine role="alert" className={className}>{t('catalogs.cantConnect', { name: cat.name })}</ConnectionLine>
  const status = /HTTP status .*?\((\d+)/.exec(error)?.[1]
  if (status) return <p role="alert" className={`text-sm text-stone-500 ${className}`}>{t('catalogs.problem', { name: cat.name, status })}</p>
  return <p role="alert" className={`text-sm text-red-600 ${className}`}>{named && `${cat.name}: `}{plainError(error.replace(/^Error: /, ''))}</p>
}

// A catalog on the storefront: its root feed fanned out into rails (common-stacks' Library layout).
function CatalogBlock({ cat }) {
  const [root, setRoot] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    fetchFeed(cat).then(
      (f) => live && setRoot(f),
      (e) => live && setError(String(e))
    )
    return () => {
      live = false
    }
  }, [cat])

  let body
  if (error) body = <CatalogError cat={cat} error={error} />
  else if (!root) body = <SkeletonRail title={t('common.loading')} />
  else if (root.entries.length && !root.groups.length) {
    body = <CoverRail cat={cat} title={root.title} more={href(cat)} entries={root.entries.slice(0, 24)} onOpen={openBook(cat)} />
  } else {
    // OPDS 2 groups arrive with their books; nav sections load their own rails.
    const lanes = root.groups.filter((g) => g.entries.length)
    let sections = navRows(root.navigation).filter((l) => !lanes.some((g) => g.href === l.href))
    const seriesIndex = sections.findIndex((l) => /^by series$/i.test(l.title?.trim() ?? ''))
    const publisherIndex = sections.findIndex((l) => /^by publisher$/i.test(l.title?.trim() ?? ''))
    if (seriesIndex !== -1 && publisherIndex !== -1) {
      const series = sections[seriesIndex]
      sections = sections.filter((_, i) => i !== seriesIndex && i !== publisherIndex)
      sections.splice(Math.min(seriesIndex, publisherIndex), 0, series)
    }
    body = (
      <>
        {lanes.slice(0, MAX_RAILS).map((g, i) => (
          <CoverRail key={`g${i}`} cat={cat} title={g.title} more={g.href && href(cat, 'f', g.href)} entries={g.entries} onOpen={openBook(cat)} />
        ))}
        {sections.slice(0, Math.max(0, MAX_RAILS - lanes.length)).map((l) => (
          <SectionRail key={l.href} cat={cat} link={l} />
        ))}
      </>
    )
  }

  return (
    <section className="mt-10 first:mt-6">
      <a href={href(cat)} className="inline-flex items-center gap-2">
        <h2 className="font-display text-2xl font-semibold tracking-tight text-stone-900">{cat.name}</h2>
        <ChevronRight className="size-5 text-stone-400" />
      </a>
      {body}
    </section>
  )
}

// The search icon at the top right, and the field it opens under the title.
// noMatches: starts open, so the words can be changed right away.
function SearchBox({ value = '', onSubmit, label, noMatches = false, className = 'top-6! right-3' }) {
  const [toggled, setOpen] = useState(null)
  const open = toggled ?? noMatches
  const [q, setQ] = useState(value)
  return (
    <>
      <SearchToggle open={open} onToggle={() => setOpen(!open)} className={className} />
      {open && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (q.trim()) onSubmit(q.trim())
          }}
        >
          <SearchField value={q} onChange={setQ} label={label} autoFocus={!!toggled} />
        </form>
      )}
    </>
  )
}

const searchAll = (q) => (location.hash = `#/browse/search/${encodeURIComponent(q)}`)

function Storefront({ catalogs }) {
  return (
    <div className="px-4 pt-6 pb-4 md:px-8 md:pt-6 lg:px-12">
      <h1 className="font-display text-[2.125rem]/11 font-semibold text-title">{t('catalogs.online')}</h1>
      <OfflineNote stale={false} />
      <SearchBox className="right-14" label={t('catalogs.search.all')} onSubmit={searchAll} />
      {catalogs.length === 0 && (
        <div className="mt-6 md:max-w-2xl">
          <EmptyState icon={Server} note={t('catalogs.empty.note')} title={t('catalogs.empty.title')} action={<EmptyAction href="#/browse/manage">{t('catalogs.add')}</EmptyAction>}>
            {t('catalogs.empty.storefront')}
          </EmptyState>
        </div>
      )}
      {catalogs.map((c) => (
        <CatalogBlock key={c.id} cat={c} />
      ))}
    </div>
  )
}

const NoMatches = () => (
  <EmptyState compact icon={Search} title={t('catalogs.search.none')}>
    {t('catalogs.search.noneHint')}
  </EmptyState>
)

// Search every catalog at once, keeping the source attached to each result.
function SearchAll({ catalogs, query, home }) {
  // In the order the catalogs answer, so late books never move the ones on screen.
  const [results, setResults] = useState([])
  const current = useRef(null)
  function ask(cats) {
    const run = current.current
    const add = (result) => current.current === run && setResults((r) => [...r, result])
    for (const cat of cats) {
      search(cat, query).then(
        (f) => add({ cat, entries: f.groups.length ? f.groups.flatMap((g) => g.entries) : f.entries, next: f.next }),
        (e) => add({ cat, error: String(e) })
      )
    }
  }
  useEffect(() => {
    current.current = {}
    setResults([])
    ask(catalogs)
    return () => {
      current.current = null
    }
  }, [catalogs, query])
  const entries = results.flatMap(({ cat, entries = [] }) => entries.map((entry) => ({ cat, entry })))
  const waiting = catalogs.filter((c) => !results.some((r) => r.cat.id === c.id))
  const loading = waiting.length > 0
  const errors = loading ? [] : results.filter((r) => r.error)
  const noMatches = !loading && !entries.length && errors.length < results.length
  function retry() {
    setResults(results.filter((r) => !r.error))
    ask(errors.map((r) => r.cat))
  }
  return (
    <div className="px-4 pt-6 pb-4 md:px-8 md:pt-6 lg:px-12">
      <BackBar {...home} />
      <h1 className="mt-2 font-display text-3xl/tight font-semibold tracking-tight text-title">{t('catalogs.search.query', { query })}</h1>
      <SearchBox value={query} label={t('catalogs.search.all')} onSubmit={searchAll} noMatches={noMatches} />
      {/* Keeps its height while empty, so an error doesn't push the books down. */}
      <div className="mt-1 flex min-h-5 items-center justify-between gap-4">
        <div className="min-w-0">
          {errors.map(({ cat, error }) => <CatalogError key={cat.id} cat={cat} error={error} named className="" />)}
        </div>
        {errors.length > 0 && <button type="button" onClick={retry} className="-my-3 min-h-11 shrink-0 text-sm font-semibold text-brand-600">{t('common.retry')}</button>}
      </div>
      {entries.length > 0 && (
        <ul aria-label={t('catalogs.search.results')} className={`mt-3 ${gridClass}`}>
          {entries.map(({ cat, entry }, i) => (
            <li key={`${cat.id}-${entry.id}-${i}`} className="min-w-0">
              <Tile cat={cat} entry={entry} onOpen={openBook(cat)} />
              <p className="mt-1 truncate text-xs text-stone-500">{cat.name}</p>
            </li>
          ))}
        </ul>
      )}
      {loading && <Spinner>{waiting.length === 1
        ? t(results.length ? 'catalogs.search.stillOne' : 'catalogs.search.one', { name: waiting[0].name })
        : t(results.length ? 'catalogs.search.stillMany' : 'catalogs.search.many', { count: waiting.length })}</Spinner>}
      {noMatches && <NoMatches />}
      <div className="mt-6 flex flex-wrap gap-x-6 gap-y-2">
        {results.filter((r) => r.next).map(({ cat }) => (
          <a key={cat.id} href={href(cat, 's', query)} className="flex min-h-11 items-center text-sm font-semibold text-brand-600">
            {t('catalogs.search.more', { name: cat.name })}
          </a>
        ))}
      </div>
    </div>
  )
}

function FeedView({ cat, url, query, home }) {
  const [state, setState] = useState({ feed: null, error: null })
  const [more, setMore] = useState(false)

  useEffect(() => {
    let live = true
    setState({ feed: null, error: null })
    ;(query ? search(cat, query) : fetchFeed(cat, url)).then(
      (feed) => live && setState({ feed, error: null }),
      (error) => live && setState({ feed: null, error: String(error) })
    )
    return () => {
      live = false
    }
  }, [cat, url, query])

  async function loadMore() {
    setMore(true)
    try {
      const next = await fetchFeed(cat, state.feed.next)
      setState(({ feed }) => ({
        feed: { ...next, title: feed.title, entries: [...feed.entries, ...next.entries], navigation: [...feed.navigation, ...next.navigation] },
      }))
    } finally {
      setMore(false)
    }
  }

  const { feed, error } = state
  const rows = feed ? navRows(feed.navigation) : []
  // Grouped feeds (OPDS 2 lanes) also flatten their books into entries; show the lanes instead.
  const loose = feed?.groups.length && !query ? [] : (feed?.entries ?? [])
  const empty = feed && !rows.length && !loose.length && !feed.groups.length
  const noMatches = !!(empty && query)
  const open = openBook(cat)

  return (
    <div className="px-4 pt-6 pb-6 md:px-8 md:pt-6 lg:px-12">
      <BackBar {...(url || query ? { back: 'history', label: t('common.back') } : home)} />
      <h1 className="mt-2 font-display text-3xl/tight font-semibold tracking-tight text-title">
        {query ? t('catalogs.search.query', { query }) : (feed?.title ?? cat.name)}
      </h1>
      {(query || (feed && feed.title !== cat.name)) && <p className="mt-1 text-sm text-stone-500">{cat.name}</p>}
      <SearchBox value={query} label={t('catalogs.search.catalog', { name: cat.name })} onSubmit={(q) => (location.hash = href(cat, 's', q))} noMatches={noMatches} />

      {error && <CatalogError cat={cat} error={error} className="mt-1" />}
      {!feed && !error && <Spinner>{query && t('catalogs.search.busy')}</Spinner>}

      {feed && (
        <>
          {feed.facets.map((g) => (
            <div key={g.title} className="-mx-4 mt-5 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none] md:mx-0 md:flex-wrap md:px-0">
              {g.title && <span className="shrink-0 self-center text-xs font-medium text-stone-500">{g.title}</span>}
              {g.facets.map((f) => (
                <a
                  key={f.href}
                  href={href(cat, 'f', f.href)}
                  className={`shrink-0 rounded-full px-3 py-1.5 text-sm font-medium ${f.active ? 'bg-brand-500 text-white' : 'bg-surface text-stone-600 ring-1 ring-stone-950/10'}`}
                >
                  {f.title}
                  {f.count != null && <span className="ml-1 font-mono text-xs opacity-70">{f.count}</span>}
                </a>
              ))}
            </div>
          ))}

          {rows.length > 0 && (
            <Card className="mt-5 divide-y divide-stone-100">
              {rows.map((l, i) => (
                <a key={`${l.href}-${i}`} href={href(cat, 'f', l.href)} className="flex min-h-14 items-center gap-3 px-4 py-3 active:bg-stone-50">
                  <BookOpen className="size-5 shrink-0 text-stone-400" strokeWidth={1.75} />
                  <span className="min-w-0 flex-1 text-[0.95rem] font-medium text-stone-900">{l.title ?? l.href}</span>
                  <ChevronRight className="size-5 text-stone-300" />
                </a>
              ))}
            </Card>
          )}

          {!query && feed.groups.map((g, gi) => (
            <CoverRail key={`${g.title}-${gi}`} cat={cat} title={g.title} more={g.href && href(cat, 'f', g.href)} entries={g.entries} onOpen={open} />
          ))}

          {loose.length > 0 && (
            <div className="mt-6">
              <Grid cat={cat} entries={loose} onOpen={open} />
            </div>
          )}

          {noMatches && <NoMatches />}
          {empty && !query && (
            <EmptyState compact icon={BookOpen} title={t('catalogs.emptyFeed.title')}>
              {t('catalogs.emptyFeed.body')}
            </EmptyState>
          )}

          {feed.next && (
            <button
              onClick={loadMore}
              disabled={more}
              className="mx-auto mt-6 flex h-12 items-center gap-2 rounded-full bg-surface px-6 text-sm font-semibold text-stone-700 ring-1 ring-stone-950/10 active:bg-stone-100"
            >
              {more ? <Loader2 className="size-4 animate-spin" /> : t('catalogs.loadMore')}
            </button>
          )}
        </>
      )}
    </div>
  )
}

function CatalogForm({ initial, onSave, onCancel }) {
  const [c, setC] = useState(initial ?? { name: '', url: '', auth: { kind: 'none' } })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const auth = (patch) => setC({ ...c, auth: { ...c.auth, ...patch } })

  async function submit(e) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    const url = /^https?:\/\//i.test(c.url.trim()) ? c.url.trim() : `https://${c.url.trim()}`
    try {
      const f = await checkCatalog({ ...c, url })
      onSave({ ...c, url, id: c.id ?? f.id ?? uuid(), name: c.name.trim() || f.title || new URL(url).host }, initial)
    } catch (err) {
      setError(plainError(String(err?.message ?? err)))
    }
    setBusy(false)
  }

  return (
    <form onSubmit={submit} className="mt-4 space-y-3">
      <input className={input} placeholder={t('catalogs.form.address')} value={c.url} onChange={(e) => setC({ ...c, url: e.target.value })} inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} required />
      <input className={input} placeholder={t('catalogs.form.name')} value={c.name} onChange={(e) => setC({ ...c, name: e.target.value })} />
      <div className={segments}>
        {[
          ['none', t('catalogs.form.noLogin')],
          ['basic', t('catalogs.form.password')],
          ['bearer', t('catalogs.form.token')],
        ].map(([kind, label]) => (
          <button
            type="button"
            key={kind}
            onClick={() => setC({ ...c, auth: { kind } })}
            className={segment(c.auth.kind === kind)}
          >
            {label}
          </button>
        ))}
      </div>
      {c.auth.kind === 'basic' && (
        <>
          <input className={input} placeholder={t('catalogs.form.username')} value={c.auth.username ?? ''} onChange={(e) => auth({ username: e.target.value })} autoCapitalize="none" autoCorrect="off" />
          <input className={input} placeholder={t('catalogs.form.passwordOptional')} type="password" value={c.auth.password ?? ''} onChange={(e) => auth({ password: e.target.value })} />
        </>
      )}
      {c.auth.kind === 'bearer' && <input className={input} placeholder={t('catalogs.form.token')} value={c.auth.token ?? ''} onChange={(e) => auth({ token: e.target.value })} autoCapitalize="none" autoCorrect="off" />}
      {error && <p className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">{error}</p>}
      <div className="flex gap-2">
        <button disabled={busy} className="flex h-12 flex-1 items-center justify-center rounded-2xl bg-brand-500 font-semibold text-white disabled:opacity-60">
          {busy ? <Loader2 className="size-5 animate-spin" /> : t('catalogs.form.save')}
        </button>
        <button type="button" onClick={onCancel} className="h-12 rounded-2xl px-5 font-semibold text-stone-600 active:bg-stone-200">
          {t('common.cancel')}
        </button>
      </div>
    </form>
  )
}

// Haptics need the app (iOS/Android); elsewhere the call just fails quietly.
const haptic = (fn) => isApp && fn().catch(() => {})

function Manage({ session, catalogs, setCatalogs, onAccountCatalogs }) {
  const [editing, setEditing] = useState(null) // catalog | 'new' | null
  const [removing, setRemoving] = useState(null)
  const remove = () => {
    setCatalogs(catalogs.filter((c) => c.id !== removing.id))
    setRemoving(null)
  }
  const nativeRemove = useNativeSheet('remove-catalog', removing && {
    title: t('catalogs.remove.title', { name: removing.name }),
    rows: [
      { id: 'text', kind: 'text', label: t('catalogs.remove.body') },
      { id: 'remove', kind: 'submit', label: t('common.remove'), destructive: true },
      { id: 'cancel', label: t('common.cancel'), button: true },
    ],
  }, { onSubmit: remove, onRow: () => setRemoving(null), onDismiss: () => setRemoving(null) })
  const add = () => {
    setEditing('new')
    window.scrollTo(0, 0) // the form opens at the top
  }
  useNativeButton('add-catalog', { sfSymbol: 'plus', anchor: 'topTrailing', label: t('catalogs.add') }, add)
  const latest = useRef(catalogs) // the list can change while a catalog is being checked
  latest.current = catalogs
  const save = (cat, old) => {
    const list = latest.current
    // The account may have given the edited catalog its own id meanwhile.
    const was = list.find((c) => c.id === cat.id) ?? list.find((c) => c.url === old?.url)
    setCatalogs(was ? list.map((c) => (c === was ? { ...cat, id: was.id } : c)) : [...list, cat])
    setEditing(null)
  }
  // Drag a card by its grip to reorder (Browse lists catalogs in this order). Pointer
  // events, not HTML drag and drop, which touch WebKit doesn't do reliably. The card
  // follows the finger; the others slide into their new slots (FLIP).
  const [dragging, setDragging] = useState(null) // catalog id
  const cards = useRef(new Map()) // id -> element
  const grab = useRef(null) // { id, dx, dy (finger within card), tx, ty (card's offset), x, y (finger) }
  const before = useRef(null) // id -> rect, just before a swap

  // Keep the dragged card under the finger, wherever its slot is now.
  const follow = () => {
    const g = grab.current
    const el = g && cards.current.get(g.id)
    if (!el) return
    const r = el.getBoundingClientRect()
    g.tx = g.x - g.dx - (r.left - g.tx)
    g.ty = g.y - g.dy - (r.top - g.ty)
    el.style.transform = `translate(${g.tx}px, ${g.ty}px)`
  }

  const dragStart = (e, id) => {
    const r = cards.current.get(id).getBoundingClientRect()
    e.currentTarget.setPointerCapture(e.pointerId)
    grab.current = { id, dx: e.clientX - r.left, dy: e.clientY - r.top, tx: 0, ty: 0, x: e.clientX, y: e.clientY }
    setDragging(id)
    haptic(() => impactFeedback('medium'))
  }

  const dragMove = (e) => {
    const g = grab.current
    if (!g) return
    g.x = e.clientX
    g.y = e.clientY
    follow()
    const others = [...cards.current].filter(([id]) => id !== g.id)
    // Hit-test layout slots (offset*), not on-screen rects: a card still sliding away
    // from a swap would otherwise be under the finger again and swap straight back.
    const over = others.find(([, el]) => {
      const p = el.offsetParent.getBoundingClientRect()
      const x = g.x - p.left
      const y = g.y - p.top
      return x >= el.offsetLeft && x <= el.offsetLeft + el.offsetWidth && y >= el.offsetTop && y <= el.offsetTop + el.offsetHeight
    })?.[0]
    if (!over) return
    before.current = new Map(others.map(([id, el]) => [id, el.getBoundingClientRect()]))
    setCatalogs(moveCatalog(catalogs, g.id, over))
    haptic(selectionFeedback)
  }

  const dragEnd = () => {
    const el = grab.current && cards.current.get(grab.current.id)
    grab.current = null
    setDragging(null)
    if (!el) return
    el.animate([{ transform: el.style.transform }, { transform: 'none' }], { duration: 180, easing: 'ease-out' })
    el.style.transform = ''
    haptic(() => impactFeedback('light'))
  }

  // After a swap: slide each moved card from where it was, and re-pin the dragged one.
  useLayoutEffect(() => {
    const was = before.current
    before.current = null
    if (!was) return
    follow()
    for (const [id, old] of was) {
      const el = cards.current.get(id)
      el?.getAnimations().forEach((a) => a.cancel()) // measure the slot, not a slide in progress
      const now = el?.getBoundingClientRect()
      if (!now || (old.left === now.left && old.top === now.top)) continue
      el.animate([{ transform: `translate(${old.left - now.left}px, ${old.top - now.top}px)` }, { transform: 'none' }], {
        duration: 220,
        easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
      })
    }
  }, [catalogs])
  return (
    <div className="px-4 pt-6 pb-4 md:px-8 md:pt-6 lg:px-12">
      <BackBar back="history" label={t('common.back')} />
      <h1 className="mt-2 font-display text-[2.125rem]/11 font-semibold text-title">{t('catalogs.title')}</h1>
      <OfflineNote stale={false} />
      <button type="button" onClick={add} aria-label={t('catalogs.add')} className="native-hide absolute top-6 right-3 z-20 grid size-11 place-items-center rounded-full text-stone-600 active:bg-stone-200/70 md:right-8 lg:right-12">
        <Plus className="size-6" strokeWidth={1.75} />
      </button>
      <p className="mt-2 max-w-xl text-sm/6 text-stone-500">{t('catalogs.intro')}</p>

      {editing === 'new' ? (
        <Card className="mt-6 p-4 md:max-w-xl">
          <h2 className="font-semibold text-stone-900">{t('catalogs.form.title')}</h2>
          <CatalogForm onSave={save} onCancel={() => setEditing(null)} />
        </Card>
      ) : catalogs.length === 0 && (
        <div className="mt-6">
          <EmptyState icon={Server} note={t('catalogs.empty.note')} title={t('catalogs.empty.title')} action={<EmptyAction onClick={add}>{t('catalogs.add')}</EmptyAction>}>
            {t('catalogs.empty.manage')}
          </EmptyState>
        </div>
      )}
      <div className="mt-6 grid gap-3 lg:grid-cols-2">
        {catalogs.map((c) =>
          editing?.id === c.id ? (
            <Card key={c.id} className="p-4 lg:col-span-2">
              <CatalogForm initial={c} onSave={save} onCancel={() => setEditing(null)} />
            </Card>
          ) : (
            <Card
              key={c.id}
              ref={(el) => (el ? cards.current.set(c.id, el) : cards.current.delete(c.id))}
              className={`flex items-center gap-3 p-2 transition-shadow ${catalogs.length > 1 ? 'pl-0' : 'pl-4'} ${dragging === c.id ? 'relative z-10 shadow-lg ring-2 ring-brand-500/60' : ''}`}
            >
              {catalogs.length > 1 && (
                <button
                  aria-label={t('catalogs.reorder', { name: c.name })}
                  onPointerDown={(e) => dragStart(e, c.id)}
                  onPointerMove={dragMove}
                  onPointerUp={dragEnd}
                  onPointerCancel={dragEnd}
                  className="-mr-2 grid h-11 w-9 shrink-0 cursor-grab touch-none place-items-center text-stone-400 active:cursor-grabbing"
                >
                  <GripVertical className="size-5" />
                </button>
              )}
              <a href={href(c)} className="flex min-w-0 flex-1 items-center gap-3 py-2">
                <div className="grid size-11 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-600">
                  <Server className="size-5" />
                </div>
                <div className="min-w-0">
                  <p className="truncate font-semibold text-stone-900">{c.name}</p>
                  <p className="truncate font-mono text-xs text-stone-500">{new URL(c.url).host}</p>
                </div>
              </a>
              <button onClick={() => setEditing(c)} className="grid size-10 place-items-center rounded-full text-stone-400 active:bg-stone-100" aria-label={t('catalogs.edit', { name: c.name })}>
                <Pencil className="size-4" />
              </button>
              <button
                onClick={() => setRemoving(c)}
                className="grid size-10 place-items-center rounded-full text-stone-400 active:bg-stone-100"
                aria-label={t('ui.removeName', { name: c.name })}
              >
                <Trash2 className="size-4" />
              </button>
            </Card>
          )
        )}
      </div>
      {session && <div className="mt-8 grid gap-3 lg:grid-cols-2"><div><CrossPointOpds session={session} onCatalogs={onAccountCatalogs} /></div></div>}
      {removing && !nativeRemove && (
        <Sheet title={t('catalogs.remove.title', { name: removing.name })} onClose={() => setRemoving(null)}>
          <p className="mt-3 text-sm/6 text-stone-600">{t('catalogs.remove.body')}</p>
          <div className="mt-5 grid gap-2">
            <button
              onClick={remove}
              className="h-12 rounded-xl bg-red-600 text-base font-semibold text-white active:bg-red-700"
            >
              {t('common.remove')}
            </button>
            <button onClick={() => setRemoving(null)} className="h-12 rounded-xl bg-surface text-base font-semibold text-stone-700 ring-1 ring-stone-950/10 active:bg-stone-100">
              {t('common.cancel')}
            </button>
          </div>
        </Sheet>
      )}
    </div>
  )
}

export default function Browse({ parts, session }) {
  const [catalogs, setState] = useState(loadCatalogs)
  const [linked] = useState(catalogs)
  // Signed in, catalogs open from the foot of the Library; a guest has only this page.
  const home = session ? { back: '#/', label: t('library.title') } : { back: '#/browse', label: t('catalogs.title') }
  const setCatalogs = (list) => {
    setState(list)
    saveCatalogs(list)
    if (session) pushCatalogs(session, list).then((saved) => saved && setState(saved))
  }
  // Signed in, the catalogs are the account's: the same on every device and on the reader.
  useEffect(() => {
    if (!isApp) return
    let live = true
    pullCatalogs(session)?.then((list) => live && list && setState(list))
    return () => { live = false }
  }, [session?.server, session?.username])
  if (!isApp) {
    return (
      <div className="px-4 pt-6">
        <Card className="p-4 text-sm/6 text-stone-600">{t('catalogs.needsApp')}</Card>
      </div>
    )
  }
  const [, id, kind, value] = parts
  if (id === 'manage') return <Manage session={session} catalogs={catalogs} setCatalogs={setCatalogs} onAccountCatalogs={setState} />
  if (id === 'search' && kind) return <SearchAll key={kind} home={home} catalogs={catalogs} query={decodeURIComponent(kind)} />
  // A link made before the account's list loaded has this phone's id for the catalog: find it by address.
  const cat = catalogs.find((c) => c.id === id) ?? catalogs.find((c) => c.url === linked.find((l) => l.id === id)?.url)
  if (!cat) return <Storefront catalogs={catalogs} />
  const decoded = value && decodeURIComponent(value)
  if (kind === 'b') return <BookPage key={decoded} cat={cat} entryKey={decoded} session={session} />
  return <FeedView key={parts.join('/')} home={home} cat={cat} url={kind === 'f' ? decoded : undefined} query={kind === 's' ? decoded : undefined} />
}
