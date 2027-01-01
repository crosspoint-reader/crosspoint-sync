import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, BookOpen, ChevronLeft, CircleAlert, CircleCheck, CircleX, CloudOff, Copy, Loader2, Pause, Plus, Search, Share, Share2, X } from 'lucide-react'
import { api, isApp } from './api.js'
import { lostConnection, plainError } from './connection.js'
import { coverBlob } from './coverCache.js'
import { t, locale, translateError } from './i18n.js'
import { android } from './navIcons.js'
import { isIosApp } from './shareCard.js'
import { hidePage } from './theme.js'
import { useNativeBack, useNativeButton, useNativeSearch, useSheet } from './tabbar.js'
import { plainText, useNativeSheet } from './nativeSheet.js'

// Pins the page while any sheet is open: focusing a field in a sheet would otherwise scroll the page behind it.
let pinnedSheets = 0
let pinnedY = 0
function usePinnedPage() {
  useEffect(() => {
    if (pinnedSheets++ === 0) {
      pinnedY = window.scrollY
      Object.assign(document.body.style, { position: 'fixed', top: `-${pinnedY}px`, left: '0', right: '0' })
    }
    return () => {
      if (--pinnedSheets === 0) {
        Object.assign(document.body.style, { position: '', top: '', left: '', right: '' })
        window.scrollTo(0, pinnedY)
      }
    }
  }, [])
}

// onBack: shows a back arrow before the title, for a sheet with a second page.
export function Sheet({ title, onClose, onBack, children }) {
  usePinnedPage()
  useSheet()
  const dialogRef = useRef(null)
  const previousFocus = useRef(document.activeElement)
  const [visible, setVisible] = useState(null)
  const [keyboard, setKeyboard] = useState(false)
  useEffect(() => {
    // iOS lays the keyboard over the page instead of resizing it, so fit the sheet into what stays visible.
    const vv = window.visualViewport
    if (!vv) return
    const update = () => {
      const covered = window.innerHeight - vv.height - vv.offsetTop
      setVisible(covered > 1 ? { top: vv.offsetTop, bottom: covered } : null)
      setKeyboard(window.innerHeight - vv.height > 150)
    }
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
    }
  }, [])
  // With the keyboard up, iOS shows the page around the keyboard's floating bar, below where fixed elements
  // are drawn. Hiding the page there leaves the plain background, the sheet's own colour.
  useEffect(() => {
    if (!keyboard) return
    hidePage(true)
    return () => hidePage(false)
  }, [keyboard])
  useEffect(() => {
    const dialog = dialogRef.current
    const isTopmost = () => [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].at(-1) === dialog
    const focusable = () => [...dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]')].filter((el) =>
      el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[hidden], [inert]') &&
      getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden'
    )
    const keepFocus = () => {
      if (isTopmost() && !dialog.contains(document.activeElement)) (focusable()[0] ?? dialog).focus()
    }
    const trapTab = (e) => {
      if (e.key !== 'Tab' || !isTopmost()) return
      const controls = focusable()
      const first = controls[0] ?? dialog
      const last = controls.at(-1) ?? dialog
      if (!controls.includes(document.activeElement) || document.activeElement === (e.shiftKey ? first : last)) {
        e.preventDefault()
        const target = e.shiftKey ? last : first
        target.focus()
      }
    }
    // Keep an input's autoFocus; otherwise start on the non-destructive Close button.
    keepFocus()
    document.addEventListener('focusin', keepFocus)
    document.addEventListener('keydown', trapTab)
    return () => {
      document.removeEventListener('focusin', keepFocus)
      document.removeEventListener('keydown', trapTab)
      if (previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true })
    }
  }, [])
  return (
    <div className="sheet-layer fixed inset-0 z-40 flex items-end justify-center pr-[var(--safe-right)] pl-[var(--safe-left)] md:items-center" style={visible ?? undefined}>
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} style={{
          ...(visible && { maxHeight: 'calc(100% - var(--safe-top) - 0.75rem)' }),
          // Over the keyboard the last row sits close to its bar; the home-indicator inset is hidden anyway.
          ...(keyboard && { paddingBottom: '0.25rem' }),
        }} className="relative max-h-[88dvh] w-full overflow-y-auto overscroll-contain rounded-t-[28px] bg-stone-50 [clip-path:inset(0_round_28px_28px_0_0)] p-5 pb-[max(1.25rem,var(--safe-bottom))] md:max-w-lg md:rounded-[28px] md:[clip-path:inset(0_round_28px)] md:p-6">
        <div className="mx-auto mb-4 h-1.5 w-10 rounded-full bg-stone-300 md:hidden" />
        <button onClick={onClose} className="absolute top-3 right-3 grid size-10 place-items-center rounded-full text-stone-500 active:bg-stone-200" aria-label={t('common.close')}>
          <X className="size-5" />
        </button>
        <div className="flex items-center pr-10">
          {onBack && <button type="button" onClick={onBack} aria-label={t('common.back')} className="-my-2 -ml-2.5 grid size-10 place-items-center rounded-full text-brand-600 active:bg-stone-200"><ChevronLeft className="size-6" /></button>}
          <h2 className="font-display text-xl font-semibold text-stone-900">{title}</h2>
        </div>
        {children}
      </div>
    </div>
  )
}

