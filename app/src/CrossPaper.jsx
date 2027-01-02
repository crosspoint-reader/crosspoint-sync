import { useCallback, useEffect, useState } from 'react'
import { CircleQuestionMark, Download, Loader2, Newspaper, Send as SendIcon, X } from 'lucide-react'
import { api, isApp } from './api.js'
import { readerConnection, sendFile } from './catalogs.js'
import { bookSyncReaderId, rememberSentBook } from './bookSync.js'
import { loadDevicePrefs } from './device.js'
import { addImport, listImports, readImport, removeImport, trackQueuedCrossPaper } from './importQueue.js'
import { importKind } from './importTypes.js'
import { locale, t, translateError } from './i18n.js'
import { EmptyState, ErrorNote, Eyebrow, OfflineNote, notify } from './ui.jsx'

// A few places to start; any RSS feed or site address works in the box below.
const SUGGESTED = [
  ['BBC News', 'https://feeds.bbci.co.uk/news/rss.xml'],
  ['NPR', 'https://feeds.npr.org/1001/rss.xml'],
  ['The Guardian', 'https://www.theguardian.com/world/rss'],
  ['Ars Technica', 'https://feeds.arstechnica.com/arstechnica/index'],
  ['The Verge', 'https://www.theverge.com/rss/index.xml'],
  ['Hacker News', 'https://hnrss.org/frontpage'],
  ['Longreads', 'https://longreads.com/feed/'],
]

const button = 'inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl bg-brand-500 px-4 text-sm font-semibold text-white transition active:scale-[0.98] disabled:opacity-50 md:hover:bg-brand-600'
const remove = '-mr-2 grid size-10 shrink-0 place-items-center rounded-full text-stone-400 active:bg-stone-100'
const FEW = 6 // today's articles shown before "Show all"
// The server's name for pages saved by hand.
const sectionName = (section) => section === 'Saved' ? t('crosspaper.saved') : section
const bare = (url) => url.replace(/^https?:\/\/(www\.)?/, '')

function UrlForm({ label, placeholder, action, onSubmit, className = '' }) {
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (e) => {
    e.preventDefault()
    if (!url.trim() || busy) return
    setBusy(true)
    if (await onSubmit(url.trim())) setUrl('')
    setBusy(false)
  }
  return (
    <form onSubmit={submit} className={`flex h-11 items-center rounded-xl bg-surface pr-1 ring-1 ring-stone-950/10 focus-within:ring-2 focus-within:ring-brand-500/60 ${className}`}>
      <input
        type="url"
        inputMode="url"
        autoCapitalize="none"
        autoCorrect="off"
        aria-label={label}
        placeholder={placeholder}
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        className="h-full min-w-0 flex-1 bg-transparent px-3 text-sm text-stone-900 outline-none placeholder:text-stone-400"
      />
      <button type="submit" disabled={busy || !url.trim()} className="flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-semibold text-brand-600 active:bg-stone-100 disabled:text-stone-400">
        {busy && <Loader2 className="size-4 animate-spin" />} {action}
      </button>
    </form>
  )
}

// Whether CrossPaper appears in the Library (and the web navigation). On unless
// turned off in Settings; remembered on this device.
const HIDE_CROSSPAPER = 'crosspoint-hide-crosspaper'
export function showCrossPaper() {
  try {
    return localStorage.getItem(HIDE_CROSSPAPER) !== '1'
  } catch {
    return true
  }
}
export function setShowCrossPaper(on) {
  try {
    if (on) localStorage.removeItem(HIDE_CROSSPAPER)
    else localStorage.setItem(HIDE_CROSSPAPER, '1')
  } catch {
    // this session only
  }
  dispatchEvent(new Event('crosspoint-crosspaper-shown'))
}

// The Settings choice to show CrossPaper, kept current while the app is open.
export function useShowCrossPaper() {
  const [shown, setShown] = useState(showCrossPaper)
  useEffect(() => {
    const update = () => setShown(showCrossPaper())
    addEventListener('crosspoint-crosspaper-shown', update)
    return () => removeEventListener('crosspoint-crosspaper-shown', update)
  }, [])
  return shown
}

