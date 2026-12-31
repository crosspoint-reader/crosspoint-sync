import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { invoke } from '@tauri-apps/api/core'
import { getCurrent, onOpenUrl } from '@tauri-apps/plugin-deep-link'
import { widgetRoute } from './widgetLinks.js'
import { newEpub, readImport, watchImports } from './importQueue.js'
import { importRoute } from './importTypes.js'
import { ReaderSheet, usePhoneCovers } from './ReadBook.jsx'
import { keepBook } from './catalogs.js'
import { listen } from '@tauri-apps/api/event'
import { Eye, EyeOff, Loader2, Lock, Newspaper, Server, Settings as SettingsIcon, ShieldCheck, User } from 'lucide-react'
import { useTheme } from './theme.js'
import { DEFAULT_SERVER, syncShortcutsCache, api, hostedServer, isApp, lastServer, loadSession, login, logout, offline, cached, recover, register, saveSession, applySavedPosition } from './api.js'
import { STATUS, BackBar, ErrorNote, LoadCacheProvider, OfflineContext, PageSkeleton, RefreshPill, SaveRecoveryToken, Toaster, segment, segments, useLoad, notify } from './ui.jsx'
import { ClippingsIcon, EReader, LibraryIcon, StatsIcon, android } from './navIcons.js'
import Library from './Library.jsx'
import Book from './Book.jsx'
import Stats from './Stats.jsx'
import Send from './Send.jsx'
import CrossPaper, { useShowCrossPaper } from './CrossPaper.jsx'
import { syncCrossPaperFinishedPreference, useIncludeCrossPaperInFinishedBooks } from './crossPaperCounts.js'
import Settings, { Matches, SETTINGS_PAGES } from './Settings.jsx'
import FontLicenses from './FontLicenses.jsx'
import Browse from './Browse.jsx'
import Clippings from './Clippings.jsx'
import { clearWidget, updateWidget } from './widget.js'
import { mountTabBar, nativeTabBar, selectNativeTab, useNativeButton } from './tabbar.js'

// A filled, full-width field with a leading icon: the native mobile idiom.
function Field({ icon: Icon, trailing, inputRef, ...props }) {
  return (
    <label className="flex h-14 items-center gap-3 rounded-2xl bg-surface px-4 ring-1 ring-stone-950/10 transition focus-within:ring-2 focus-within:ring-brand-500/60">
      <Icon className="size-5 shrink-0 text-stone-400" strokeWidth={1.75} />
      <input
        ref={inputRef}
        required
        className="h-full min-w-0 flex-1 bg-transparent text-base text-stone-900 outline-none placeholder:text-stone-400"
        {...props}
      />
      {trailing}
    </label>
  )
}