// Only phones and tablets vibrate.
export const haptic = (fn) => (isIosApp() || android) && fn().catch(() => {})

/** True when the text reached the clipboard. */
export async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

/** Copy text to the clipboard and say so. */
export async function copyText(text, title) {
  if (await writeClipboard(text)) notify({ title })
  else notify({ error: true, title: t('ui.copyFailed.title'), detail: t('ui.copyFailed.detail') })
}

// A dropdown under its button, by default in the top bar (place moves it); the backdrop closes it. Each entry: { id, title, Icon, run, badge?, destructive? }.
export function MenuList({ entries, onClose, width = 'w-64', place = 'native-menu top-12' }) {
  return (
    <>
      <button type="button" aria-label={t('ui.closeMenu')} className="fixed inset-0 z-30" onClick={onClose} />
      <div role="menu" className={`${place} absolute right-0 z-30 ${width} divide-y divide-stone-100 overflow-hidden rounded-xl bg-surface shadow-lg ring-1 ring-stone-950/10`}>
        {entries.map(({ id, title, Icon, badge, destructive, run }) => (
          <button
            key={id}
            type="button"
            role="menuitem"
            onClick={() => {
              onClose()
              run()
            }}
            className={`flex w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium active:bg-stone-50 md:hover:bg-stone-50 ${destructive ? 'text-red-600' : 'text-stone-800'}`}
          >
            <Icon className={`size-4 ${destructive ? '' : 'text-stone-400'}`} /> {title}
            {badge && <span className="ml-auto rounded-full bg-brand-50 px-2 py-0.5 text-[0.65rem] font-semibold text-brand-700">{badge}</span>}
          </button>
        ))}
      </div>
    </>
  )
}

/** A new recovery token, shown until the user confirms they saved it. */
export function SaveRecoveryToken({ token, onDone }) {
  const [saved, setSaved] = useState(false)
  // Shown in the dialog: the sign-in screen has no toasts.
  const [copied, setCopied] = useState(null)
  const intro = t('ui.recoveryToken.intro')
  const native = useNativeSheet(useId(), {
    title: t('ui.recoveryToken.title'),
    dismissible: false,
    rows: [
      { id: 'text', kind: 'text', label: intro },
      { id: 'token', kind: 'text', label: token, copyValue: token },
      { id: 'saved', kind: 'toggle', label: t('ui.recoveryToken.saved'), on: saved },
      { id: 'done', kind: 'submit', label: t('common.done'), disabled: !saved },
    ],
  }, {
    onField: (id, v) => id === 'saved' && setSaved(v === 'true'),
    onSubmit: () => saved && onDone(),
  })
  if (native) return null
  return (
    <Sheet title={t('ui.recoveryToken.title')} onClose={() => { if (saved) onDone() }}>
      <p className="mt-3 text-sm/6 text-stone-600">{intro}</p>
      <div className="mt-3 flex items-center gap-1 rounded-xl bg-stone-100 py-1 pr-1 pl-3">
        <code className="min-w-0 flex-1 select-all break-all font-mono text-xs text-stone-800">{token}</code>
        <button type="button" aria-label={t('common.copy')} onClick={async () => setCopied(await writeClipboard(token))} className="flex size-9 shrink-0 items-center justify-center rounded-lg text-stone-600 active:bg-stone-200">
          <Copy className="size-4" />
        </button>
      </div>
      <p role="status" className={`mt-2 min-h-5 text-xs ${copied === false ? 'text-red-700' : 'text-stone-500'}`}>
        {copied === true ? t('ui.recoveryToken.copied') : copied === false ? t('ui.recoveryToken.copyFailed') : ''}
      </p>
      <label className="mt-2 flex items-center gap-3 text-sm text-stone-700">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="size-5 accent-brand-500" />
        {t('ui.recoveryToken.saved')}
      </label>
      <button type="button" disabled={!saved} onClick={onDone} className="mt-5 h-12 w-full rounded-xl bg-brand-500 text-base font-semibold text-white active:bg-brand-600 disabled:opacity-60">
        {t('common.done')}
      </button>
    </Sheet>
  )
}