// Links shared into the app wait in the import queue as tiny .url files.
async function sharedLinks() {
  if (!isApp) return []
  const links = []
  for (const entry of (await listImports()).filter((e) => importKind(e) === 'crosspaper')) {
    const url = /https?:\/\/[^\s"'<>]+/.exec(await (await readImport(entry)).text())?.[0]
    if (url) links.push({ id: entry.id, url })
    else await removeImport(entry.id)
  }
  return links
}

function KagiNews({ session, settings, run }) {
  const [editing, setEditing] = useState(false)
  const [catalog, setCatalog] = useState(null)
  const [selected, setSelected] = useState([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = async () => {
    setLoading(true)
    setCatalog(null)
    try {
      const result = await api.crossPaperKagiCategories(session)
      setCatalog(result.categories)
    } catch {
      setCatalog([])
    } finally {
      setLoading(false)
    }
  }
  const open = () => {
    setSelected(settings.categories.length ? settings.categories : ['world'])
    setQuery('')
    setEditing(true)
    load()
  }
  const save = async (categories) => {
    setBusy(true)
    if (await run(() => api.saveCrossPaperKagi(session, categories))) setEditing(false)
    setBusy(false)
  }
  const names = new Map((catalog ?? []).map(({ id, name }) => [id, name]))
  const available = (catalog ?? []).filter(({ name }) => name.toLowerCase().includes(query.trim().toLowerCase()))
  const missing = selected.filter((id) => !names.has(id))
  const categoryCount = settings.categories.length
  return (
    <div className="mt-4 rounded-xl border border-stone-200 p-4">
      <h2 className="font-display text-lg text-stone-900">Kagi News</h2>
      <p className="text-sm text-stone-600">{t('crosspaper.includeBriefing')}</p>
      {!editing && categoryCount > 0 && (
        <p className="text-sm text-stone-600">{t('crosspaper.categoriesSelected', { count: categoryCount })}</p>
      )}
      {settings.lastIncluded && <p className="text-xs text-stone-600">{t('crosspaper.lastIncluded', { date: settings.lastIncluded })}</p>}
      {settings.missing.length > 0 && (
        <p className="text-xs text-stone-600">{t('crosspaper.missingToday', { names: settings.missing.join(', ') })}</p>
      )}
      {!editing ? (
        <button type="button" className={`${button} mt-3`} onClick={open}>
          {settings.categories.length ? t('crosspaper.editCategories') : t('crosspaper.addKagi')}
        </button>
      ) : (
        <div className="mt-3 space-y-3">
          {loading && <p role="status" className="text-sm">{t('crosspaper.loadingCategories')}</p>}
          {catalog?.length === 0 && (
            <p role="status" className="text-sm">{t('crosspaper.categoriesUnavailable')} <button type="button" onClick={load} className="underline">{t('common.retry')}</button></p>
          )}
          {catalog?.length > 0 && (
            <>
              <input aria-label={t('crosspaper.searchKagi')} placeholder={t('crosspaper.searchCategories')} value={query}
                onChange={(event) => setQuery(event.target.value)} className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm" />
              <div className="max-h-56 overflow-y-auto" role="group" aria-label={t('crosspaper.kagiCategories')}>
                {missing.map((id) => (
                  <label key={id} className="flex gap-2 py-1 text-sm">
                    <input type="checkbox" checked onChange={() => setSelected(selected.filter((value) => value !== id))} /> {t('crosspaper.unavailable', { name: id })}
                  </label>
                ))}
                {available.map(({ id, name }) => (
                  <label key={id} className="flex gap-2 py-1 text-sm">
                    <input type="checkbox" checked={selected.includes(id)} disabled={selected.length >= 5 && !selected.includes(id)}
                      onChange={(event) => setSelected(event.target.checked ? [...selected, id] : selected.filter((value) => value !== id))} />
                    {name}
                  </label>
                ))}
              </div>
              <p className="text-xs text-stone-600">{t('crosspaper.selectedOfFive', { selected: selected.length })}</p>
            </>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={button} disabled={busy || !catalog?.length || !selected.length} onClick={() => save(selected)}>
              {settings.categories.length ? t('crosspaper.saveChanges') : t('crosspaper.addToPaper')}
            </button>
            <button type="button" disabled={busy} onClick={() => setEditing(false)} className="text-sm">{t('common.cancel')}</button>
            {settings.categories.length > 0 && (
              <button type="button" disabled={busy} onClick={() => save([])} className="text-sm underline">{t('crosspaper.removeFromPaper')}</button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// Straight to the reader when it is reachable; otherwise the edition waits in Send.
export async function sendEdition(session, file) {
  try {
    const prefs = loadDevicePrefs()
    const connection = await readerConnection(prefs)
    const sent = await sendFile(file, prefs, undefined, connection)
    const deviceId = bookSyncReaderId(prefs, connection.status)
    rememberSentBook({ ...prefs, deviceId }, file.name, sent)
    notify({ title: t('crosspaper.sent'), detail: file.name })
  } catch {
    const queued = await addImport(file)
    trackQueuedCrossPaper(session, file.name, queued.id)
    notify({ error: true, title: t('crosspaper.unreachable'), detail: t('crosspaper.waiting') })
    location.hash = '#/send'
  }
}

export default function CrossPaper({ session }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [links, setLinks] = useState([])
  const [help, setHelp] = useState(false)
  const [building, setBuilding] = useState(null) // the edition being fetched: 'today' or its date
  const [view, setView] = useState('today') // today | feeds | editions
  const [all, setAll] = useState(false) // the whole of today's list, not just its first few

  const load = useCallback(() => api.crossPaper(session).then(setData, setError), [session])
  useEffect(() => {
    if (!session) return
    load()
    // New feed items arrive in the background; show them when they land.
    api.refreshCrossPaper(session).then(load, () => {})
  }, [session, load])
  useEffect(() => {
    const check = () => sharedLinks().then(setLinks, () => {})
    check()
    window.addEventListener('crosspoint-imports-changed', check)
    return () => window.removeEventListener('crosspoint-imports-changed', check)
  }, [])

  if (!session) {
    return (
      <div className="max-w-3xl">
        <EmptyState icon={Newspaper} title={t('crosspaper.needsAccount')}>
          {t('crosspaper.needsAccountHint')}
        </EmptyState>
      </div>
    )
  }

  // Run a change, reload, and report a failure; resolves to whether it worked.
  const run = async (work, done) => {
    try {
      const result = await work()
      await load()
      if (done) notify({ title: done(result) })
      return true
    } catch (e) {
      notify({ error: true, title: translateError(e.message) || t('crosspaper.failed') })
      return false
    }
  }
  const save = (url) => run(() => api.saveArticle(session, url), (r) => t('crosspaper.added', { title: r.title }))
  const answer = async (link, add) => {
    if (add && !(await save(link.url))) return
    await removeImport(link.id).catch(() => {})
    setLinks((cur) => cur.filter((l) => l.id !== link.id))
  }
  const fetchEdition = async (date) => {
    setBuilding(date)
    try {
      const file = await api.crossPaperEpub(session, date)
      if (isApp) {
        await sendEdition(session, file)
      } else {
        // A browser can't reach the reader on the local network, so the web saves the file.
        const href = URL.createObjectURL(file)
        Object.assign(document.createElement('a'), { href, download: file.name }).click()
        setTimeout(() => URL.revokeObjectURL(href), 10_000)
      }
      await load()
    } catch (e) {
      notify({ error: true, title: translateError(e.message) || t('crosspaper.buildFailed') })
    }
    setBuilding(null)
  }

  const waiting = data?.articles.filter((a) => !a.issue) ?? []
  // Past editions, newest first, each with the articles that went into it.
  const byDate = {}
  for (const a of data?.articles ?? []) if (a.issue) (byDate[a.issue] ??= []).push(a)
  const editions = Object.entries(byDate).sort(([a], [b]) => b.localeCompare(a))
  const dayName = (date) => new Date(`${date}T00:00:00`).toLocaleDateString(locale, { weekday: 'long', month: 'long', day: 'numeric' })
  const feedCount = (data?.feeds.length ?? 0) + (data?.kagi?.categories.length ? 1 : 0)
  const followed = new Set(data?.feeds.map((f) => f.url))
  const follow = (url) => run(() => api.addFeed(session, url), (f) => t('crosspaper.following', { title: f.title }))
  const suggested = SUGGESTED.filter(([, url]) => !followed.has(url))
  const SendOrSave = isApp ? SendIcon : Download
  return (
    <div className="max-w-3xl">
      {links.map((link) => (
        <div key={link.id} className="mb-5 flex items-center gap-1 rounded-xl bg-brand-50 py-1.5 pr-1.5 pl-4">
          <p className="min-w-0 flex-1 truncate text-sm text-stone-700">{bare(link.url)}</p>
          <button onClick={() => answer(link, true)} className="h-9 rounded-lg bg-brand-500 px-3 text-sm font-semibold text-white active:bg-brand-600">{t('common.add')}</button>
          <button onClick={() => answer(link, false)} aria-label={t('crosspaper.notNow')} className="grid size-9 place-items-center rounded-full text-stone-500 active:bg-brand-100">
            <X className="size-4" />
          </button>
        </div>
      ))}

      <section>
        <div className="flex items-center justify-between gap-3">
          <Eyebrow>CrossPaper</Eyebrow>
        </div>
        <div className="mt-1 flex items-center gap-1 pb-3">
          <h1 className="font-display text-2xl tracking-tight text-title md:text-4xl">{t('crosspaper.edition', { date: new Date().toLocaleDateString(locale, { month: 'short', day: 'numeric' }) })}</h1>
          <button
            onClick={() => setHelp(!help)}
            aria-expanded={help}
            aria-controls="crosspaper-help"
            aria-label={t('crosspaper.howItWorks')}
            className={`grid size-10 place-items-center rounded-full active:bg-stone-100 ${help ? 'text-brand-600' : 'text-stone-400'}`}
          >
            <CircleQuestionMark className="size-[1.125rem]" />
          </button>
          <button onClick={() => fetchEdition('today')} disabled={!!building} className={`${button} ml-auto`}>
            {building === 'today' ? <Loader2 className="size-4 animate-spin" /> : <SendOrSave className="size-4" />}
            {building === 'today' ? t('crosspaper.building') : isApp ? t('crosspaper.send') : t('crosspaper.download')}
          </button>
        </div>
        <OfflineNote className="pb-3" error={!data && error} />
        {help && (
          <div id="crosspaper-help" className="max-w-prose space-y-2 border-b border-stone-200 py-4 text-sm/6 text-stone-600">
            <p>
              {isApp ? t('crosspaper.helpSend') : t('crosspaper.helpDownload')}
            </p>
            {isApp && <p>{t('crosspaper.helpShare')}</p>}
            <p>
              {t('crosspaper.helpOpds')}
              <span className="mt-1 block font-mono text-xs break-all text-stone-800">{session.server}/opds/crosspaper</span>
            </p>
          </div>
        )}
        <nav aria-label="CrossPaper" className="mt-3 flex gap-6 border-b border-stone-200">
          {[['today', t('crosspaper.today'), waiting.length], ['feeds', t('crosspaper.feeds'), feedCount], ['editions', t('crosspaper.editions'), editions.length]].map(([id, label, count]) => (
            <button
              key={id}
              onClick={() => setView(id)}
              aria-current={view === id ? 'page' : undefined}
              className={`-mb-px border-b-2 pb-2.5 text-sm font-semibold whitespace-nowrap transition ${view === id ? 'border-brand-500 text-stone-900' : 'border-transparent text-stone-500'}`}
            >
              {label}
              {count > 0 && <span className="ml-1.5 font-normal tabular-nums text-stone-400">{count}</span>}
            </button>
          ))}
        </nav>
      </section>

      {view === 'today' && (
      <section>
        <UrlForm className="mt-4" label={t('crosspaper.pageAddress')} placeholder={t('crosspaper.pagePlaceholder')} action={t('common.save')} onSubmit={save} />
        {waiting.length > 0 ? (
          <ul aria-label={t('crosspaper.waitingArticles')} className="mt-1 divide-y divide-stone-200">
            {(all ? waiting : waiting.slice(0, FEW)).map((a) => (
              <li key={a.id} className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[0.95rem] text-stone-900">{a.title}</p>
                  <p className="truncate text-xs text-stone-500">{sectionName(a.section)}</p>
                </div>
                {a.removable !== false && (
                  <button onClick={() => run(() => api.removeArticle(session, a.id))} aria-label={t('crosspaper.removeArticle', { title: a.title })} className={remove}>
                    <X className="size-4" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          data && <p className="mt-4 text-sm text-stone-500">{t('crosspaper.empty')}</p>
        )}
        {!all && waiting.length > FEW && (
          <button onClick={() => setAll(true)} className="h-10 text-sm font-semibold text-brand-600">
            {t('crosspaper.showAll', { total: waiting.length })}
          </button>
        )}
      </section>
      )}

      {error && !data && !error.unreachable && <ErrorNote error={error} />}

      {view === 'feeds' && (
      <section>
        <UrlForm className="mt-4" label={t('crosspaper.feedAddress')} placeholder={t('crosspaper.feedPlaceholder')} action={t('crosspaper.follow')} onSubmit={follow} />
        {data?.feeds.length > 0 && (
          <ul aria-label={t('crosspaper.feeds')} className="mt-1 divide-y divide-stone-200">
            {data.feeds.map((f) => (
              <li key={f.id} className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-stone-900">{f.title}</p>
                  <p className="truncate text-xs text-stone-500">{bare(f.url)}</p>
                </div>
                <button onClick={() => run(() => api.removeFeed(session, f.id))} aria-label={t('crosspaper.unfollow', { title: f.title })} className={remove}>
                  <X className="size-4" />
                </button>
              </li>
            ))}
          </ul>
        )}
        {suggested.length > 0 && (
          <p className="mt-3 flex flex-wrap items-center gap-x-4 text-sm text-stone-400">
            {t('crosspaper.try')}
            {suggested.map(([name, url]) => (
              <button key={url} onClick={() => follow(url)} className="h-9 font-medium text-stone-700 underline decoration-stone-300 underline-offset-4 active:text-brand-600 md:hover:decoration-stone-500">
                {name}
              </button>
            ))}
          </p>
        )}
        {data?.kagi && <KagiNews session={session} settings={data.kagi} run={run} />}
      </section>
      )}

      {view === 'editions' && (
      <section>
        {editions.length === 0 ? data && (
          <p className="mt-4 text-sm text-stone-500">{t('crosspaper.noEditions')}</p>
        ) : (
          <ul aria-label={t('crosspaper.editions')} className="mt-1 divide-y divide-stone-200">
            {editions.map(([date, articles]) => (
              <li key={date} className="py-2">
                <details>
                  <summary className="flex cursor-pointer list-none items-center gap-3 [&::-webkit-details-marker]:hidden">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[0.95rem] text-stone-900">{dayName(date)}</p>
                      <p className="text-xs tabular-nums text-stone-500">{t('crosspaper.articles', { count: articles.length })}</p>
                    </div>
                    <button
                      onClick={(e) => { e.preventDefault(); fetchEdition(date) }}
                      disabled={!!building}
                      aria-label={t(isApp ? 'crosspaper.sendEdition' : 'crosspaper.downloadEdition', { date: dayName(date) })}
                      className="-mr-2 grid size-10 shrink-0 place-items-center rounded-full text-brand-600 active:bg-stone-100 disabled:opacity-50"
                    >
                      {building === date ? <Loader2 className="size-4 animate-spin" /> : <SendOrSave className="size-4" />}
                    </button>
                  </summary>
                  <ul className="mt-1 mb-2 space-y-1.5">
                    {articles.map((a) => (
                      <li key={a.id} className="text-sm">
                        <a href={a.url} target="_blank" rel="noreferrer" className="text-stone-800 underline-offset-2 hover:underline">{a.title}</a>
                        <span className="text-stone-500"> · {sectionName(a.section)}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              </li>
            ))}
          </ul>
        )}
        {editions.length > 0 && <p className="mt-3 text-xs text-stone-400">{t('crosspaper.kept')}</p>}
      </section>
      )}
    </div>
  )
}