function Login({ onLogin, onSkip }) {
  const [form, setForm] = useState(() => {
    const server = lastServer()
    return { selfHosted: server !== DEFAULT_SERVER, server: server === DEFAULT_SERVER ? '' : server, username: '', password: '', token: '' }
  })
  const [showPassword, setShowPassword] = useState(false)
  const [creating, setCreating] = useState(false) // create an account instead of signing in
  const [recovering, setRecovering] = useState(false) // set a new password with the recovery token
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [recovered, setRecovered] = useState(null) // signed in after recovery, until the new token is saved
  const passwordRef = useRef(null)
  const usernameRef = useRef(null)
  // Functional update: a password manager fills both fields in one go, and spreading
  // this render's `form` would let the second fill wipe out the first.
  const set = (name) => (e) => {
    const value = e.target.value
    setForm((f) => ({ ...f, [name]: value }))
  }
  // Keyboard "Next" moves to the following field instead of submitting early.
  const next = (ref) => (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      ref.current?.focus()
    }
  }

  async function submit(e) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const server = hostedServer ?? (form.selfHosted ? form.server : DEFAULT_SERVER)
      // What the fields show, even if autofill set them without an input event.
      const username = usernameRef.current?.value ?? form.username
      const password = passwordRef.current?.value ?? form.password
      if ((creating || recovering) && password.length < 4) throw new Error('Pick a password of at least 4 characters.')
      if (recovering) {
        const r = await recover(server, form.token, password)
        if (r.token) setRecovered(r)
        else onLogin(r.session)
      } else {
        onLogin(await (creating ? register : login)(server, username, password))
      }
    } catch (err) {
      setError(err.status === 401 ? 'Wrong username or password.' : err.message)
    }
    setBusy(false)
  }

  // The password is changed either way; if signing in failed, go back to sign-in with the new password.
  function afterRecovery() {
    if (recovered.session) return onLogin(recovered.session)
    setRecovered(null)
    setRecovering(false)
    setForm((f) => ({ ...f, username: recovered.username ?? f.username, token: '' }))
    setError(`Your password is changed, but signing in failed (${recovered.loginError?.message || 'network error'}). Sign in with your new password.`)
  }

  return (
    <div className="flex min-h-screen-safe flex-col bg-stone-50 md:flex-row">
      <div className="relative m-3 h-[36dvh] min-h-60 shrink-0 overflow-hidden rounded-[28px] bg-brand-900 md:m-4 md:h-auto md:flex-1">
        <img src={`${import.meta.env.BASE_URL}hero.jpg`} alt="" className="absolute inset-0 size-full object-cover" />
        <div className="absolute inset-0 bg-gradient-to-t from-brand-950/95 via-brand-950/40 to-transparent" />
        <div className="absolute inset-x-0 bottom-0 p-6 md:p-10">
          <img src={`${import.meta.env.BASE_URL}logo.png`} alt="" className="size-12 rounded-lg ring-1 ring-white/20 md:size-14" />
          <h1 className="mt-4 font-display text-3xl/tight font-semibold tracking-tight text-white md:text-5xl/tight">CrossPoint Sync</h1>
          <p className="mt-2 hidden max-w-md text-base/7 text-white/75 md:block">
            Progress, clippings and reading stats from every CrossPoint and CrossInk reader, in one place.
          </p>
        </div>
      </div>

      {recovered && <SaveRecoveryToken token={recovered.token} onDone={afterRecovery} />}
      <form
        onSubmit={submit}
        className="flex flex-1 flex-col px-5 pt-4 pb-5 md:max-w-md md:justify-center md:px-10 lg:max-w-lg lg:px-16"
      >
        <h2 className="font-display text-2xl font-semibold text-stone-900">{recovering ? 'Recover your account' : creating ? 'Create your account' : 'Sign in'}</h2>
        <p className="mt-1 text-sm/6 text-stone-500">
          {recovering
            ? 'Paste the recovery token from Settings and pick a new password, then enter it in CrossPoint Sync on your reader too.'
            : creating ? 'Pick a username and password, then use the same ones in CrossPoint Sync on your reader.' : 'Use the username and password from CrossPoint Sync on your reader.'}
        </p>

        {!hostedServer && (
        <div className={`mt-5 ${segments}`}>
          {[
            [false, 'CrossPoint'],
            [true, 'Self-hosted'],
          ].map(([v, label]) => (
            <button
              key={label}
              type="button"
              onClick={() => setForm({ ...form, selfHosted: v })}
              className={segment(form.selfHosted === v)}
            >
              {label}
            </button>
          ))}
        </div>
        )}

        <div className="mt-3 space-y-3">
          {hostedServer ? null : form.selfHosted ? (
            <Field
              icon={Server}
              value={form.server}
              onChange={set('server')}
              onKeyDown={next(usernameRef)}
              placeholder="192.168.1.20:8080 or sync.example.com"
              inputMode="url"
              enterKeyHint="next"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          ) : (
            <p className="flex items-center gap-2 px-1 font-mono text-xs text-stone-500">
              <Server className="size-3.5" /> {new URL(DEFAULT_SERVER).host}
            </p>
          )}
          {recovering ? (
            <Field
              icon={ShieldCheck}
              value={form.token}
              onChange={set('token')}
              onKeyDown={next(passwordRef)}
              placeholder="Recovery token (xp1_…)"
              enterKeyHint="next"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          ) : (
          <Field
            icon={User}
            inputRef={usernameRef}
            value={form.username}
            onChange={set('username')}
            onKeyDown={next(passwordRef)}
            placeholder="Username"
            autoComplete="username"
            enterKeyHint="next"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          )}
          <Field
            icon={Lock}
            inputRef={passwordRef}
            value={form.password}
            onChange={set('password')}
            placeholder={recovering ? 'New password' : 'Password'}
            type={showPassword ? 'text' : 'password'}
            autoComplete={recovering || creating ? 'new-password' : 'current-password'}
            enterKeyHint="go"
            trailing={
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="-mr-2 grid size-10 place-items-center rounded-full text-stone-400 active:bg-stone-100"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
              >
                {showPassword ? <EyeOff className="size-5" strokeWidth={1.75} /> : <Eye className="size-5" strokeWidth={1.75} />}
              </button>
            }
          />
        </div>

        {error && <p className="mt-3 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">{error}</p>}

        <div className="mx-auto mt-auto w-full max-w-sm px-2 pt-6 md:mt-8 md:max-w-none md:px-0">
          <button
            disabled={busy}
            className="flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-brand-500 text-base font-semibold text-white shadow-sm transition active:scale-[0.98] active:bg-brand-600 disabled:opacity-60"
          >
            {busy ? <Loader2 className="size-5 animate-spin" /> : recovering ? 'Set password and sign in' : creating ? 'Create account' : 'Sign in'}
          </button>
          <p className="mt-4 text-center text-sm text-stone-500">
            {creating || recovering ? 'Already have an account?' : 'No account yet?'}{' '}
            <button
              type="button"
              onClick={() => {
                setCreating(!creating && !recovering)
                setRecovering(false)
                setError(null)
              }}
              className="font-semibold text-brand-600"
            >
              {creating || recovering ? 'Sign in' : 'Create one'}
            </button>
          </p>
          {!creating && !recovering && (
            <p className="mt-2 text-center text-sm text-stone-500">
              Forgot your password?{' '}
              <button
                type="button"
                onClick={() => {
                  setRecovering(true)
                  setError(null)
                }}
                className="font-semibold text-brand-600"
              >
                Recover account
              </button>
            </p>
          )}
          {onSkip && (
            <div className="mt-6 border-t border-stone-200 pt-5 text-center">
              <button
                type="button"
                onClick={onSkip}
                className="h-12 w-full rounded-2xl bg-surface text-sm font-semibold text-stone-700 ring-1 ring-stone-950/10 active:bg-stone-100"
              >
                Skip for now
              </button>
              <p className="mt-2 text-xs/5 text-stone-500">Browse catalogs and send books, fonts, sleep screens and plugins without an account. Sign in later from Settings to sync progress.</p>
            </div>
          )}
        </div>
      </form>
    </div>
  )
}