// Async confirmations and text entry must work in native WebViews too.
// `rows` (with onRow, onField) replace children that hold a control in the native sheet.
// check: on iPhone, save with a check at the top; the X there cancels.
export function ActionSheet({ title, children, rows, onRow, onField, check = false, actionLabel, pendingLabel, onConfirm, onClose, inputLabel, initialValue = '', isValid = () => true, danger = false }) {
  const [value, setValue] = useState(initialValue)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const pending = useRef(false)
  const valid = (!inputLabel || !!value.trim()) && isValid(value.trim())
  const close = () => { if (pending.current) return false; onClose() }

  async function confirm() {
    if (pending.current || !valid) return
    pending.current = true
    setBusy(true)
    setError(null)
    try {
      await onConfirm(value.trim())
      onClose()
    } catch (e) {
      setError(translateError(e?.message || String(e)))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  // Text with a control in it (a checkbox, a link) and no rows stays a web sheet.
  const text = rows ? '' : plainText(children)
  const native = useNativeSheet(useId(), text !== null && {
    title,
    dismissible: !busy,
    rows: [
      ...(rows ?? []),
      text && { id: 'text', kind: 'text', label: text },
      inputLabel && { id: 'value', kind: 'textfield', label: inputLabel, value, disabled: busy, keyboard: 'plain', focus: true },
      error && { id: 'error', kind: 'text', label: error, destructive: true },
      { id: 'submit', kind: 'submit', ...(check && { check }), label: busy ? pendingLabel : actionLabel, destructive: danger, disabled: busy || !valid },
      !check && { id: 'cancel', label: t('common.cancel'), button: true, disabled: busy },
    ].filter(Boolean),
  }, {
    onField: (id, v) => id === 'value' ? setValue(v) : onField?.(id, v),
    onSubmit: confirm,
    onRow: (id) => id === 'cancel' ? close() : onRow?.(id),
    onDismiss: close,
  })
  if (native && text !== null) return null

  function submit(e) {
    e.preventDefault()
    confirm()
  }

  return (
    <Sheet title={title} onClose={close}>
      <form onSubmit={submit}>
        {children && <p className="mt-3 text-sm/6 text-stone-600">{children}</p>}
        {inputLabel && (
          <label className="mt-3 block text-sm font-medium text-stone-600">
            {inputLabel}
            <input autoFocus value={value} onChange={(e) => setValue(e.target.value)} disabled={busy} autoCapitalize="none" autoCorrect="off" spellCheck={false} className="mt-2 h-12 w-full rounded-xl bg-surface px-3 text-base text-stone-900 ring-1 ring-stone-950/10 outline-none focus:ring-2 focus:ring-brand-500/60 disabled:opacity-60" />
          </label>
        )}
        {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
        <div className="mt-5 grid gap-2">
          <button type="submit" disabled={busy || !valid} className={`h-12 rounded-xl text-base font-semibold text-white disabled:opacity-60 ${danger ? 'bg-red-600 active:bg-red-700' : 'bg-brand-500 active:bg-brand-600'}`}>
            {busy ? pendingLabel : actionLabel}
          </button>
          <button type="button" disabled={busy} onClick={close} className="h-12 rounded-xl bg-surface text-base font-semibold text-stone-700 ring-1 ring-stone-950/10 active:bg-stone-100 disabled:opacity-60">
            {t('common.cancel')}
          </button>
        </div>
      </form>
    </Sheet>
  )
}

export const STATUS = [
  { id: 'reading', label: t('status.reading'), icon: BookOpen, sfSymbol: 'book' },
  { id: 'paused', label: t('status.paused'), icon: Pause, sfSymbol: 'pause' },
  { id: 'finished', label: t('status.finished'), icon: CircleCheck, sfSymbol: 'checkmark.circle' },
  { id: 'dnf', label: t('status.dnf'), icon: CircleX, sfSymbol: 'xmark.circle' },
]
// What you are not reading now: the Library's shelves.
export const SHELVES = STATUS.filter((s) => s.id !== 'reading')

// Small line above a page title.
export function Eyebrow({ children, className = '' }) {
  return <p className={`text-sm font-medium text-stone-500 ${className}`}>{children}</p>
}

// The back link at the top of a sub-page (a system button on iPhone). back: a hash, or 'history'.
export function BackBar({ back, label }) {
  // Same 44px row as the account avatar so they line up (see Book.jsx).
  useNativeBack(back === 'history' ? () => history.back() : back)
  return (
    <div className="back-bar mb-6 flex h-11 items-center pr-12 md:mb-0 md:pr-0">
      <a
        href={back}
        onClick={(e) => {
          if (back === 'history') {
            e.preventDefault()
            history.back()
          }
        }}
        className="native-hide -ml-2 flex h-11 items-center gap-1.5 rounded-full pr-4 pl-2 text-lg font-semibold text-brand-600 transition active:bg-stone-200/70 md:hover:bg-stone-100"
      >
        <ArrowLeft className="size-6" strokeWidth={2} /> {label}
      </a>
    </div>
  )
}

// A segmented control's track and its segments, for tabs and for choices.
export const segments = 'flex gap-1 overflow-x-auto rounded-full bg-stone-200/70 p-1 [scrollbar-width:none]'
export const segment = (on) =>
  `flex h-10 min-w-0 flex-auto shrink-0 items-center justify-center gap-1.5 rounded-full px-3 text-sm whitespace-nowrap transition ${on ? 'bg-raised font-semibold text-stone-900' : 'font-medium text-stone-600'}`

// Round earlier / later arrows, as on Stats and Year in books.
export const arrowButton = 'grid size-9 place-items-center rounded-full text-stone-600 active:bg-stone-100 md:hover:bg-stone-100 disabled:opacity-30'

export function Card({ className = '', children, ...props }) {
  return (
    <div {...props} className={`rounded-xl bg-surface ${className}`}>
      {children}
    </div>
  )
}

export function ProgressBar({ value, className = '' }) {
  return (
    <div className={`h-1.5 overflow-hidden rounded-full bg-stone-200 ${className}`}>
      <div className="h-full rounded-full bg-brand-500" style={{ width: `${Math.round(value * 100)}%` }} />
    </div>
  )
}

// Whether the element has come near the screen (stays true once it has).
function useNear() {
  const ref = useRef(null)
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (near || !ref.current) return
    const io = new IntersectionObserver(([e]) => e.isIntersecting && setNear(true), { rootMargin: '400px' })
    io.observe(ref.current)
    return () => io.disconnect()
  }, [near])
  return [ref, near]
}

// Server-resolved cover (cached server-side). Falls back to an e-ink "title page".
// moves: from the Library to the book's page this cover moves between its two places (see useHash).
export function Cover({ session, book, small = false, tiny = false, moves = false, className = '' }) {
  // Follows the book prop: one Cover can be handed another book (the library's
  // first paint is the offline copy) or a corrected cover_url.
  const [looked, setLooked] = useState(null) // { document, url } from a cover lookup
  const [broken, setBroken] = useState(null) // the url that failed to load
  // A long library would otherwise look up every missing cover at once.
  const [ref, near] = useNear()
  useEffect(() => {
    if (book.cover_url || !book.title || !near) return
    let live = true
    api.cover(session, book.document).then(async (r) => {
      // The title page stays until the image is ready, so the cover is never blank.
      if (r.url) await Object.assign(new Image(), { src: r.url }).decode?.().catch(() => {})
      if (live) setLooked({ document: book.document, url: r.url })
    }).catch(() => {})
    return () => {
      live = false
    }
  }, [session, book.document, book.cover_url, book.title, near])
  const url = book.cover_url || (looked?.document === book.document ? looked.url : null)

  // Populate the shared cache only for visible native-app covers. The widget
  // can then use these bytes even though it downloads through a different client.
  useEffect(() => {
    if (isApp && near && url) coverBlob(url).catch(() => {})
  }, [near, url])

  const frame = `relative aspect-[2/3] shrink-0 overflow-hidden rounded-md shadow-sm ring-1 ring-stone-950/10 ${className}`
  const style = moves ? { viewTransitionName: `cover-${book.document}` } : undefined
  if (url && url !== broken) {
    return <img ref={ref} style={style} src={url} alt="" loading="lazy" onError={() => setBroken(url)} className={`${frame} object-cover`} />
  }
  return (
    <div ref={ref} style={style} className={`${frame} flex flex-col justify-between bg-cover ${tiny ? 'p-1' : small ? 'p-1 md:p-2.5' : 'p-2.5'}`}>
      <div className="paper-grain absolute inset-0 opacity-[0.06]" />
      <p className={`relative line-clamp-5 font-serif font-semibold break-words hyphens-auto text-stone-800 ${tiny ? 'text-[0.45rem]/tight' : small ? 'text-[0.45rem]/tight md:text-sm/tight' : 'text-sm/tight'}`}>
        {book.title || book.filename || t('ui.untitled')}
      </p>
      <p className={`relative line-clamp-2 text-stone-500 ${tiny ? 'text-[0.35rem]/tight' : small ? 'text-[0.35rem]/tight md:text-[0.65rem]/tight' : 'text-[0.65rem]/tight'}`}>{book.author}</p>
    </div>
  )
}

const seen = new Set() // Covers shown before; they do not fade in again.
// Shows the covers of books together once they are loaded. Until then a light glides over what lies behind them.
export function FadeIn({ books, className, children }) {
  const key = books.map((b) => b.cover_url || b.document).join('\n')
  const ref = useRef(null)
  const [, redraw] = useState(null)
  useEffect(() => {
    if (!key || seen.has(key)) return
    let live = true
    const loading = [...ref.current.querySelectorAll('img')].filter((img) => !img.complete)
    Promise.all(loading.map((img) => new Promise((done) => { img.addEventListener('load', done); img.addEventListener('error', done) }))).then(() => {
      if (!live) return
      seen.add(key)
      redraw(key)
    })
    return () => { live = false }
  }, [key])
  return <>
    {!seen.has(key) && <span aria-hidden="true" className="shimmer absolute inset-0 overflow-hidden rounded-[inherit]" />}
    <span ref={ref} className={`block transition-opacity duration-300 motion-reduce:transition-none ${seen.has(key) ? '' : 'opacity-0'} ${className}`}>{children}</span>
  </>
}

// The app icon's glowing mark with its left page turning over the spine: the app's loader.
export function LogoLoader({ className = 'size-10' }) {
  return (
    <svg viewBox="98 59 316 392" role="img" aria-label={t('ui.loading')} className={`cp-loader overflow-visible ${className}`}>
      <radialGradient id="cp-glow">
        <stop stopColor="var(--loader-glow)" stopOpacity="0.6" />
        <stop offset="0.5" stopColor="var(--loader-glow)" stopOpacity="0.2" />
        <stop offset="1" stopColor="var(--loader-glow)" stopOpacity="0" />
      </radialGradient>
      <path
        fill="var(--loader-book)"
        stroke="var(--loader-rim)"
        strokeWidth="8"
        d="M98 104.97A26 26 0 0 1 137.4 82.69L256 154L374.6 82.69A26 26 0 0 1 414 104.97L414 405.03A26 26 0 0 1 374.6 427.31L256 356L137.4 427.31A26 26 0 0 1 98 405.03Z"
      />
      <g className="cp-loader-mark" fill="var(--loader-page)">
        <circle cx="352" cy="343" r="130" fill="url(#cp-glow)" />
        <path d="M281 342.5L388 278L388 408Z" />
      </g>
      <g className="cp-loader-page" fill="var(--loader-page)">
        <circle cx="182" cy="212" r="160" fill="url(#cp-glow)" />
        <path d="M123 104L242 175L242 319L123 248Z" />
      </g>
    </svg>
  )
}

// Shown only after a moment, so a quick load doesn't flash the loader; its space is kept either way.
export function Spinner({ children }) {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const t = setTimeout(() => setShown(true), 300)
    return () => clearTimeout(t)
  }, [])
  return (
    <div className={`grid place-items-center gap-3 py-16 ${shown ? '' : 'invisible'}`}>
      <LogoLoader />
      {children && <p role="status" className="text-sm text-stone-500">{children}</p>}
    </div>
  )
}

