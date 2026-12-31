import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  BookOpen,
  BookUp,
  ChevronDown,
  ChevronRight,
  FolderPlus,
  Pencil,
  CircleCheck,
  FileText,
  Folder,
  Loader2,
  MoreHorizontal,
  Smartphone,
  Send as SendIcon,
  Trash2,
} from 'lucide-react'
import { t } from './i18n.js'
import { api, cached, isApp } from './api.js'
import { DEFAULT_HOST, connect, deleteFiles, folders, isBook, joinPath, listFiles, loadDevicePrefs, makeFolder, renameFile, saveDevicePrefs } from './device.js'
import { copyToPhone, downloads as listDownloads, epubCover, epubDetails, getDownloadGeneration, plannedDownloadName, rememberReaderConnection, removeDownload, sendBook } from './catalogs.js'
import { booksOnReader, filesOnReader, readableFiles, syncBooks } from './bookSync.js'
import { ActionSheet, BackBar, Card, Cover, EmptyState, filesOnly, folderLabel, MenuList, notify, OfflineNote, plainError, Tabs, Toggle } from './ui.jsx'
import { EReader } from './navIcons.js'
import { useNativeSheet } from './nativeSheet.js'
import ConversionLog from './ConversionLog.jsx'
import { importKind } from './importTypes.js'
import { listImports, addImport, readImport, removeImport, clearQueuedCrossPaper } from './importQueue.js'
import { epubFiles, ReaderSheet, fileBook, isEpub, libraryBook, preloadReader } from './ReadBook.jsx'
import { sendEdition, useShowCrossPaper } from './CrossPaper.jsx'
import Plugins from './Plugins.jsx'
import ReaderFonts from './ReaderFonts.jsx'
import ReaderSettings from './ReaderSettings.jsx'
import Wallpaper from './Wallpaper.jsx'
import { formatBytes, transferProgress } from './epub/log.js'
import { forgetImport, reconcileImports } from './protectedContent.js'

const size = (n) => {
  const kb = Math.max(1, Math.round(n / 1024))
  return kb < 1024 ? `${kb} KB` : formatBytes(Math.max(n, 1024 ** 2))
}
export function bookSentNotice(result, folder) {
  return result.skipped
    ? { title: t('send.savedToReader', { name: result.name }), detail: result.skipped }
    : { title: t('send.sentToReader', { count: 1 }), detail: t('send.bookInFolder', { name: result.fetched ?? result.name, folder: folderLabel(folder) }) }
}

// Shared progress from the WebView optimizer and native transfers.
export function progressLabel(p) {
  if (!p) return t('send.progress.sending')
  if (p.stage === 'downloading') return p.total ? t('send.progress.downloadingPercent', { percent: Math.round((p.done / p.total) * 100) }) : t('send.progress.downloadingSize', { size: size(p.done) })
  if (p.stage === 'repairing') return t('send.progress.repairing')
  if (p.stage === 'optimizing') return p.total ? t('send.progress.optimizingPercent', { percent: Math.round(p.done / p.total * 100) }) : t('send.progress.optimizing')
  if (p.stage === 'fulfilling') return p.phase === 'fetching' ? t('send.progress.fetching') : t('send.progress.waiting')
  return t('send.progress.uploading')
}