const isBook = (hash) => hash.startsWith('#/book/')

// The current route, and the last page that wasn't a book: where a book's back
// button returns to (library, stats tab, clippings...).
function useHash() {
  const [hash, setHash] = useState(location.hash)
  const from = useRef(isBook(location.hash) ? '#/' : location.hash || '#/')
  useEffect(() => {
    const on = (e) => {
      // A page can update its own URL without a hashchange (Library tabs): take the URL just left.
      const left = e?.oldURL ? new URL(e.oldURL).hash : ''
      if (!isBook(location.hash)) from.current = location.hash || '#/'
      else if (!isBook(left)) from.current = left || '#/'
      const show = () => {
        setHash(location.hash)
        window.scrollTo(0, 0)
      }
      // From the Library, the cover grows into the book's page.
      if (['', '#/'].includes(left) && isBook(location.hash) && document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) document.startViewTransition(() => flushSync(show))
      else show()
    }
    addEventListener('hashchange', on)
    return () => removeEventListener('hashchange', on)
  }, [])
  return [hash.replace(/^#\/?/, '').split('/'), from.current]
}

const BACK_LABELS = { stats: 'Stats', clippings: 'Clippings', browse: 'Catalogs', reader: 'Reader', settings: 'Settings' }
const backTo = (hash) => ({ href: hash, label: BACK_LABELS[hash.replace(/^#\/?/, '').split('/')[0]] ?? 'Library' })

// The e-reader itself: its books and settings, and sending to it.
const READER = { href: '#/reader', label: 'Reader', icon: EReader, sf: 'tab-reader', active: (r) => ['reader', 'send'].includes(r) }

const NAV = [
  // Catalogs (Browse) and, in the app, CrossPaper open from the foot of the Library.
  { href: '#/', label: 'Library', icon: LibraryIcon, sf: 'tab-library', active: (r) => !['stats', 'send', 'reader', 'clippings', 'settings', ...(isApp ? [] : ['crosspaper'])].includes(r) },
  { href: '#/clippings', label: 'Clippings', icon: ClippingsIcon, sf: 'tab-clippings', active: (r) => r === 'clippings' },
  { href: '#/stats', label: 'Stats', icon: StatsIcon, sf: 'tab-stats', active: (r) => r === 'stats' },
  // Reader needs the app (it finds the reader on your Wi-Fi). The web gives CrossPaper that place.
  isApp ? READER : { href: '#/crosspaper', label: 'CrossPaper', icon: Newspaper, sf: 'newspaper', active: (r) => r === 'crosspaper' },
]

// The navigation without CrossPaper when Settings hides it.
function useVisibleNav(nav) {
  const shown = useShowCrossPaper()
  return shown ? nav : nav.filter((n) => n.href !== '#/crosspaper')
}

// Without an account: the tools that work on this device alone.
const GUEST_NAV = [
  { href: '#/browse', label: 'Library', icon: LibraryIcon, sf: 'tab-library', active: (r) => !['reader', 'send', 'settings'].includes(r) },
  READER,
  { href: '#/settings', label: 'Settings', icon: SettingsIcon, sf: 'gearshape', active: (r) => r === 'settings' },
]

// Skipping sign-in is remembered on this device until the user signs in.
const GUEST = 'crosspoint-guest'
const loadGuest = () => {
  try {
    return localStorage.getItem(GUEST) === '1'
  } catch {
    return false
  }
}
const saveGuest = (on) => {
  try {
    if (on) localStorage.setItem(GUEST, '1')
    else localStorage.removeItem(GUEST)
  } catch {
    // per-device convenience only
  }
}

function endRefresh() {
  window.CrossPointRefresh?.done() // Android
  if (isApp) invoke('end_refresh').catch(() => {}) // iOS
}

// Phone: bottom tab bar (native on iPhone, see tabbar.js).
function TabBar({ route, nav = NAV }) {
  nav = useVisibleNav(nav)
  const current = nav.find((n) => n.active(route))?.href
  useEffect(() => {
    if (nativeTabBar) return mountTabBar(nav.map((n) => ({ id: n.href, title: n.label, sfSymbol: n.sf })), current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (nativeTabBar && current) selectNativeTab(current)
  }, [current])
  if (nativeTabBar) return null
  const cls = (active) =>
    `flex flex-1 flex-col items-center gap-0.5 pt-2 pb-1.5 text-[0.7rem] font-semibold ${active ? 'text-brand-600' : 'text-stone-500'}`
  return (
    <nav className="fixed inset-x-0 bottom-0 z-30 border-t border-stone-200 bg-surface/90 pr-[var(--safe-right)] pb-[var(--safe-bottom)] pl-[var(--safe-left)] backdrop-blur md:hidden">
      <div className="mx-auto flex max-w-xl">
        {nav.map((n) => (
          <a key={n.href} href={n.href} className={cls(n.active(route))}>
            {/* Android marks the current tab with a pill behind its icon. */}
            <span className={android ? `rounded-full px-4 py-0.5 ${n.active(route) ? 'bg-brand-100' : ''}` : undefined}><n.icon className="size-6" strokeWidth={android ? 2 : 1.75} /></span>
            {n.label}
          </a>
        ))}
      </div>
    </nav>
  )
}

// Phone: settings gear top right of the Library, opening the Settings page.
function SettingsLink() {
  useNativeButton('settings', { sfSymbol: 'gearshape', anchor: 'topTrailing' }, () => (location.hash = '#/settings'))
  return (
    <a
      href="#/settings"
      aria-label="Settings"
      className="native-hide absolute top-4 right-3 z-20 grid size-11 place-items-center rounded-full text-stone-600 active:bg-stone-200/70 md:hidden"
    >
      <SettingsIcon className="size-6" strokeWidth={1.75} />
    </a>
  )
}

// iPad / desktop: sidebar. Fixed, not sticky: sticky rides along when the page rubber-bands.
// Runs to the bottom and left screen edges; padding keeps its contents out of the insets.
function Sidebar({ route, session, nav = NAV }) {
  nav = useVisibleNav(nav)
  return (
    <aside className="app-sidebar fixed top-[var(--safe-top)] bottom-0 left-0 hidden w-[calc(15rem+var(--safe-left))] flex-col border-r border-stone-200 bg-surface/60 pt-6 pr-4 pb-[max(1.5rem,var(--safe-bottom))] pl-[calc(1rem+var(--safe-left))] md:flex lg:w-[calc(16rem+var(--safe-left))]">
      {/* 44px band at the top, matching each page's first row (back button / title). */}
      <div className="flex h-11 items-center gap-2.5 px-2">
        <img src={`${import.meta.env.BASE_URL}logo.png`} alt="" className="size-8 rounded-lg" />
        <span className="font-display text-lg font-semibold text-stone-900">CrossPoint Sync</span>
      </div>
      <nav className="mt-8 space-y-1">
        {nav.map((n) => (
          <a
            key={n.href}
            href={n.href}
            className={`flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-semibold transition ${
              n.active(route) ? 'bg-brand-50 text-brand-700' : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'
            }`}
          >
            <n.icon className="size-5" strokeWidth={1.75} />
            {n.label}
          </a>
        ))}
      </nav>
      {session && <div className="mt-auto border-t border-stone-200 pt-4">
        <a
          href="#/settings"
          className={`flex items-center gap-3 rounded-lg px-3 py-2 transition ${
            route === 'settings' ? 'bg-brand-50 text-brand-700' : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900'
          }`}
        >
          <SettingsIcon className="size-5 shrink-0" strokeWidth={1.75} />
          <span className="min-w-0">
            <span className="block text-sm font-semibold">Settings</span>
            <span className="block truncate font-mono text-xs text-stone-500">
              {session.username} · {new URL(session.server).host}
            </span>
          </span>
        </a>
      </div>}
    </aside>
  )
}

// Files opened in the app go to the Send queue. A single new EPUB also opens in
// the reader, over Send, so it can be read now or sent after.
function useIncomingFiles(onRead) {
  const read = useRef(onRead)
  read.current = onRead
  useEffect(() => {
    if (!isApp) return
    let lastError
    const report = error => {
      const detail = String(error)
      if (detail === lastError) return
      lastError = detail
      notify({ error: true, title: "Couldn't import files", detail })
    }
    const stop = watchImports(entries => {
      const to = importRoute(entries)
      if (location.hash !== `${to}/edit`) location.hash = to // an open sleep-screen editor stays open
      const epub = newEpub(entries)
      if (epub) readImport(epub).then(file => read.current({ id: epub.id, file }), report)
    }, report)
    let live = true, unlisten
    listen('import-error', event => report(event.payload)).then(fn => { if (live) unlisten = fn; else fn() }).catch(report)
    return () => { live = false; stop(); unlisten?.() }
  }, [])
}

function IncomingReader({ reading, session, onClose }) {
  if (!reading) return null
  return <ReaderSheet key={reading.id} session={session} file={reading.file} onClose={onClose}
    onOpen={session ? book => keepBook(reading.file, book).catch(() => {}) : undefined} />
}

// In the app CrossPaper opens from the Library; the web has it in the navigation.
function Paper({ session }) {
  return (
    <div className="px-4 pt-6 pb-4 md:px-8 md:pt-6 lg:px-12">
      {isApp && <BackBar back="#/" label="Library" />}
      <CrossPaper session={session} />
    </div>
  )
}

function Home({ session, onSession, onLogout, theme }) {
  const [reading, setReading] = useState(null)
  useIncomingFiles(setReading)
  const includeCrossPaper = useIncludeCrossPaperInFinishedBooks(session)
  useEffect(() => {
    if (!api.crossPaperCounts) return
    syncCrossPaperFinishedPreference(session, api.crossPaperCounts).catch(() => {})
  }, [session])
  useEffect(() => {
    if (!isApp) return
    let live = true, stop
    const receive = urls => { if (live) for (const url of urls ?? []) { const route = widgetRoute(url); if (route) location.hash = route } }
    onOpenUrl(receive).then(fn => { if (live) stop = fn; else fn() }).catch(() => {})
    getCurrent().then(receive).catch(() => {})
    return () => { live = false; stop?.() }
  }, [])
  useEffect(() => { syncShortcutsCache(session) }, [session])
  const [parts, from] = useHash()
  // Offline: api.js serves the last saved copy and says so; the pages show a note until the network is back.
  const [isOffline, setOffline] = useState(false)
  useEffect(() => {
    const on = () => setOffline(true)
    const off = () => setOffline(false)
    offline.addEventListener('offline', on)
    offline.addEventListener('online', off)
    return () => {
      offline.removeEventListener('offline', on)
      offline.removeEventListener('online', off)
    }
  }, [])
  const [route, id] = parts
  // Start from the saved copies so launch paints the library at once, then refresh.
  const [books, error, reloadBooks, booksLoading, , updateBooks] = useLoad(() => api.books(session), [session], undefined, () => cached.books(session))
  const shownBooks = usePhoneCovers(books)
  const [summary, , reloadSummary] = useLoad(() => api.summary(session), [session], undefined, () => cached.summary(session))
  const [goals, , reloadGoals] = useLoad(() => api.readingGoals(session), [session], undefined, () => cached.readingGoals(session))
  useEffect(() => {
    const refresh = () => reloadGoals()
    window.addEventListener('crosspoint-goals-changed', refresh)
    return () => window.removeEventListener('crosspoint-goals-changed', refresh)
  })
  const [activity, activityError, reloadActivity, activityLoading, activityUpdatedAt] = useLoad(
    () => api.activity(session), [session], undefined, () => cached.activity(session),
    { retries: 2, reportRefreshErrors: true, initialUpdatedAt: () => cached.activityUpdatedAt(session) }
  )
  // The server is still finding page counts: ask again after every answer, failed ones included,
  // until it's done. A set of searches can take half a minute, so give up only after a minute
  // without progress. A refresh after giving up (tab switch, Retry) starts a new minute.
  const counting = useRef({ last: null, stuck: 0, stopped: false })
  useEffect(() => {
    if (activityLoading) return
    const pending = activity?.page_counts_pending ?? 0
    const c = counting.current
    if (c.stopped) c.stuck = 0
    else c.stuck = c.last !== null && pending >= c.last ? c.stuck + 1 : 0
    c.last = pending || null
    c.stopped = !pending || c.stuck >= 20
    if (c.stopped) return
    const timer = setTimeout(reloadActivity, 3000)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activity, activityLoading])
  useEffect(() => {
    updateWidget({ session, books, summary, activity, goals })
  }, [session, books, summary, activity, goals, includeCrossPaper])
  useEffect(() => {
    const now = new Date(), midnight = new Date(now)
    midnight.setHours(24, 0, 0, 0)
    const timer = setTimeout(() => { reloadSummary(); reloadActivity(); reloadGoals() }, midnight - now + 100)
    return () => clearTimeout(timer)
  })

  useEffect(() => {
    if (error?.status === 401 || activityError?.status === 401) onLogout()
  }, [error, activityError, onLogout])
  useEffect(() => {
    const on = () => {
      if (document.visibilityState === 'visible') {
        reloadBooks()
        reloadSummary()
        reloadActivity()
        reloadGoals()
      }
    }
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  })

  // Native pull-to-refresh (iOS refresh control, Android SwipeRefreshLayout): reload
  // everything, then let the spinner go once the books are back.
  const [pulling, setPulling] = useState(false)
  const sawLoading = useRef(false)
  useEffect(() => {
    const on = () => {
      sawLoading.current = false
      setPulling(true)
      reloadBooks()
      reloadSummary()
      reloadActivity()
      reloadGoals()
    }
    addEventListener('crosspoint-refresh', on)
    return () => removeEventListener('crosspoint-refresh', on)
  })
  useEffect(() => {
    if (!isApp) return
    const retry = () => import('./epub/position.js').then(({ retryPositions }) => retryPositions(session)).catch(() => {})
    retry()
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [session])
  useEffect(() => {
    const onSaved = ({ detail: position }) => {
      if (position.server !== session.server || position.username !== session.username) return
      const book = books?.find((item) => item.document === position.document)
      if (!book || (book.status === 'reading' && position.percentage >= 0.98) ||
          (book.status === 'paused' && position.percentage !== book.device_percentage && position.percentage !== book.percentage)) return reloadBooks()
      updateBooks((current) => current ? applySavedPosition(current, position, true) : current)
    }
    window.addEventListener('crosspoint-position-saved', onSaved)
    return () => window.removeEventListener('crosspoint-position-saved', onSaved)
  })
  useEffect(() => {
    const onSaved = ({ detail }) => {
      if (detail.server !== session.server || detail.username !== session.username) return
      reloadSummary()
      reloadActivity()
      reloadGoals()
    }
    window.addEventListener('crosspoint-reading-time-saved', onSaved)
    return () => window.removeEventListener('crosspoint-reading-time-saved', onSaved)
  })
  // Settings > Show books without metadata changes which books the list keeps.
  useEffect(() => {
    addEventListener('crosspoint-books-filter', reloadBooks)
    return () => removeEventListener('crosspoint-books-filter', reloadBooks)
  })
  useEffect(() => {
    if (!pulling) return
    if (booksLoading) sawLoading.current = true
    else if (sawLoading.current) setPulling(false)
  }, [pulling, booksLoading])
  useEffect(() => {
    if (!pulling) return endRefresh()
    const t = setTimeout(() => setPulling(false), 15000) // never leave it spinning
    return () => clearTimeout(t)
  }, [pulling])

  let page
  if (route === 'settings' && id === 'licenses') page = <FontLicenses />
  else if (route === 'settings') page = id && !SETTINGS_PAGES.includes(id) ? <Matches key={id} session={session} id={id} /> : <Settings session={session} theme={theme} onSession={onSession} onLogout={onLogout} page={id} focusGoals={id === 'goals'} />
  // One component for both, so the connection to the reader survives moving between them.
  else if ((route === 'reader' || route === 'send') && isApp) page = <Send view={route} tab={id ?? ''} editing={parts[2] === 'edit'} session={session} />
  // #/browse/crosspaper: links shared with older versions.
  else if (route === 'crosspaper' || (route === 'browse' && id === 'crosspaper')) page = <Paper session={session} />
  else if (route === 'browse' && isApp) page = <Browse parts={parts} session={session} />
  else if (error) page = <ErrorNote error={error} />
  else if (!books) page = <PageSkeleton route={route} />
  else if (route === 'clippings') page = <Clippings session={session} books={shownBooks} />
  else if (route === 'stats') page = (
    <Stats session={session} tab={id} summary={summary} activity={activity} books={shownBooks} goals={goals}
      activityError={activityError} activityLoading={activityLoading} activityUpdatedAt={activityUpdatedAt} onRetryActivity={reloadActivity} />
  )
  else if (route === 'book') page = (
      <Book
        session={session}
        id={id}
        book={shownBooks.find((b) => b.document === id)}
        books={shownBooks}
        back={backTo(from)}
        activity={activity?.books.find((b) => b.document === id)}
        onChange={() => {
          reloadBooks()
          reloadActivity()
          reloadGoals()
        }}
      />
    )
  else if (route === 'library' && (STATUS.some((s) => s.id === id) || (isApp && id === 'phone'))) page = <Library key={id} session={session} books={shownBooks} activity={activity} tab={id} onChange={reloadBooks} />
  else page = <Library session={session} books={shownBooks} activity={activity} onChange={reloadBooks} />

  return (
    <div className="app-layout min-h-screen-safe md:flex md:pl-60 lg:pl-64">
      <Sidebar route={route} session={session} />
      <main className="app-main relative mx-auto w-full min-w-0 max-w-xl pb-16 md:max-w-6xl md:pb-10">
        {/* Settings opens from the Library only; sub-screens have a back link instead. */}
        {parts.length < 2 && NAV[0].active(route) && <SettingsLink />}
        {/* The catalogs show nothing from the library, and have their own loading sign. */}
        <RefreshPill active={booksLoading && !!books && !pulling && route !== 'browse'} />
        <Toaster />
        <OfflineContext.Provider value={isOffline}>{page}</OfflineContext.Provider>
        {/* A copy kept with the book it opened as lets that book's page find it again. */}
        <IncomingReader reading={reading} session={session} onClose={() => setReading(null)} />
      </main>
      <TabBar route={route} />
    </div>
  )
}

function Guest({ theme, onSignIn }) {
  const [reading, setReading] = useState(null)
  useIncomingFiles(setReading)
  const [parts] = useHash()
  const [route, id] = parts
  const page = route === 'reader' || route === 'send' ? <Send view={route} tab={id ?? ''} editing={parts[2] === 'edit'} />
    : route === 'crosspaper' || id === 'crosspaper' ? <Paper />
    : route === 'settings' ? (id === 'licenses' ? <FontLicenses /> : <Settings theme={theme} onSignIn={onSignIn} page={id} />)
    : <Browse parts={route === 'browse' ? parts : ['browse']} />
  return (
    <LoadCacheProvider>
      <div className="app-layout min-h-screen-safe md:flex md:pl-60 lg:pl-64">
        <Sidebar route={route} nav={GUEST_NAV} />
        <main className="app-main relative mx-auto w-full min-w-0 max-w-xl pb-16 md:max-w-6xl md:pb-10">
          <Toaster />
          {page}
          <IncomingReader reading={reading} onClose={() => setReading(null)} />
        </main>
        <TabBar route={route} nav={GUEST_NAV} />
      </div>
    </LoadCacheProvider>
  )
}

export default function App() {
  const theme = useTheme()
  const [session, setSession] = useState(loadSession)
  const [guest, setGuest] = useState(() => !session && loadGuest())
  const [signOut, setSignOut] = useState(() => session ? null : { error: null })
  const sessionGeneration = useRef(0)
  const generation = sessionGeneration.current
  async function handleLogout() {
    if (generation !== sessionGeneration.current) return
    sessionGeneration.current++
    setSignOut({ error: null })
    try {
      await logout()
      setSession(null)
      setSignOut(null)
    } catch (error) {
      setSignOut({ error: error.message || 'Please try again.' })
    }
  }
  useEffect(() => {
    if (!session) handleLogout()
    // Later sign-outs already await removal in handleLogout.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (!session) clearWidget()
  }, [session])
  // Only Home has something to reload. Elsewhere, let the spinner go at once, also one from a pull that ended in a sign-out.
  const home = !!session && !signOut
  useEffect(() => {
    if (home) return
    endRefresh()
    addEventListener('crosspoint-refresh', endRefresh)
    return () => removeEventListener('crosspoint-refresh', endRefresh)
  }, [home])
  if (signOut) return (
    <main className="mx-auto flex min-h-dvh max-w-md items-center px-6">
      <div className="w-full space-y-4 text-center">
        {signOut.error ? <>
          <p role="alert" className="text-sm text-red-600">Couldn’t finish signing out. {signOut.error}</p>
          <p className="text-sm text-stone-500">Retry to clear saved Shortcuts data and finish signing out.</p>
          <button type="button" onClick={handleLogout} className="h-12 w-full rounded-2xl bg-brand-600 text-sm font-semibold text-white">Retry sign out</button>
        </> : <p role="status" className="flex items-center justify-center gap-2 text-sm text-stone-600"><Loader2 className="size-4 animate-spin" /> Signing out…</p>}
      </div>
    </main>
  )
  if (!session && guest) return <Guest theme={theme} onSignIn={() => {
    saveGuest(false)
    setGuest(false)
  }} />
  if (!session) return <Login onLogin={(s) => {
    if (generation !== sessionGeneration.current) return
    sessionGeneration.current++
    saveGuest(false)
    window.scrollTo(0, 0)
    setSession(s)
  }} onSkip={isApp ? () => {
    saveGuest(true)
    location.hash = '#/browse'
    setGuest(true)
  } : undefined} />
  return (
    <LoadCacheProvider key={JSON.stringify([session.server, session.username])}>
      <Home
        session={session}
        theme={theme}
        onSession={(s) => {
          if (generation !== sessionGeneration.current) return
          saveSession(s)
          sessionGeneration.current++
          setSession(s)
        }}
        onLogout={handleLogout}
      />
    </LoadCacheProvider>
  )
}