// After "Couldn't load …": the server's own words. A lost connection has none worth showing.
export const reason = (error) => error.unreachable ? '' : ` (${translateError(error.message)})`

export { lostConnection, plainError }

export const NOTHING_SAVED = t('ui.nothingSaved')

export function ErrorNote({ error }) {
  if (error.unreachable) return <ConnectionLine role="alert" className="my-12 justify-center">{NOTHING_SAVED}</ConnectionLine>
  return <p className="my-12 text-center text-sm text-stone-500">{translateError(error.message)}</p>
}

// Tiny fetch hook: [data, error, reload].
// Last result per `memo` key: revisiting a screen shows it instantly while it refreshes.
const LoadCache = createContext(null)

// Lives with the signed-in screen tree; signing out discards every screen cache.
export function LoadCacheProvider({ children }) {
  const [store] = useState(() => ({ cache: new Map(), listeners: new Map() }))
  return <LoadCache.Provider value={store}>{children}</LoadCache.Provider>
}

export function useLoad(fn, deps, memo, initial, { retries = 0, reportRefreshErrors = false, initialUpdatedAt } = {}) {
  const store = useContext(LoadCache)
  const remembered = store?.cache
  const activeScope = useRef({ memo, generation: 0 })
  if (activeScope.current.memo !== memo) activeScope.current = { memo, generation: activeScope.current.generation + 1 }
  const generation = activeScope.current.generation
  // `initial` (e.g. the saved offline copy) paints right away while fn() refreshes.
  const [state, setState] = useState(() => ({
    memo,
    data: (memo ? remembered?.get(memo) : null) ?? initial?.() ?? null,
    error: null,
    updatedAt: initialUpdatedAt?.() ?? null,
  }))
  const [loading, setLoading] = useState(true)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!memo || !store) return
    const listeners = store.listeners.get(memo) ?? new Set()
    const onChange = (data) => setState((current) => current.memo === memo ? { ...current, data } : current)
    listeners.add(onChange)
    store.listeners.set(memo, listeners)
    if (state.memo === memo && state.data != null && !remembered.has(memo)) remembered.set(memo, state.data)
    return () => {
      listeners.delete(onChange)
      if (!listeners.size) store.listeners.delete(memo)
    }
    // Subscribe once per cache key; load results and edits update the shared cache.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, memo])
  useEffect(() => {
    let live = true
    let timer
    setLoading(true)
    const load = async (attempt = 0) => {
      try {
        const data = await fn()
        if (!live) return
        if (memo) remembered?.set(memo, data)
        setState({ memo, data, error: null, updatedAt: Date.now() })
        setLoading(false)
      } catch (error) {
        if (!live) return
        // Opted-in screens retain saved data while making its stale state visible.
        setState((s) => {
          const data = s.memo === memo ? s.data : (memo ? remembered?.get(memo) : null) ?? null
          return { ...s, memo, data, error: data && !reportRefreshErrors ? null : error }
        })
        if (attempt < retries && error?.status !== 401) {
          timer = setTimeout(() => load(attempt + 1), 1000 * 2 ** attempt)
        } else {
          setLoading(false)
        }
      }
    }
    load()
    return () => {
      live = false
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, retries, reportRefreshErrors])
  const update = (change) => setState((current) => {
    if (activeScope.current.generation !== generation) return current
    const data = change(current.memo === memo ? current.data : (memo ? remembered?.get(memo) : null) ?? null)
    if (memo) remembered?.set(memo, data)
    return { ...current, memo, data }
  })
  const updateMemo = (key, change) => {
    const data = remembered?.get(key)
    if (data != null) {
      const next = change(data)
      remembered.set(key, next)
      for (const listener of store.listeners.get(key) ?? []) listener(next)
      return
    }
    setState((current) => {
      if (current.memo !== key || current.data == null) return current
      const next = change(current.data)
      remembered?.set(key, next)
      return { ...current, data: next }
    })
  }
  const shown = state.memo === memo ? state : { data: (memo ? remembered?.get(memo) : null) ?? null, error: null, updatedAt: null }
  return [shown.data, shown.error, () => setTick((t) => t + 1), loading, shown.updatedAt, update, updateMemo]
}