const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`

// Protected Content reports no byte counts, so the fetch shows how long it has run.
function Elapsed({ since }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return <> · {clock(Math.max(0, now - since))}</>
}

const settingRow = 'flex min-h-14 items-center gap-3 py-2'

function TransferGroup({ title, children }) {
  return <section>
    <h2 className="mb-2 font-display text-xl">{title}</h2>
    <Card className="divide-y divide-stone-100 px-4">{children}</Card>
  </section>
}

// One card at the top: is the reader there, and where files will land. Opens to its address.
// `books` shows the folder books go to; Settings has the rest of the sending options.
function Device({ prefs, setPrefs, device, onRetry, books, syncState }) {
  const [editing, setEditing] = useState(false)
  const [host, setHost] = useState(prefs.host)
  const { state, status, error } = device
  return (
    <details className="group mt-5 rounded-xl bg-surface px-5">
      <summary className="flex cursor-pointer list-none items-center min-h-16 gap-3 py-3 text-base [&::-webkit-details-marker]:hidden">
        <EReader className="size-7 shrink-0 text-stone-900" strokeWidth={1.5} />
        <span className="min-w-0 flex-1">
          <span className="block wrap-anywhere text-stone-500" role="status">
            <span className="font-semibold text-stone-900">
              {state === 'searching' ? t('send.connection.searching', { host: prefs.host }) : state === 'ok' ? `CrossPoint ${status.device ?? ''}`.trim() : t('send.connection.notFound')}
            </span>
          </span>
          {state === 'ok' && books && <span className="block truncate text-sm/5 text-stone-500">{t('send.connection.booksGoTo', { folder: folderLabel(prefs.folder) })}</span>}
          {state === 'ok' && syncState && <span className="block truncate text-sm/5 text-stone-500" role="status">{syncState}</span>}
          {state === 'error' && <span className="block text-sm/5 text-stone-500">{t('send.connection.openFileTransfer')}</span>}
        </span>
        {state === 'error' && (
          <button
            onClick={(e) => {
              e.preventDefault()
              onRetry()
            }}
            className="h-11 rounded-lg px-2 font-semibold text-brand-600 active:bg-stone-100"
          >
            {t('send.connection.retry')}
          </button>
        )}
        {state === 'searching' ? <Loader2 className="size-5 shrink-0 animate-spin text-stone-400" /> : state === 'ok' && <CircleCheck className="size-6 shrink-0 text-brand-600" strokeWidth={1.75} />}
        <ChevronDown className="size-4 shrink-0 text-stone-500 group-open:rotate-180" />
      </summary>

      <div className="space-y-5 pt-1 pb-5 text-sm text-stone-900">
        <TransferGroup title={t('send.connection.title')}>
          {editing ? (
            <form
              className={settingRow}
              onSubmit={(e) => {
                e.preventDefault()
                setPrefs({ ...prefs, host: host.trim() || DEFAULT_HOST })
                setEditing(false)
              }}
            >
              <input
                autoFocus
                aria-label={t('send.connection.address')}
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder={t('send.connection.addressExample')}
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="h-11 min-w-0 flex-1 rounded-lg bg-surface px-3 font-mono text-sm ring-1 ring-stone-950/10 outline-none focus:ring-2 focus:ring-brand-500/60"
              />
              <button className="h-11 rounded-lg bg-brand-500 px-3 font-semibold text-white">{t('common.save')}</button>
            </form>
          ) : (
            <div className={settingRow}>
              <span className="flex-1">{t('send.connection.address')}</span>
              <button onClick={() => setEditing(true)} className="h-11 max-w-[60%] truncate font-mono text-stone-600 underline decoration-stone-300 underline-offset-4">
                {prefs.host}
              </button>
            </div>
          )}
          {state === 'ok' && <p className="py-3 font-mono text-xs wrap-anywhere text-stone-500">{t('send.connection.firmware', { address: status.ip ?? prefs.host, version: status.version })}</p>}
          {state === 'error' && error && <p role="alert" className="py-3 font-mono text-xs break-all text-stone-500">{error}</p>}
        </TransferGroup>
      </div>
    </details>
  )
}

// How books are sent. Settings shows these; prefs are kept on this device.
export function SendingOptions({ session }) {
  const [prefs, setPrefsState] = useState(loadDevicePrefs)
  const [dirs, setDirs] = useState([])
  const setPrefs = (p) => {
    setPrefsState(p)
    saveDevicePrefs(p)
  }
  // The folders to choose from are the reader's own, when it is there.
  useEffect(() => {
    if (!isApp) return
    let live = true
    connect(prefs.host).then(({ base }) => folders(base)).then((d) => live && setDirs(d), () => {})
    return () => { live = false }
  }, [prefs.host])
  return (
    <Card className="mt-3 divide-y divide-stone-100 px-5 text-base text-stone-900">
        <label className={settingRow}>
          <span className="flex-1">{t('send.options.folder')}</span>
          <select
            value={prefs.folder}
            onChange={(e) => setPrefs({ ...prefs, folder: e.target.value })}
            className="h-11 max-w-[60%] min-w-0 bg-transparent text-stone-600"
          >
            {[...new Set(['/', ...dirs.map((d) => `/${d}`), prefs.folder])].map((f) => (
              <option key={f} value={f}>
                {folderLabel(f)}
              </option>
            ))}
          </select>
        </label>
        <div className={settingRow}>
          <div className="min-w-0 flex-1">
            <p>{t('send.options.syncBooks')}</p>
            <p className="text-xs/5 text-stone-500">{t('send.options.syncBooksHint')}</p>
          </div>
          <Toggle label={t('send.options.syncBooks')} checked={!!prefs.syncBooks} onChange={(syncBooks) => setPrefs({ ...prefs, syncBooks, syncCrossPaper: syncBooks && !!prefs.syncCrossPaper })} />
        </div>
        {prefs.syncBooks && session && <div className={settingRow}>
          <div className="min-w-0 flex-1">
            <p>{t('send.options.syncCrossPaper')}</p>
            <p className="text-xs/5 text-stone-500">{t('send.options.syncCrossPaperHint')}</p>
          </div>
          <Toggle label={t('send.options.syncCrossPaper')} checked={!!prefs.syncCrossPaper} onChange={(syncCrossPaper) => setPrefs({ ...prefs, syncCrossPaper })} />
        </div>}
        <div className={settingRow}>
          <div className="min-w-0 flex-1">
            <p>{t('send.options.optimize')}</p>
            <p className="text-xs/5 text-stone-500">{t('send.options.optimizeHint')}</p>
          </div>
          <Toggle label={t('send.options.optimize')} checked={prefs.optimize} onChange={(optimize) => setPrefs({ ...prefs, optimize })} />
        </div>
        {prefs.optimize && (
          <label className={settingRow}>
            {t('send.options.quality')}
            <input
              type="range"
              min="30"
              max="95"
              step="5"
              value={prefs.quality}
              onChange={(e) => setPrefs({ ...prefs, quality: Number(e.target.value) })}
              className="h-11 min-w-0 flex-1 accent-brand-500"
            />
            <span className="w-6 text-right font-mono text-xs text-stone-600">{prefs.quality}</span>
          </label>
        )}
        {prefs.optimize && (
          <div className={settingRow}>
            <div className="min-w-0 flex-1">
              <p>{t('send.options.fixMetadata')}</p>
              <p className="text-xs/5 text-stone-500">{t('send.options.fixMetadataHint')}</p>
            </div>
            <Toggle label={t('send.options.fixMetadata')} checked={!!prefs.fixMetadata} onChange={(fixMetadata) => setPrefs({ ...prefs, fixMetadata })} />
          </div>
        )}
        <div className={settingRow}>
          <div className="min-w-0 flex-1">
            <p>{t('send.options.rename')}</p>
            <p className="text-xs/5 text-stone-500">{t('send.options.renameHint')}</p>
          </div>
          <Toggle
            label={t('send.options.renameLabel')}
            checked={prefs.renameFromMetadata}
            onChange={(renameFromMetadata) => setPrefs({ ...prefs, renameFromMetadata })}
          />
        </div>
    </Card>
  )
}

function Status({ state, error, progress, sentAs, fetched, saved }) {
  if (state === 'sending')
    return (
      <span className="text-stone-500">
        {progressLabel(progress)}
        {progress?.since && <Elapsed since={progress.since} />}
      </span>
    )
  if (state === 'done' && fetched) return <span className="text-brand-600">{t('send.status.fetched', { title: fetched })}</span>
  if (state === 'done' && saved) return <span className="text-amber-700">{t('send.status.savedAcsm')}</span>
  if (state === 'done') return <span className="text-brand-600">{sentAs ? t('send.status.sentAs', { name: sentAs }) : t('send.status.sent')}</span>
  if (state === 'error') return <span className="text-red-600">{plainError(error)}</span>
  return null
}

const TYPES = /\.(epub|xtch?|txt|md|acsm)$/i
const withoutType = (name) => name.replace(TYPES, '')

// One file in a card: title with a badge, author, then format and size (while it is sent, its state), Send when onSend is given, and a menu with Read, copy and remove.
// remote: the file is on the reader, in folder, which is shown instead of the format. copy: the same book on this phone, known: in the library, if there.
function FileRow({ session, file, remote, folder, copy, known, job = {}, badge, onSend, ready, onRead, onCopy, onRemove }) {
  const [menu, setMenu] = useState(null) // the button's place on the screen while open
  const [reading, setReading] = useState(null) // the file on this phone that is open
  const [cover, setCover] = useState() // from inside the EPUB: undefined while looking, null when it has none
  const [inside, setInside] = useState(null) // title and author from inside the EPUB
  const local = remote ? copy : file
  useEffect(() => { preloadReader() }, [])
  useEffect(() => {
    let live = true
    if (local && isEpub(local)) {
      epubCover(local).then((url) => live && setCover(url))
      if (!local.meta?.author) epubDetails(local).then((found) => live && setInside(found))
    }
    return () => { live = false; setCover(undefined); setInside(null) }
  }, [local?.id, local?.name, local?.size])
  // Books are named "Title - Author.epub" when they are sent.
  const [, namedTitle, namedAuthor] = (remote && /^(.+) - (.+)\.epub$/i.exec(file.name)) || []
  const title = withoutType(known?.title || local?.meta?.title || inside?.title || namedTitle || file.name)
  const author = known?.author || local?.meta?.author || inside?.author || (title === namedTitle ? namedAuthor : undefined)
  const info = [!remote && TYPES.exec(file.name)?.[1].toUpperCase(), size(file.size)].filter(Boolean).join(' · ')
  const entries = [
    // Only a file on this phone can be opened.
    isEpub(file) && { id: 'read', title: t('send.file.read'), Icon: BookOpen, sfSymbol: 'book', run: async () => onRead ? onRead(file) : setReading(local ?? await onCopy()) },
    onCopy && { id: 'copy', title: t('send.file.copyToPhone'), Icon: Smartphone, sfSymbol: 'iphone', run: onCopy },
    onRemove && { id: 'remove', title: t('common.remove'), Icon: Trash2, sfSymbol: 'trash', destructive: true, run: () => onRemove(title) },
  ].filter(Boolean)
  const close = () => setMenu(null)
  const native = useNativeSheet(useId(), menu && {
    anchor: menu,
    rows: entries.map(({ id, title, sfSymbol, destructive }) => ({ id, label: title, sfSymbol, destructive })),
  }, { onRow: (id) => { close(); entries.find((e) => e.id === id)?.run() }, onDismiss: close })
  return (
    <div className="py-3 pr-2 pl-5">
      <ConversionLog entries={job.logs}>
        {(details) => (
          <div className="flex min-h-11 items-center gap-3">
            {!isEpub(file) ? <FileText className="mx-2.5 size-5 shrink-0 text-stone-400" strokeWidth={1.75} />
              : local && cover === undefined ? <div className="aspect-[2/3] w-10 shrink-0 rounded-md bg-stone-100" />
                : <Cover session={session} book={fileBook({ ...file, cover, meta: { ...file.meta, title, author } }, known)} tiny className="w-10" />}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <p className="truncate text-sm font-medium text-stone-900">{title}</p>
                {badge && <span className="shrink-0 rounded-md bg-stone-100 px-1.5 py-0.5 text-[0.65rem] font-medium text-stone-600">{badge}</span>}
              </div>
              {author && <p className="truncate text-xs text-stone-600">{author}</p>}
              <p className="flex min-w-0 items-center text-xs text-stone-500">
                {folder && !job.state && <>
                  <Folder className="mr-1 size-3 shrink-0" />
                  <span className="truncate">{folder}</span>
                  <span className="mx-1">·</span>
                </>}
                <span className={folder && !job.state ? 'shrink-0' : 'truncate'}>{job.state ? <Status {...job} /> : info}</span>
                {details}
              </p>
            </div>
            {job.state === 'sending' && <Loader2 role="status" aria-label={remote ? t('send.file.copying', { title }) : t('send.file.sending', { title })} className="mr-3 size-5 shrink-0 animate-spin text-brand-500" />}
            {onSend && (
              <button
                disabled={!ready}
                onClick={onSend}
                className="h-9 shrink-0 rounded-xl bg-brand-500 px-4 text-sm font-semibold text-white transition active:scale-[0.98] disabled:opacity-50 md:hover:bg-brand-600"
              >
                {t('send.send')}
              </button>
            )}
            {job.state !== 'sending' && entries.length > 0 && (
              <div className="relative shrink-0">
                <button
                  type="button"
                  aria-label={t('send.file.more', { title })}
                  aria-haspopup="menu"
                  aria-expanded={!!menu}
                  onClick={(e) => setMenu(e.currentTarget.getBoundingClientRect())}
                  className="grid size-11 place-items-center rounded-full text-stone-600 active:bg-stone-100"
                >
                  <MoreHorizontal className="size-5" />
                </button>
                {/* Up in the lower half of the screen, where the tab bar would cover it. */}
                {menu && !native && <MenuList entries={entries} onClose={close} width="w-44" place={menu.top > window.innerHeight / 2 ? 'bottom-11' : 'top-11'} />}
              </div>
            )}
          </div>
        )}
      </ConversionLog>
      {reading && <ReaderSheet session={session} file={reading} onClose={() => setReading(null)} />}
    </div>
  )
}

// Books downloaded from catalogs (Browse), ready to send.
// onReader: the names of those already there, null until the reader was checked.
function Shelf({ prefs, ready, session, onReader, onSent, onRemoved }) {
  const [books, setBooks] = useState(null)
  const [jobs, setJobs] = useState({}) // name -> { state, error, progress }
  const reload = () => listDownloads().then(setBooks, () => setBooks([]))
  useEffect(() => {
    reload()
    window.addEventListener('crosspoint-downloads-changed', reload)
    return () => window.removeEventListener('crosspoint-downloads-changed', reload)
  }, [])
  // A book sent from here and then removed from the reader can be sent again.
  useEffect(() => {
    if (onReader) setJobs((all) => Object.fromEntries(Object.entries(all).filter(([name, job]) => job.state !== 'done' || job.fetched || job.saved || onReader.has(name))))
  }, [onReader])
  if (!books?.length) return null

  async function send(name) {
    const set = (patch) => setJobs((j) => ({ ...j, [name]: { ...j[name], ...patch } }))
    set({ state: 'sending', error: null, progress: null, logs: [] })
    try {
      const result = await sendBook(name, prefs, (event) => setJobs((jobs) => ({ ...jobs, [name]: transferProgress(jobs[name], event) })))
      set({ state: 'done', fetched: result.fetched, saved: result.skipped, sentAs: result.name !== name ? result.name : null })
      notify(bookSentNotice(result, prefs.folder))
      onSent()
    } catch (e) {
      set({ state: 'error', error: String(e) })
      notify({ error: true, title: t('send.sendFailed', { count: 1 }), detail: String(e) })
    }
  }

  return (
    <section className="mt-10">
      <h2 className="font-display text-xl text-stone-900">{t('send.downloaded')}</h2>
      <Card className="mt-3 divide-y divide-stone-100">
        {books.map((b) => {
          const job = jobs[b.name]
          const there = !job && onReader?.has(b.name)
          return (
            <FileRow
              key={b.name}
              session={session}
              file={b}
              job={job}
              badge={there && t('send.onReader')}
              onSend={!there && (!job || job.state === 'error') && (() => send(b.name))}
              ready={ready}
              onRemove={() => removeDownload(b.name).then(() => { onRemoved(b.name); reload() })}
            />
          )
        })}
      </Card>
    </section>
  )
}

const pathOf = (file) => joinPath(file.folder, file.name)

// Every book on the reader. files: null while it is searched. onPhone: path -> the same book here.
function ReaderBooks({ session, base, files, error, onPhone, onCopied, onRemoved }) {
  const [removing, setRemoving] = useState(null)
  const [jobs, setJobs] = useState({}) // path -> { state, error, progress }
  const copy = (path, file, known) => {
    const set = (job) => setJobs((all) => ({ ...all, [path]: job }))
    const progress = (event) => set({ state: 'sending', progress: event })
    progress({ stage: 'downloading', done: 0, total: file.size })
    // The reader does one thing at a time.
    return bookSyncQueue = bookSyncQueue.catch(() => {}).then(() => copyToPhone(base, path, known, progress)).then((copied) => {
      set()
      notify({ title: t('send.copied'), detail: file.name })
      onCopied(path, copied)
      return copied
    }, (e) => {
      set({ state: 'error', error: String(e) })
      notify({ error: true, title: t('send.copyFailed'), detail: String(e) })
    })
  }
  const rows = useMemo(() => {
    const library = (session && cached.books(session)) || []
    return files?.map((file) => ({ file, known: libraryBook(library, file), path: pathOf(file) }))
  }, [session, files])
  return (
    <section className="mt-10">
      <h2 className="font-display text-xl text-stone-900">{t('send.onEReader')}</h2>
      {error ? <p role="alert" className="mt-2 text-sm text-red-600">{t('send.books.failed')}</p>
        : !rows ? <Loader2 role="status" aria-label={t('send.books.loading')} className="mx-auto my-6 size-5 animate-spin text-stone-400" />
          : !rows.length ? <EmptyState compact icon={BookOpen} title={t('send.books.empty')} />
            : (
              <Card className="mt-3 divide-y divide-stone-100">
                {rows.map(({ file, known, path }) => {
                  const here = onPhone.get(path)
                  return <FileRow
                    key={path}
                    session={session}
                    file={file}
                    remote
                    copy={here}
                    known={known}
                    job={jobs[path]}
                    folder={folderLabel(file.folder)}
                    badge={here && t('send.onPhone')}
                    onCopy={!here && isBook(file) && (() => copy(path, file, known))}
                    onRemove={(title) => setRemoving({ title, path })}
                  />
                })}
              </Card>
            )}
      {removing && (
        <ActionSheet
          title={t('send.books.removeTitle', { title: removing.title })}
          actionLabel={t('common.remove')}
          pendingLabel={t('send.books.removing')}
          danger
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            await deleteFiles(base, [removing.path])
            onRemoved(removing.path)
          }}
        >
          {t('send.books.removeText', { path: removing.path })}
        </ActionSheet>
      )}
    </section>
  )
}

// Browse and tidy the reader's SD card over its File Transfer server. sends: each change loads the folder again.
function ReaderFiles({ base, sends }) {
  const [path, setPath] = useState('/')
  const [files, setFiles] = useState(null)
  const [listError, setListError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [tick, setTick] = useState(0)
  const [deleting, setDeleting] = useState(null)
  const [renaming, setRenaming] = useState(null)
  const [creatingIn, setCreatingIn] = useState(null)
  useEffect(() => {
    let live = true
    setFiles(null)
    setListError(null)
    listFiles(base, path).then(
      (f) => live && setFiles(f),
      (e) => live && setListError(e.message)
    )
    return () => {
      live = false
    }
  }, [base, path, tick, sends])

  async function run(fn) {
    setBusy(true)
    try {
      await fn()
      setTick((t) => t + 1)
    } finally {
      setBusy(false)
    }
  }
  const crumbs = path.split('/').filter(Boolean)
  const locked = busy || !!deleting || !!renaming || creatingIn !== null

  return (
    <section className="mt-10">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-display text-xl text-stone-900">{t('send.onEReader')}</h2>
        <button
          disabled={locked}
          onClick={() => setCreatingIn(path)}
          aria-label={t('send.files.newFolder')}
          className="-mr-2 grid size-9 place-items-center rounded-full text-stone-500 active:bg-stone-100"
        >
          <FolderPlus className="size-5" strokeWidth={1.75} />
        </button>
      </div>
      <div className="-ml-1.5 flex flex-wrap items-center gap-1 text-sm">
        <button disabled={locked} onClick={() => setPath('/')} className="rounded-md px-1.5 py-0.5 font-medium text-brand-600 active:bg-stone-100">
          {t('send.files.sdCard')}
        </button>
        {crumbs.map((c, i) => (
          <span key={i} className="flex items-center gap-1">
            <ChevronRight className="size-3.5 text-stone-300" />
            <button disabled={locked} onClick={() => setPath(`/${crumbs.slice(0, i + 1).join('/')}`)} className="rounded-md px-1.5 py-0.5 font-medium text-brand-600 active:bg-stone-100">
              {c}
            </button>
          </span>
        ))}
      </div>
      {listError && <p className="mt-2 text-sm text-red-600">{listError}</p>}
      <div className="mt-1 divide-y divide-stone-200 border-t border-stone-200">
        {!files ? (
          <div className="py-6">
            <Loader2 className="mx-auto size-5 animate-spin text-stone-400" />
          </div>
        ) : files.length === 0 ? (
          <EmptyState compact icon={Folder} title={t('send.files.empty')} />
        ) : (
          files.map((f) => {
            const full = joinPath(path, f.name)
            return (
              <div key={f.name} className="flex items-center gap-3 py-2">
                <button
                  disabled={locked || !f.isDirectory}
                  onClick={() => setPath(full)}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left"
                >
                  {f.isDirectory ? <Folder className="size-5 shrink-0 text-brand-500" strokeWidth={1.75} /> : <FileText className="size-5 shrink-0 text-stone-400" strokeWidth={1.75} />}
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-stone-900">{f.name}</span>
                    {!f.isDirectory && <span className="block text-xs text-stone-500">{size(f.size)}</span>}
                  </span>
                </button>
                <button
                  disabled={locked}
                  onClick={() => setRenaming({ ...f, path: full })}
                  className="grid size-9 place-items-center rounded-full text-stone-400 active:bg-stone-100"
                  aria-label={t('send.files.renameTitle', { name: f.name })}
                >
                  <Pencil className="size-4" />
                </button>
                <button
                  disabled={locked}
                  onClick={() => setDeleting({ ...f, path: full })}
                  className="-mr-2 grid size-9 place-items-center rounded-full text-stone-400 active:bg-stone-100"
                  aria-label={t('send.files.delete', { name: f.name })}
                >
                  <Trash2 className="size-4" />
                </button>
              </div>
            )
          })
        )}
      </div>
      {creatingIn !== null && (
        <ActionSheet
          title={t('send.files.newFolder')}
          inputLabel={t('send.files.folderName')}
          actionLabel={t('send.files.create')}
          pendingLabel={t('send.files.creating')}
          onClose={() => setCreatingIn(null)}
          onConfirm={(name) => run(() => makeFolder(base, creatingIn, name))}
        />
      )}
      {renaming && (
        <ActionSheet
          title={t('send.files.renameTitle', { name: renaming.name })}
          inputLabel={t('send.files.newName')}
          initialValue={renaming.name}
          isValid={(value) => value !== renaming.name}
          actionLabel={t('send.files.rename')}
          pendingLabel={t('send.files.renaming')}
          onClose={() => setRenaming(null)}
          onConfirm={(name) => run(() => renameFile(base, renaming.path, name))}
        />
      )}
      {deleting && (
        <ActionSheet
          title={t('send.files.deleteTitle', { name: deleting.name })}
          actionLabel={t('common.delete')}
          pendingLabel={t('send.files.deleting')}
          danger
          onClose={() => setDeleting(null)}
          onConfirm={() => run(() => deleteFiles(base, [deleting.path]))}
        >
          {deleting.isDirectory ? t('send.files.deleteFolderText') : t('send.files.deleteFileText')}
        </ActionSheet>
      )}
    </section>
  )
}

const activeImports = new Set()
let bookSyncQueue = Promise.resolve()

const TABS = [
  ['', t('send.tabs.books')],
  ['fonts', t('send.tabs.fonts')],
  ['wallpaper', t('send.tabs.wallpaper')],
  ['plugins', t('send.tabs.plugins')],
]

// Today's edition, straight from Reader. CrossPaper itself opens from the Library.
function SendCrossPaper({ session, onSent }) {
  const [busy, setBusy] = useState(false)
  const send = async () => {
    setBusy(true)
    try {
      await sendEdition(session, await api.crossPaperEpub(session, 'today'))
      onSent()
    } catch (e) {
      notify({ error: true, title: e.message || t('send.crossPaperFailed') })
    }
    setBusy(false)
  }
  return (
    <button type="button" onClick={send} disabled={busy} className={`${linkRow} w-full text-left`}>
      <span className="flex-1">{t('send.crossPaperToday')}</span>
      {busy ? <Loader2 className="size-4 animate-spin text-stone-400" /> : <SendIcon className="size-4 text-stone-400" />}
    </button>
  )
}

const title = 'font-display text-[2.125rem]/11 font-semibold text-title'
const linkRow = 'flex min-h-13 items-center gap-3 px-5 py-3 text-base text-stone-900 active:bg-stone-100'

// view: 'reader' (the tab) or 'send' (adding and sending files).
// editing: a sleep screen is open on its own page (#/send/wallpaper/edit).
export default function Send({ view = 'send', tab = '', editing = false, session = null }) {
  const paper = useShowCrossPaper()
  const [prefs, setPrefsState] = useState(loadDevicePrefs)
  const [device, setDevice] = useState({ state: 'searching' })
  const [attempt, setAttempt] = useState(0)
  const [files, setFiles] = useState([]) // { file, state: 'queued'|'sending'|'done'|'error', error }
  const [importCounts, setImportCounts] = useState({})
  const [skipped, setSkipped] = useState(0)
  const [sending, setSending] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [syncState, setSyncState] = useState(null)
  const [onReader, setOnReader] = useState(null) // { base, files, downloads, onPhone } or { base, error } once searched
  const [queuedThere, setQueuedThere] = useState(null) // id of a waiting file -> the same book on the reader
  const [reading, setReading] = useState(null) // the waiting file that is open; its row goes away once it is sent
  const [sends, setSends] = useState(0) // each change searches the reader again
  const bookSent = () => setSends((n) => n + 1)
  const removedFromReader = (path) => {
    setOnReader((last) => last?.files ? {
      ...last, files: last.files.filter((f) => pathOf(f) !== path), downloads: new Map([...last.downloads].filter(([, f]) => pathOf(f) !== path)),
    } : last)
    bookSent() // a download that was this book can be sent again
  }
  const changeOnPhone = (change) => setOnReader((last) => last?.files ? { ...last, onPhone: new Map(change([...last.onPhone])) } : last)
  const copiedToPhone = (path, copy) => {
    changeOnPhone((all) => [...all, [path, copy]])
    bookSent()
  }
  const removedFromPhone = (name) => {
    changeOnPhone((all) => all.filter(([, book]) => book.name !== name))
    bookSent() // a search that is still running may have seen it
  }
  const input = useRef(null)
  const queueRevision = useRef(0)
  const setPrefs = (p) => {
    setPrefsState(p)
    saveDevicePrefs(p)
  }

  useEffect(() => {
    if (!isApp) return
    let live = true
    setDevice({ state: 'searching' })
    connect(prefs.host)
      .then(({ base, status }) => {
        if (!live) return
        rememberReaderConnection(prefs, { base, status })
        setDevice({ state: 'ok', base, status })
      })
      .catch((e) => live && setDevice({ state: 'error', error: e.message }))
    return () => {
      live = false
    }
  }, [prefs.host, attempt])

  useEffect(() => {
    if (!isApp || device.state !== 'ok' || !prefs.syncBooks) {
      setSyncState(null)
      return
    }
    let live = true
    const current = { ...prefs }
    bookSyncQueue = bookSyncQueue.catch(() => {}).then(async () => {
      if (!live) return
      setSyncState(t('send.sync.checking'))
      try {
        const { sent, failed, crossPaperSatisfied } = await syncBooks({
          base: device.base, status: device.status, prefs: current, session,
          listFiles: (base, path) => listFiles(base, path, true), downloads: listDownloads,
          sendBook: (source, prefs, progress) => sendBook(source, prefs, progress, undefined, false, { base: device.base, status: device.status }),
          // syncBooks compares the server's own words.
          crossPaperEpub: (...edition) => api.crossPaperEpub(...edition).catch((e) => { throw typeof e.cause === 'string' ? new Error(e.cause) : e }),
          destinationName: plannedDownloadName, downloadGeneration: getDownloadGeneration,
          onProgress: ({ name, state }) => { if (live && state === 'sending') setSyncState(t('send.sync.sending', { name })) },
          shouldContinue: () => live,
        })
        if (sent.length) bookSent()
        if (crossPaperSatisfied) {
          try { await clearQueuedCrossPaper(session, crossPaperSatisfied) } catch (error) {
            if (live) notify({ error: true, title: t('send.sync.clearFailed'), detail: error.message ?? String(error) })
          }
        }
        if (!live) return
        setSyncState(failed.length ? t('send.sync.failedCount', { count: failed.length }) : sent.length ? t('send.sync.synced', { count: sent.length }) : t('send.sync.upToDate'))
        if (failed.length) notify({ error: true, title: t('send.sync.someFailed'), detail: failed[0].error })
      } catch (error) {
        if (live) {
          setSyncState(t('send.sync.checkFailed'))
          notify({ error: true, title: t('send.sync.failed'), detail: error.message ?? String(error) })
        }
      }
    })
    return () => { live = false }
  }, [device.base, device.state, device.status?.deviceId, prefs.host, prefs.folder, prefs.optimize, prefs.quality, prefs.fixMetadata, prefs.renameFromMetadata, prefs.syncBooks, prefs.syncCrossPaper, session])

  // Waits for the sync above, so the reader is asked by one at a time and its new books count too.
  const showsBooks = view === 'send' && !['fonts', 'wallpaper', 'plugins'].includes(tab)
  useEffect(() => { if (!showsBooks) setReading(null) }, [showsBooks])
  useEffect(() => {
    if (!isApp || !showsBooks || device.state !== 'ok') return
    let live = true
    bookSyncQueue = bookSyncQueue.catch(() => {}).then(async () => {
      const files = readableFiles(await filesOnReader(device.base, (base, path) => listFiles(base, path, true), () => live))
      if (!live) return
      const books = await listDownloads().catch(() => null)
      if (!books) { // What was found before still counts, as far as it is still on the reader.
        const there = new Set(files.map(pathOf))
        if (live) setOnReader((last) => {
          const before = last?.files && last.base === device.base ? last : { downloads: new Map(), onPhone: new Map() }
          return { ...before, base: device.base, files, downloads: new Map([...before.downloads].filter(([, file]) => there.has(pathOf(file)))) }
        })
        return
      }
      const downloads = await booksOnReader({ files, status: device.status, prefs, books, phone: await epubFiles(), destinationName: plannedDownloadName })
      const onPhone = new Map(books.filter((book) => downloads.has(book.name)).map((book) => [pathOf(downloads.get(book.name)), book]))
      if (live) setOnReader({ base: device.base, files, downloads, onPhone })
    }).catch(() => { // Send stays; the reader refuses a file it already has
      if (live) setOnReader((last) => last?.files && last.base === device.base ? last : { base: device.base, error: true })
    })
    return () => { live = false }
  }, [device.base, device.state, device.status?.deviceId, prefs.host, prefs.optimize, prefs.fixMetadata, prefs.renameFromMetadata, prefs.syncBooks, showsBooks, sends])

  // Waiting files come and go without a new search of the reader.
  const found = onReader?.base === device.base ? onReader : null
  const queued = JSON.stringify(files.map(({ file: { id, name, size } }) => ({ id, name, size })))
  useEffect(() => {
    if (!found?.files) { setQueuedThere(null); return }
    let live = true
    epubFiles().then((phone) => booksOnReader({ files: found.files, status: device.status, prefs, books: JSON.parse(queued), phone, destinationName: async () => null }))
      .then((there) => live && setQueuedThere(there))
    return () => { live = false }
  }, [found?.files, queued])
  const isThere = (item) => item.state === 'queued' && !!queuedThere?.has(item.file.id)
  const onPhone = new Map([...files.filter(isThere).map(({ file }) => [pathOf(queuedThere.get(file.id)), file]), ...(found?.onPhone ?? [])])

  useEffect(() => {
    if (!isApp) return
    let live = true, latest = 0, retry, reported = false
    const schedule = delay => {
      clearTimeout(retry)
      retry = setTimeout(load, delay)
    }
    const load = async () => {
      clearTimeout(retry)
      const request = ++latest
      const revision = queueRevision.current
      try {
        const all = await listImports()
        if (!live || request !== latest) return
        if (revision !== queueRevision.current) { schedule(0); return }
        reconcileImports(all.map(entry => entry.id))
        reported = false
        const entries = all.filter(isBook)
        setImportCounts(all.reduce((counts, entry) => {
          const kind = importKind(entry)
          if (kind) counts[kind] = (counts[kind] ?? 0) + 1
          return counts
        }, {}))
        setFiles(cur => {
          if (revision !== queueRevision.current) return cur
          const byId = new Map(cur.map(item => [item.id, item]))
          return entries.map(entry => {
            const current = byId.get(entry.id)
            if (activeImports.has(entry.id)) return current ?? { id: entry.id, file: entry, state: 'sending' }
            return current?.state !== 'sending' && current ? current : { id: entry.id, file: entry, state: 'queued' }
          })
        })
      } catch (error) {
        if (!live || request !== latest) return
        if (!reported) notify({ error: true, title: t('send.queue.loadFailed'), detail: String(error) })
        reported = true
        schedule(1000)
      }
    }
    load()
    window.addEventListener('crosspoint-imports-changed', load)
    return () => { live = false; clearTimeout(retry); window.removeEventListener('crosspoint-imports-changed', load) }
  }, [])

  async function add(list) {
    const all = [...list]
    const books = all.filter(isBook)
    setSkipped(all.length - books.length)
    for (const file of books) {
      try {
        const entry = await addImport(file)
        queueRevision.current += 1
        setFiles(cur => cur.some(item => item.id === entry.id) ? cur : [...cur, { id: entry.id, file: entry, state: 'queued' }])
        window.dispatchEvent(new Event('crosspoint-imports-changed'))
      } catch (error) {
        notify({ error: true, title: t('send.queue.addFailed', { name: file.name }), detail: String(error) })
      }
    }
  }

  async function remove(item) {
    try {
      await removeImport(item.id)
      forgetImport(item.id)
      queueRevision.current += 1
      setFiles(cur => cur.filter(f => f.id !== item.id))
      window.dispatchEvent(new Event('crosspoint-imports-changed'))
    } catch (error) {
      notify({ error: true, title: t('send.queue.removeFailed'), detail: String(error) })
    }
  }

  async function sendAll() {
    const batch = files.filter(item => item.state !== 'done' && !isThere(item) && !activeImports.has(item.id))
    if (!batch.length) return
    for (const item of batch) activeImports.add(item.id)
    setSending(true)
    const sent = []
    const failed = []
    for (const item of batch) {
      const update = (patch) => setFiles((cur) => cur.map((f) => (f.file === item.file ? { ...f, ...patch } : f)))
      update({ state: 'sending', error: null, progress: null, logs: [], fetched: null, saved: null })
      const progress = (event) => setFiles((cur) => cur.map((f) => f.file === item.file ? transferProgress(f, event) : f))
      try {
        const file = await readImport({ ...item.file, id: item.id })
        const result = await sendBook(file, prefs, progress, item.id)
        await removeImport(item.id)
        forgetImport(item.id)
        queueRevision.current += 1
        if (result.skipped) {
          update({ state: 'done', saved: true })
          notify(bookSentNotice(result, prefs.folder))
        } else {
          update({ state: 'done', fetched: result.fetched, sentAs: result.name !== item.file.name ? result.name : null })
          sent.push(result.fetched ?? result.name)
        }
      } catch (e) {
        update({ state: 'error', error: String(e) })
        failed.push(String(e))
      } finally {
        activeImports.delete(item.id)
        window.dispatchEvent(new Event('crosspoint-imports-changed'))
      }
    }
    setSending(false)
    if (sent.length) bookSent()
    if (failed.length) {
      notify({
        error: true,
        title: sent.length ? t('send.sentSome', { count: sent.length, failed: failed.length }) : t('send.sendFailed', { count: failed.length }),
        detail: failed[0],
      })
    } else if (sent.length) {
      notify({ title: t('send.sentToReader', { count: sent.length }), detail: sent.length === 1 ? t('send.bookInFolder', { name: sent[0], folder: folderLabel(prefs.folder) }) : t('send.inFolder', { folder: folderLabel(prefs.folder) }) })
    }
  }

  const busy = sending || files.some(item => item.state === 'sending' || activeImports.has(item.id))
  const pending = files.filter((f) => f.state !== 'done' && !isThere(f)).length
  // #/send/settings: links from older versions.
  const settings = tab === 'settings'
  const waiting = Object.values(importCounts).reduce((a, b) => a + b, 0) - (importCounts.crosspaper ?? 0)
  const status = <Device prefs={prefs} setPrefs={setPrefs} device={device} onRetry={() => setAttempt((a) => a + 1)} books={view === 'send' && !tab} syncState={syncState} />

  return (
    <div className="px-4 pt-4 pb-4 md:px-8 md:pt-6 lg:px-12">
      {view === 'reader' && !settings ? <h1 className={title}>{t('send.reader')}</h1> : (
        <>
          <BackBar {...(editing ? { back: 'history', label: t('send.tabs.wallpaper') } : { back: '#/reader', label: t('send.reader') })} />
          <h1 className={title}>{settings ? t('send.settingsTitle') : editing ? t('wallpaper.editTitle') : t('send.send')}</h1>
        </>
      )}
      <OfflineNote stale={false} />

      {!isApp ? (
        <p className="mt-3 max-w-md text-sm/6 text-stone-500">
          {t('send.needsApp')}
        </p>
      ) : view === 'reader' || settings ? (
        <div className="max-w-3xl">
          {status}
          {settings ? <ReaderSettings key={device.base ?? device.state} device={device} /> : (
            <>
              <Card className="mt-4 divide-y divide-stone-100">
                <a href="#/reader/settings" className={linkRow}><span className="flex-1">{t('send.settingsLink')}</span><ChevronRight className="size-4 text-stone-400" /></a>
                <a href="#/send" className={linkRow}><span className="flex-1">{t('send.sendFiles')}</span>{waiting > 0 && <span className="text-stone-500 tabular-nums">{t('send.waiting', { count: waiting })}</span>}<ChevronRight className="size-4 text-stone-400" /></a>
                {session && paper && <SendCrossPaper session={session} onSent={bookSent} />}
              </Card>
              {device.state === 'ok' && <ReaderFiles base={device.base} sends={sends} />}
            </>
          )}
        </div>
      ) : (
        <>
          {!editing && <Tabs className="mt-4 md:max-w-xl" route="send" tabs={TABS.map(([key, label]) => [key, importCounts[key || 'books'] ? `${label} (${importCounts[key || 'books']})` : label])} tab={tab} />}
          {tab === 'wallpaper' ? (
            <Wallpaper editing={editing} />
          ) : (
            <div className="max-w-3xl">
              {status}
              {tab === 'fonts' ? (
                <ReaderFonts base={device.base} device={device.status?.device} />
              ) : tab === 'plugins' ? (
                <Plugins base={device.base} />
              ) : (
                <div>
                  <input
                    ref={input}
                    type="file"
                    multiple
                    accept={filesOnly('.epub,.md,.txt,.acsm')}
                    // Other platforms take any file; add() checks the extension after selection.
                    className="hidden"
                    onChange={(e) => {
                      add(e.target.files)
                      e.target.value = ''
                    }}
                  />
                  <button
                    onClick={() => input.current?.click()}
                    onDragOver={(e) => {
                      e.preventDefault()
                      setDragging(true)
                    }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={(e) => {
                      e.preventDefault()
                      setDragging(false)
                      add(e.dataTransfer.files)
                    }}
                    className={`mt-4 flex w-full items-center gap-3 rounded-xl border border-dashed p-5 text-left transition active:scale-[0.99] ${
                      dragging ? 'border-brand-400 bg-brand-50' : 'border-stone-300 md:hover:border-stone-400'
                    }`}
                  >
                    <BookUp className="size-6 shrink-0 text-brand-500" strokeWidth={1.5} />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium text-stone-900">{t('send.addBooks')}</span>
                      <span className="block font-mono text-xs text-stone-500">epub · md · txt · acsm</span>
                    </span>
                    <span className="hidden text-xs text-stone-500 md:block">{t('send.dropHere')}</span>
                  </button>
                  {skipped > 0 && (
                    <p className="mt-2 text-xs text-stone-500">
                      {t('send.skipped', { count: skipped })}
                    </p>
                  )}

                  {files.length > 0 && (
                    <Card className="mt-4 divide-y divide-stone-100">
                      {files.map(({ id, file, ...job }) => (
                        <FileRow
                          key={id}
                          session={session}
                          file={file}
                          job={job.state === 'queued' ? undefined : job}
                          badge={isThere({ file, ...job }) && t('send.onReader')}
                          onRead={setReading}
                          onRemove={!busy && job.state !== 'done' && (() => remove({ id }))}
                        />
                      ))}
                    </Card>
                  )}

                  {reading && <ReaderSheet session={session} file={reading} onClose={() => setReading(null)} />}

                  {pending > 0 && (
                    <button
                      disabled={busy || device.state !== 'ok'}
                      onClick={sendAll}
                      className="mt-4 flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-brand-500 text-base font-semibold text-white transition active:scale-[0.98] disabled:opacity-50 md:hover:bg-brand-600"
                    >
                      {sending ? <Loader2 className="size-5 animate-spin" /> : t('send.sendCount', { count: pending })}
                    </button>
                  )}

                  <Shelf session={session} prefs={prefs} onReader={found?.downloads} onSent={bookSent} onRemoved={removedFromPhone} ready={device.state === 'ok'} />
                  {device.state === 'ok' && <ReaderBooks session={session} base={device.base} files={found?.files} error={found?.error} onPhone={onPhone} onCopied={copiedToPhone} onRemoved={removedFromReader} />}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