export function duration(seconds) {
  const minutes = Math.round(seconds / 60)
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return h ? (m ? t('ui.duration.hoursMinutes', { h, m }) : t('ui.duration.hours', { h })) : t('ui.duration.minutes', { m })
}

export function ago(unix) {
  const s = Date.now() / 1000 - unix
  if (s < 3600) return t('ui.ago.minutes', { count: Math.max(1, Math.round(s / 60)) })
  if (s < 86400) return t('ui.ago.hours', { count: Math.round(s / 3600) })
  if (s < 86400 * 30) return t('ui.ago.days', { count: Math.round(s / 86400) })
  return new Date(unix * 1000).toLocaleDateString(locale, { month: 'short', day: 'numeric', year: 'numeric' })
}

export const pct = (p) => t('ui.percent', { value: Math.round(p * 100) })

// App-wide confirmation toast: notify({ title, detail?, error? }) from anywhere;
// <Toaster /> in the shell shows the latest one above the tab bar.
const toasts = new EventTarget()
export function notify(toast) {
  toasts.dispatchEvent(new CustomEvent('toast', { detail: { id: Date.now() + Math.random(), ...toast, title: plainError(toast.title), detail: plainError(toast.detail) } }))
}

export const folderLabel = (folder) => (!folder || folder === '/' ? t('ui.sdCardRoot') : folder)

export function Toaster() {
  const [toast, setToast] = useState(null)
  useEffect(() => {
    const on = (e) => setToast(e.detail)
    toasts.addEventListener('toast', on)
    return () => toasts.removeEventListener('toast', on)
  }, [])
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), toast.error ? 7000 : 4000)
    return () => clearTimeout(t)
  }, [toast])
  if (!toast) return null
  const Icon = toast.error ? CircleAlert : CircleCheck
  return (
    <div className="toast-layer pointer-events-none fixed inset-x-0 bottom-[calc(5.5rem+var(--safe-bottom))] z-50 flex justify-center px-4 md:bottom-6 md:pl-60 lg:pl-64">
      <button
        key={toast.id}
        type="button"
        role="status"
        aria-live="polite"
        onClick={() => setToast(null)}
        className="toast-in pointer-events-auto flex w-full max-w-sm items-center gap-3 rounded-xl bg-surface px-4 py-3 text-left shadow-lg ring-1 ring-stone-950/10"
      >
        <span className={`grid size-9 shrink-0 place-items-center rounded-full ${toast.error ? 'bg-red-50 text-red-600' : 'bg-brand-50 text-brand-600'}`}>
          <Icon className="size-5" strokeWidth={2} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-stone-900">{toast.title}</span>
          {toast.detail && <span className="block truncate text-xs text-stone-500">{toast.detail}</span>}
        </span>
      </button>
    </div>
  )
}

// ---- Loading states ------------------------------------------------------------
// Placeholder shapes for a page that has nothing to show yet.
export function Bone({ className = '' }) {
  return <div className={`animate-pulse rounded-md bg-stone-200/80 ${className}`} />
}

function BookRowBones() {
  return (
    <div className="flex gap-4 px-4 py-3">
      <Bone className="aspect-[2/3] w-12 shrink-0" />
      <div className="flex-1 space-y-2 pt-1">
        <Bone className="h-4 w-3/4" />
        <Bone className="h-3 w-1/2" />
        <Bone className="mt-3 h-1.5 w-full rounded-full" />
      </div>
    </div>
  )
}

export function PageSkeleton({ route }) {
  return (
    <div className="px-4 pt-6 pb-4 md:px-8 lg:px-12" aria-busy="true" aria-label={t('ui.loading')}>
      <Bone className="h-3 w-24 md:hidden" />
      <Bone className="mt-3 h-8 w-48 md:mt-1.5" />
      {route === 'stats' ? (
        <>
          <div className="mt-8 grid grid-cols-2 gap-3 md:grid-cols-3">
            {Array.from({ length: 6 }, (_, i) => (
              <Bone key={i} className="h-16" />
            ))}
          </div>
          <Bone className="mt-4 h-44" />
          <Bone className="mt-4 h-32" />
        </>
      ) : (
        <>
          <Bone className="mt-6 h-16 md:w-96" />
          <div className="mt-6 flex gap-2">
            <Bone className="h-10 w-28 rounded-full" />
            <Bone className="h-10 w-28 rounded-full" />
            <Bone className="h-10 w-28 rounded-full" />
          </div>
          <Bone className="mt-6 h-40" />
          <div className="mt-4 divide-y divide-stone-100 rounded-xl bg-surface ring-1 ring-stone-950/5">
            <BookRowBones />
            <BookRowBones />
            <BookRowBones />
          </div>
        </>
      )}
    </div>
  )
}

// Whether the server can't be reached (no internet, or it is down) and the pages show their last saved copy; set by App.
export const OfflineContext = createContext(false)

// Under a page's title, where it can't cover the buttons at the top.
export function ConnectionLine({ role = 'status', className = 'mt-1', children }) {
  return (
    <div role={role} className={`flex items-center gap-1.5 text-sm text-stone-500 ${className}`}>
      <CloudOff aria-hidden="true" className="size-4 shrink-0" />
      {children}
    </div>
  )
}

// stale={false}: nothing on the page gets old. error: why the page has nothing to show.
export function OfflineNote({ className, stale = true, error }) {
  const offline = useContext(OfflineContext)
  if (error?.unreachable) return <ConnectionLine role="alert" className={className}>{NOTHING_SAVED}</ConnectionLine>
  return offline && <ConnectionLine className={className}>{stale ? t('ui.outOfDate') : t('ui.noServer')}</ConnectionLine>
}

// Background refresh: the turning-page mark, floating and centered at the
// top of the content so it never moves the page. Waits a beat so quick refreshes don't flicker.
export function RefreshPill({ active }) {
  const [show, setShow] = useState(false)
  useEffect(() => {
    if (!active) return setShow(false)
    const t = setTimeout(() => setShow(true), 350)
    return () => clearTimeout(t)
  }, [active])
  return (
    <div
      aria-hidden={!show}
      className={`pointer-events-none sticky top-[calc(var(--safe-top)+0.75rem)] z-30 flex h-0 justify-center transition duration-300 ${
        show ? 'translate-y-0 opacity-100' : '-translate-y-3 opacity-0'
      }`}
    >
      <LogoLoader className="size-8 shrink-0" />
    </div>
  )
}

// Tiny "via Hardcover" credit: top right of a card (which needs `relative`), or `inline` beside a heading.
// Links to the book on Hardcover when we know it, else Hardcover itself.
export function ViaHardcover({ slug, inline = false }) {
  const url = slug ? `https://hardcover.app/books/${slug}` : 'https://hardcover.app'
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      onClick={(e) => {
        if (!isApp) return
        e.preventDefault()
        import('@tauri-apps/plugin-opener').then(({ openUrl }) => openUrl(url))
      }}
      className={`${inline ? '' : 'absolute top-3 right-4 '}text-[0.65rem] font-medium text-stone-400 hover:text-stone-600`}
    >
      {t('ui.viaHardcover')}
    </a>
  )
}

// Adds something to the list above it. busy: it is being added.
export function AddButton({ busy, disabled = busy, onClick, children }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} className="mt-3 flex min-h-13 w-full items-center gap-3 rounded-xl bg-surface px-5 py-3 text-left text-base text-brand-600 active:bg-stone-100 disabled:opacity-50">
      <span className="flex-1">{children}</span>
      {busy ? <Loader2 className="size-4 motion-safe:animate-spin" /> : <Plus className="size-4" />}
    </button>
  )
}

// ---- Empty states ------------------------------------------------------------
// A little shelf: two tilted spines with the state's icon between them, a
// contextual note, a title, one line of help and the next useful action.
export function EmptyState({ icon: Icon, note, title, children, action, compact = false }) {
  if (compact) {
    return (
      <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
        {Icon && (
          <span className="grid size-10 place-items-center rounded-full bg-stone-100 text-stone-500">
            <Icon className="size-5" strokeWidth={1.75} />
          </span>
        )}
        <p className="text-base font-semibold text-stone-800">{title}</p>
        {children && <p className="max-w-xs text-sm/6 text-stone-500">{children}</p>}
        {action}
      </div>
    )
  }
  return (
    <div className="relative overflow-hidden rounded-xl bg-surface px-6 py-10 text-center ring-1 ring-stone-950/5">
      <div className="dot-field pointer-events-none absolute inset-0 text-stone-950/[0.06]" />
      <div className="relative">
        <div className="relative mx-auto h-24 w-36" aria-hidden="true">
          <span className="absolute bottom-0 left-4 h-20 w-7 -rotate-6 rounded-t-md bg-brand-200" />
          <span className="absolute bottom-0 left-11 h-16 w-6 -rotate-2 rounded-t-md bg-stone-200" />
          <span className="absolute right-5 bottom-0 h-[4.5rem] w-7 rotate-6 rounded-t-md bg-brand-300" />
          <span className="absolute inset-x-1 bottom-0 h-1.5 rounded-full bg-stone-300" />
          {Icon && (
            <span className="absolute top-3 left-1/2 grid size-12 -translate-x-1/2 place-items-center rounded-full bg-surface text-brand-600 shadow-sm ring-1 ring-stone-950/10">
              <Icon className="size-6" strokeWidth={1.75} />
            </span>
          )}
        </div>
        {note && <p className="mt-5 text-sm text-stone-500">{note}</p>}
        <p className={`${note ? 'mt-1' : 'mt-5'} font-display text-xl font-semibold text-stone-900`}>{title}</p>
        {children && <p className="mx-auto mt-2 max-w-sm text-sm/6 text-stone-500">{children}</p>}
        {action && <div className="mt-5 flex justify-center">{action}</div>}
      </div>
    </div>
  )
}

/** The pill button used as an empty state's action. */
export function EmptyAction({ href, onClick, children }) {
  const cls =
    'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-full bg-brand-500 px-4 py-2 text-center text-sm font-semibold text-white transition active:scale-[0.98] md:hover:bg-brand-600'
  return href ? (
    <a href={href} className={cls}>
      {children}
    </a>
  ) : (
    <button type="button" onClick={onClick} className={cls}>
      {children}
    </button>
  )
}

// The platform's own share glyph: the box-and-arrow on Apple devices (iPadOS reports
// itself as a Mac), the three connected dots elsewhere (Android's).
export const apple = /iphone|ipad|ipod|macintosh/i.test(navigator.userAgent)
// A file input with no `accept` makes iOS offer Photo Library and Take Photo first. Naming
// the extensions sends it straight to Files. Apple only: the app declares these types there
// (Info.plist), while Android's chooser would hide the ones it has no MIME type for.
export const filesOnly = (extensions) => (apple ? extensions : undefined)
export const ShareIcon = apple ? Share : Share2

export function Toggle({ id, checked, onChange, label, disabled }) {
  return (
    <button
      type="button"
      id={id}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-7 w-12 shrink-0 rounded-full transition before:absolute before:inset-x-0 before:-inset-y-2 before:content-[''] disabled:opacity-50 ${checked ? 'bg-brand-500' : 'bg-stone-300'}`}
    >
      <span className={`absolute top-0.5 size-6 rounded-full bg-white transition-all ${checked ? 'left-[1.4rem]' : 'left-0.5'}`} />
    </button>
  )
}

// Swipe left or right anywhere on the page to move to the next or previous tab.
// Left alone: anything that scrolls sideways or is dragged itself (sliders, the
// wallpaper canvas, [data-no-swipe]), open sheets, and the screen's left edge (iOS back).
export function useSwipeTabs(ids, current, go) {
  const latest = useRef()
  latest.current = { ids, current, go }
  useEffect(() => {
    let start = null
    const owned = (el) => {
      for (; el && el !== document.body; el = el.parentElement) {
        if (el.matches('input, textarea, select, canvas, [data-no-swipe]')) return true
        if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true
      }
      return false
    }
    const down = (e) => {
      const t = e.touches[0]
      start = e.touches.length === 1 && t.clientX > 24 && !document.querySelector('[role="dialog"]') && !owned(e.target) ? { x: t.clientX, y: t.clientY } : null
    }
    const up = (e) => {
      if (!start) return
      const dx = e.changedTouches[0].clientX - start.x
      const dy = e.changedTouches[0].clientY - start.y
      start = null
      if (Math.abs(dx) < 60 || Math.abs(dx) < 2 * Math.abs(dy)) return
      const { ids, current, go } = latest.current
      const next = ids[ids.indexOf(current) + (dx < 0 ? 1 : -1)]
      if (next !== undefined) go(next)
    }
    const cancel = () => (start = null)
    document.addEventListener('touchstart', down, { passive: true })
    document.addEventListener('touchend', up)
    document.addEventListener('touchcancel', cancel)
    return () => {
      document.removeEventListener('touchstart', down)
      document.removeEventListener('touchend', up)
      document.removeEventListener('touchcancel', cancel)
    }
  }, [])
}

// Tabs kept in the URL (#/<route>, #/<route>/<id>) so back returns to the same tab.
export function Tabs({ route, tabs, tab, className = 'mt-5' }) {
  useSwipeTabs(tabs.map(([id]) => id), tab, (id) => (location.hash = id ? `#/${route}/${id}` : `#/${route}`))
  return (
    <nav className={`${className} ${segments}`}>
      {tabs.map(([id, label]) => (
        <a key={id} href={id ? `#/${route}/${id}` : `#/${route}`} aria-current={tab === id ? 'page' : undefined} className={segment(tab === id)}>
          {label}
        </a>
      ))}
    </nav>
  )
}

// A name with an X to take it away.
export function Chip({ name, onRemove }) {
  return (
    <span className="relative flex h-9 min-w-0 items-center rounded-full bg-stone-200/70 pl-3.5 text-sm text-stone-800 focus-within:ring-2 focus-within:ring-brand-500/60">
      <span className="truncate">{name}</span>
      <button type="button" aria-label={t('ui.removeName', { name })} onClick={onRemove} className="relative grid h-full w-9 shrink-0 place-items-center rounded-full text-stone-600 outline-none before:absolute before:-inset-y-1 before:inset-x-0 active:bg-stone-300">
        <X aria-hidden="true" className="size-4" />
      </button>
    </span>
  )
}

// A page's search: an icon at the top right that grows into a field over the title, with an X next to it.
// The page's other top buttons have the class `search-hides`. onSubmit(text): for a search that needs Return.
export function PageSearch({ open, onToggle, value, onChange, onSubmit, label, placeholder = label, autoFocus = true, className = 'right-3' }) {
  const input = useRef(null)
  const button = open ? t('ui.closeSearch') : t('common.search')
  const Icon = open ? X : Search
  const submit = () => onSubmit && value.trim() && onSubmit(value.trim())
  useNativeSearch({ open, value, placeholder }, { open: () => open || onToggle(), close: () => open && onToggle(), change: onChange, submit })
  useLayoutEffect(() => { if (open && autoFocus) input.current?.focus() }, [open, autoFocus])
  return (
    <form
      role="search"
      data-open={open || undefined}
      onSubmit={(e) => { e.preventDefault(); submit() }}
      className={`page-search native-hide absolute top-4 ${className} z-20 flex h-11 items-center justify-end md:top-6 md:right-8 lg:right-12`}
    >
      <div aria-hidden={!open} className="page-search-field relative h-full overflow-hidden">
        <Search className="pointer-events-none absolute top-3 left-3 size-5 text-stone-500" />
        <input
          ref={input}
          type="search"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-label={label}
          placeholder={placeholder}
          autoCapitalize="none"
          autoCorrect="off"
          enterKeyHint="search"
          // The margin stops the opening keyboard from scrolling the field up under the status bar.
          className="size-full scroll-mt-50 rounded-full bg-surface pr-4 pl-11 text-base text-stone-900 ring-1 ring-stone-950/10 outline-none ring-inset placeholder:text-stone-500 focus:ring-2 focus:ring-brand-500/60"
        />
      </div>
      <button type="button" onClick={onToggle} aria-label={button} className="grid size-11 shrink-0 place-items-center rounded-full text-stone-600 active:bg-stone-200/70">
        <Icon className="size-6" strokeWidth={1.75} />
      </button>
    </form>
  )
}
