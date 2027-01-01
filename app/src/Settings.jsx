import { useEffect, useRef, useState } from 'react'
import HistoryImport from './HistoryImport.jsx'
import ManageFonts from './ManageFonts.jsx'
import ReaderStats from './ReaderStats.jsx'
import MicroblogPosting from './MicroblogPosting.jsx'
import ReadingGoals from './ReadingGoals.jsx'
import { getVersion } from '@tauri-apps/api/app'
import { openUrl } from '@tauri-apps/plugin-opener'
import { onOpenUrl } from '@tauri-apps/plugin-deep-link'
import { ArrowLeft, ChevronRight, Copy, KeyRound, ListChecks, Loader2, LogOut, Monitor, Moon, RefreshCw, Search, Server, ShieldCheck, Sun, Trash2, UserX } from 'lucide-react'
import SparkMD5 from 'spark-md5'
import { api, isApp, setShowUntitled, showUntitled } from './api.js'
import { pullCatalogs } from './catalogs.js'
import { setShowCrossPaper, showCrossPaper } from './CrossPaper.jsx'
import { setIncludeCrossPaperInFinishedBooks, useIncludeCrossPaperInFinishedBooks } from './crossPaperCounts.js'
import { ActionSheet, BackBar, Bone, Card, copyText, EmptyState, ErrorNote, notify, OfflineNote, reason, SaveRecoveryToken, segment, segments, Tabs, Toggle, useLoad } from './ui.jsx'
import { saveFile, savedMessage } from './shareCard.js'
import { SendingOptions } from './Send.jsx'
import { useNativeBack } from './tabbar.js'

// Settings opens on the list; these open as pages from it. 'goals' is the list, scrolled to the goal.
export const SETTINGS_PAGES = ['goals', 'account', 'services', 'fonts']

const section = 'mt-8 font-display text-xl font-semibold text-stone-900'
const row = 'flex min-h-13 w-full items-center gap-3 px-5 py-3 text-left text-base text-stone-900'
const note = 'mt-2 px-5 text-xs/5 text-stone-500'

function LinkRow({ href, children, value }) {
  return (
    <a href={href} className={`${row} active:bg-stone-100`}>
      <span className="min-w-0 flex-1">{children}</span>
      {value && <span className="truncate text-stone-500">{value}</span>}
      <ChevronRight className="size-4 shrink-0 text-stone-400" />
    </a>
  )
}

// Appearance: follow the system, or force light or dark.
const THEMES = [
  ['system', 'System', Monitor],
  ['light', 'Light', Sun],
  ['dark', 'Dark', Moon],
]
function Appearance({ theme: [pref, setPref] }) {
  return (
    <div className={segments} role="radiogroup" aria-label="Appearance">
      {THEMES.map(([v, label, Icon]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={pref === v}
          onClick={() => setPref(v)}
          className={segment(pref === v)}
        >
          <Icon className="size-4" strokeWidth={2} />
          {label}
        </button>
      ))}
    </div>
  )
}

// What each service does, as on the web dashboard.
const HINTS = {
  hardcover: 'Syncs your reading progress and shelf status to Hardcover, and your highlights if you turn them on.',
  microblog: 'Keeps your Currently reading and Finished reading bookshelves in sync. Optional clipping sync publishes one post per book and updates its generated content on later syncs, replacing edits made on Micro.blog.',
  readwise: 'Syncs your highlights to Readwise.',
  'readwise-reader': 'Syncs reading progress both ways for matched books, adds your clippings as highlights, and archives finished books. Clippings on a book that is not in Reader go to their own Readwise book. Does not import your Reader library or highlights.',
  kosync: 'Syncs your reading progress both ways with another KOReader-compatible (KOSync) server. For Calibre-Web, use your library URL ending in /kosync.',
  bookfusion: 'Syncs reading progress with BookFusion. You approve the request on bookfusion.com.',
  audiobookshelf: 'Keeps your place between the ebook and the audiobook. Create an API key in Audiobookshelf under Settings, Users, API Keys.',
  jellyfin: 'Syncs reading progress with your Jellyfin book library (Jellyfin 12.0 or newer). Sign in with your Jellyfin username and password.',
  bookorbit: 'Syncs progress and bookmarks both ways, adds clippings as highlights, and exchanges reading sessions for matched books. Imports BookOrbit history and exports sessions recorded by newer CrossInk firmware. Includes other BookOrbit reader history alongside your device stats. Repeated sessions are counted once.',
  seekquel: 'Logs your reading in your Seekquel library: where you are in each book, the books you finish, your reading time, and your highlights. If you read further in Seekquel, that place comes back to your reader. You approve the request in the Seekquel app.',
  screvi: 'Sends your clippings to your Screvi library as highlights, on the matching book. Books you downloaded from Screvi over OPDS can match by file when your reader uses binary document matching; everything else matches by title and author. You approve the request on app.screvi.com.',
  readest: 'Syncs your reading progress with Readest and brings your place back when you read further in a Readest app. Clippings become Readest highlights, and Readest highlights become clippings, for books in your Readest cloud library. Use this instead of signing in to the Readest plugin\'s progress sync, which moves your reader off CrossPoint Sync and stops clipping sync. You approve the request on readest.com.',
  spotify: 'Moves your progress forward when you listen ahead in the Spotify audiobook, and resumes it there. Audiobooks are in the US, UK, Canada, Ireland, Australia and New Zealand.',
  kindle: 'Linking needs the CrossPoint Kindle Link browser extension.',
}
// Where to get a token, for the services that use one.
const TOKEN_HELP = {
  hardcover: ['Or use an API key', 'https://hardcover.app/account/api/keys/new?scope=read:me+read:library+read:catalog+write:library'],
  microblog: ['Get an app token', 'https://micro.blog/account/apps'],
  readwise: ['Get your access token', 'https://readwise.io/access_token'],
  'readwise-reader': ['Get your access token', 'https://readwise.io/access_token'],
  'readwise-books': ['Get your access token', 'https://readwise.io/access_token'],
}

const open = (url) => (isApp ? openUrl(url) : window.open(url, '_blank', 'noopener'))

const field =
  'h-11 w-full rounded-xl bg-stone-50 px-3 text-sm text-stone-900 ring-1 ring-stone-950/10 outline-none placeholder:text-stone-400 focus:ring-2 focus:ring-brand-500/60'

const DASHBOARD = 'https://developer.spotify.com/dashboard'

// Setting up the user's own developer app for an OAuth service (Spotify): its
// owner is allowed automatically, so there's no allowlist step. The redirect
// URI comes from the server, so it's this server's own public URL.
export function ClientIdSetup({ session, conn, onSaved, onCancel }) {
  const redirect = conn.oauth.redirect_uri
  const [v, setV] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const id = v.trim()
  const valid = /^[0-9a-f]{32}$/i.test(id)

  async function save(e) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      onSaved((await api.setClientId(session, conn.id, id)).client_id)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(redirect)
      notify({ title: 'Redirect URI copied' })
    } catch {
      notify({ error: true, title: "Couldn't copy", detail: 'Select the text and copy it instead.' })
    }
  }

  const step = 'grid size-6 shrink-0 place-items-center rounded-full bg-brand-50 text-xs font-semibold text-brand-700'
  return (
    <div className="space-y-3 text-sm/6 text-stone-600">
      <p>{conn.name} sign-in uses your own free {conn.name} developer app. It takes a couple of minutes, once.</p>
      <ol className="space-y-3">
        <li className="flex gap-2.5">
          <span className={step}>1</span>
          <div className="min-w-0">
            <p className="font-semibold text-stone-900">Create an app</p>
            <p>
              Open the {conn.name} developer dashboard, sign in with the {conn.name} account you&apos;ll link, and choose{' '}
              <b>Create app</b>. Any name and description. That account needs Premium, and as the app&apos;s owner it&apos;s
              allowed in automatically. {conn.name} gives each account one app, so if you already have one, open it and choose{' '}
              <b>Edit</b> instead.
            </p>
            <button type="button" onClick={() => open(DASHBOARD)} className="mt-1 font-medium text-brand-600">
              Open the developer dashboard
            </button>
          </div>
        </li>
        <li className="flex gap-2.5">
          <span className={step}>2</span>
          <div className="min-w-0 flex-1">
            <p className="font-semibold text-stone-900">Add this redirect URI</p>
            <p>Paste it under <b>Redirect URIs</b> and choose Add, tick <b>Web API</b>, agree to the terms, then Save.</p>
            <div className="mt-1.5 flex items-center gap-2 rounded-xl bg-stone-50 p-2 ring-1 ring-stone-950/10">
              <code className="min-w-0 flex-1 font-mono text-xs break-all text-stone-900 select-all">{redirect}</code>
              <button type="button" onClick={copy} aria-label="Copy redirect URI" className="shrink-0 rounded-lg p-1.5 text-stone-500 active:bg-stone-100">
                <Copy className="size-4" />
              </button>
            </div>
          </div>
        </li>
        <li className="flex gap-2.5">
          <span className={step}>3</span>
          <div className="min-w-0 flex-1">
            <p className="font-semibold text-stone-900">Paste the Client ID</p>
            <p>Open the app&apos;s <b>Settings</b> and copy its <b>Client ID</b>. No client secret needed.</p>
            <form onSubmit={save} className="mt-1.5 space-y-2">
              <input
                className={`${field} font-mono`}
                placeholder="Client ID"
                value={v}
                onChange={(e) => setV(e.target.value)}
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
              />
              {id && !valid && <p className="text-xs text-amber-700">A Client ID is 32 letters and numbers.</p>}
              <button
                type="submit"
                disabled={!valid || busy}
                className="flex h-11 w-full items-center justify-center rounded-xl bg-brand-500 text-sm font-semibold text-white transition active:scale-[0.98] disabled:opacity-50"
              >
                {busy ? <Loader2 className="size-4 animate-spin" /> : 'Save Client ID'}
              </button>
            </form>
          </div>
        </li>
      </ol>
      {error && <p className="text-sm text-red-700">{error}</p>}
      {onCancel && (
        <button type="button" onClick={onCancel} className="text-sm font-medium text-stone-500">
          Cancel
        </button>
      )}
    </div>
  )
}

// The link form for one service, by credential kind (same shapes as the web).
export function LinkForm({ session, conn, onLinked }) {
  const [v, setV] = useState({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [device, setDevice] = useState(null) // device-code sign-in in progress
  const [clientId, setClientId] = useState(conn.oauth?.client_id ?? null) // the user's own app, for OAuth services
  const [setup, setSetup] = useState(false) // showing the Client ID steps
  const live = useRef(true)
  const unlisten = useRef(null)
  const poll = useRef(null)
  useEffect(() => () => {
    live.current = false
    unlisten.current?.()
    clearTimeout(poll.current)
  }, [])
  const set = (k) => (e) => setV({ ...v, [k]: e.target.value })

  async function link(credential) {
    setBusy(true)
    setError(null)
    try {
      await api.linkConnector(session, conn.id, credential)
      onLinked()
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  async function startDevice() {
    setBusy(true)
    setError(null)
    try {
      const d = await api.beginLink(session, conn.id)
      setDevice(d)
      const deadline = Date.now() + (d.expires_in ?? 900) * 1000
      const tick = async () => {
        if (!live.current) return
        if (Date.now() > deadline) return (setError('The code expired. Start again.'), setDevice(null))
        const p = await api.pollLink(session, conn.id, d.device_code).catch((e) => ({ status: 'error', error: e.message }))
        if (p.status === 'ok') return onLinked()
        if (p.status === 'pending') return setTimeout(tick, Math.max(2, d.interval ?? 5) * 1000)
        setError(p.error || 'Linking failed. Start again.')
        setDevice(null)
      }
      setTimeout(tick, Math.max(2, d.interval ?? 5) * 1000)
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  // OAuth (Spotify): the server keeps the PKCE verifier and owns the https
  // redirect. On the web this tab goes there and comes back linked. The app
  // opens the browser, then finishes through its app link, or, when no app
  // link fires, notices the callback page linked it.
  async function startOAuth() {
    setBusy(true)
    setError(null)
    try {
      const { authorize_url } = await api.oauthBegin(session, conn.id, isApp ? 'app' : 'web')
      if (!isApp) return window.location.assign(authorize_url)
      unlisten.current?.()
      unlisten.current = await onOpenUrl((urls) => {
        const callback = new URL(`${session.server}/connectors/${conn.id}/callback`)
        const u = urls.map((x) => new URL(x)).find((x) => x.origin === callback.origin && x.pathname === callback.pathname)
        if (!u || !live.current) return
        stop()
        const q = Object.fromEntries(u.searchParams)
        api.oauthComplete(session, conn.id, { state: q.state, code: q.code, error: q.error }).then(onLinked, (e) => {
          setError(e.message)
          setBusy(false)
        })
      })
      const deadline = Date.now() + 10 * 60_000
      const tick = async () => {
        if (!live.current || !unlisten.current) return
        const list = await api.connectors(session).catch(() => null)
        if (list?.connectors?.some((c) => c.id === conn.id && c.linked)) {
          stop()
          return onLinked()
        }
        if (Date.now() < deadline) {
          poll.current = setTimeout(tick, 3000)
        } else {
          stop()
          setBusy(false)
        }
      }
      poll.current = setTimeout(tick, 3000)
      await open(authorize_url)
    } catch (e) {
      stop()
      setError(e.message)
      setBusy(false)
    }
  }
  function stop() {
    unlisten.current?.()
    unlisten.current = null
    clearTimeout(poll.current)
  }

  async function removeClientId() {
    setError(null)
    try {
      await api.removeClientId(session, conn.id)
      setClientId(null)
    } catch (e) {
      setError(e.message)
    }
  }

  const submit = (label, credential) => (
    <button
      type="submit"
      disabled={busy}
      onClick={(e) => {
        e.preventDefault()
        link(credential())
      }}
      className="flex h-11 w-full items-center justify-center rounded-xl bg-brand-500 text-sm font-semibold text-white transition active:scale-[0.98] disabled:opacity-50"
    >
      {busy ? <Loader2 className="size-4 animate-spin" /> : label}
    </button>
  )
  const help = TOKEN_HELP[conn.id]
  const tokenForm = (
    <form className="space-y-2">
      {help && (
        <button type="button" onClick={() => open(help[1])} className="text-sm font-medium text-brand-600">
          {help[0]}
        </button>
      )}
      <input className={`${field} font-mono`} type="password" placeholder="Paste token" value={v.token ?? ''} onChange={set('token')} autoComplete="off" />
      {submit(`Link ${conn.name}`, () => ({
        token: (v.token ?? '').trim().replace(/^Bearer\s+/i, ''),
      }))}
    </form>
  )

  let body
  if (conn.id === 'kindle') {
    body = <p className="text-sm text-stone-600">Link Kindle from the CrossPoint Sync website with the browser extension.</p>
  } else if (conn.credential_kind === 'oauth') {
    const own = clientId
    body = !conn.oauth ? (
      <p className="text-sm text-stone-600">Update this server to link {conn.name}.</p>
    ) : setup || (!own && !conn.oauth.shared) ? (
      <ClientIdSetup
        session={session}
        conn={conn}
        onSaved={(id) => {
          setClientId(id)
          setSetup(false)
        }}
        onCancel={own || conn.oauth.shared ? () => setSetup(false) : null}
      />
    ) : (
      <div className="space-y-2">
        <button
          type="button"
          onClick={startOAuth} // stays tappable: an abandoned browser sign-in just starts over
          className="flex h-11 w-full items-center justify-center gap-1.5 rounded-xl bg-brand-500 text-sm font-semibold text-white transition active:scale-[0.98] disabled:opacity-50"
        >
          {busy ? <><Loader2 className="size-4 animate-spin" /> Waiting for {conn.name}…</> : `Sign in with ${conn.name}`}
        </button>
        {own ? (
          <>
            <p className="text-xs text-stone-500">
              If {conn.name} shows &ldquo;INVALID_CLIENT: Invalid redirect URI&rdquo;, add the redirect URI from step 2 to your app.
            </p>
            <p className="flex flex-wrap items-center gap-x-3 text-xs text-stone-500">
              <span>
                Your app&apos;s Client ID <span className="font-mono">…{own.slice(-4)}</span>
              </span>
              <button type="button" onClick={() => setSetup(true)} className="font-medium text-brand-600">
                Change
              </button>
              <button type="button" onClick={removeClientId} className="font-medium text-brand-600">
                Remove
              </button>
            </p>
          </>
        ) : (
          <button type="button" onClick={() => setSetup(true)} className="text-xs font-medium text-brand-600">
            Use your own {conn.name} app
          </button>
        )}
      </div>
    )
  } else if (conn.credential_kind === 'device_code') {
    body = device ? (
      <div className="space-y-2 rounded-xl bg-stone-50 p-3 text-center">
        {device.verification_uri_complete && (
          <button
            type="button"
            onClick={() => open(device.verification_uri_complete)}
            className="flex h-11 w-full items-center justify-center rounded-xl bg-brand-500 text-sm font-semibold text-white"
          >
            Approve on {conn.name}
          </button>
        )}
        <p className="text-xs text-stone-500">
          Or go to{' '}
          <button type="button" onClick={() => open(device.verification_uri)} className="font-medium text-brand-600">
            {device.verification_uri.replace(/^https?:\/\//, '')}
          </button>{' '}
          and enter
        </p>
        <p className="font-mono text-2xl tracking-[0.2em] text-stone-900">{device.user_code}</p>
        <p className="flex items-center justify-center gap-1.5 text-xs text-stone-500">
          <Loader2 className="size-3.5 animate-spin" /> Waiting for approval…
        </p>
      </div>
    ) : (
      <div className="space-y-3">
        <button
          type="button"
          disabled={busy}
          onClick={startDevice}
          className="flex h-11 w-full items-center justify-center rounded-xl bg-brand-500 text-sm font-semibold text-white transition active:scale-[0.98] disabled:opacity-50"
        >
          {busy ? <Loader2 className="size-4 animate-spin" /> : `Sign in with ${conn.name}`}
        </button>
        {conn.id === 'hardcover' && tokenForm}
      </div>
    )
  } else if (conn.id === 'bookorbit') {
    body = (
      <form className="space-y-2">
        <p className="text-sm text-stone-600">
          In BookOrbit, open Settings → API keys and create a Read and write key for CrossPoint Sync. Needs BookOrbit 3.8 or newer.
        </p>
        <input
          className={`${field} font-mono`}
          placeholder="https://books.example.com"
          value={v.server ?? ''}
          onChange={set('server')}
          inputMode="url"
          autoCapitalize="none"
        />
        <input className={`${field} font-mono`} type="password" placeholder="API key (bok_…)" value={v.apiKey ?? ''} onChange={set('apiKey')} autoComplete="off" />
        {submit('Connect', () => ({
          server: (v.server ?? '').trim(),
          apiKey: (v.apiKey ?? '').trim(),
        }))}
      </form>
    )
  } else if (conn.credential_kind === 'kosync' || conn.credential_kind === 'jellyfin') {
    body = (
      <form className="space-y-2">
        <input
          className={`${field} font-mono`}
          placeholder={conn.id === 'jellyfin' ? 'https://jellyfin.example.com' : 'https://sync.koreader.rocks'}
          value={v.server ?? ''}
          onChange={set('server')}
          inputMode="url"
          autoCapitalize="none"
        />
        <input className={field} placeholder="Username" value={v.username ?? ''} onChange={set('username')} autoCapitalize="none" autoComplete="off" />
        <input className={field} type="password" placeholder="Password" value={v.password ?? ''} onChange={set('password')} autoComplete="off" />
        {submit(conn.id === 'jellyfin' ? 'Connect Jellyfin' : 'Connect', () => ({
          server: (v.server ?? '').trim(),
          username: (v.username ?? '').trim(),
          password: v.password ?? '',
        }))}
      </form>
    )
  } else if (conn.credential_kind === 'abs') {
    body = (
      <form className="space-y-2">
        <input
          className={`${field} font-mono`}
          placeholder="https://audiobookshelf.example.com"
          value={v.server ?? ''}
          onChange={set('server')}
          inputMode="url"
          autoCapitalize="none"
        />
        <input className={`${field} font-mono`} type="password" placeholder="API key" value={v.token ?? ''} onChange={set('token')} autoComplete="off" />
        {submit('Connect', () => ({
          server: (v.server ?? '').trim(),
          token: (v.token ?? '').trim(),
        }))}
      </form>
    )
  } else if (conn.credential_kind === 'token') {
    body = tokenForm
  } else {
    // A sign-in this build doesn't know: never guess a token form for it.
    body = <p className="text-sm text-stone-600">Update the CrossPoint Sync app to link {conn.name}.</p>
  }
  return (
    <div className="mt-3 space-y-2">
      {body}
      {error && <p className="text-sm text-red-700">{error}</p>}
    </div>
  )
}

function MatchAndSync({ name, href, busy, onSync }) {
  const button = 'grid size-9 place-items-center rounded-full text-stone-500 active:bg-stone-100 md:hover:bg-stone-100'
  return (
    <>
      {href && <a href={href} aria-label={`${name} matches`} className={button}><ListChecks className="size-4" /></a>}
      <button type="button" aria-label={`Sync ${name} now`} disabled={!!busy} onClick={onSync} className={button}>
        {busy === 'sync' ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
      </button>
    </>
  )
}

// Readwise's services share one token: they are one entry here, with a switch for each.
const READWISE = {
  'readwise-reader': 'Your place in the book, both ways, and your clippings as highlights. Finished books are archived.',
  'readwise-books': 'Your reading sessions, from when you turn it on.',
}

function Readwise({ session, conns, onChange }) {
  const [openForm, setOpenForm] = useState(false)
  const [unlinking, setUnlinking] = useState(false)
  const [busy, setBusy] = useState(null)
  const on = conns.filter((c) => c.linked)
  const stale = on.filter((c) => c.status === 'needs_reauth')

  async function toggle(conn, next) {
    if (!next && on.length === 1) return setUnlinking(true)
    setBusy('toggle')
    try {
      if (next) await api.linkConnector(session, conn.id)
      else await api.unlinkConnector(session, conn.id, true)
    } catch (e) {
      notify({ error: true, title: `${conn.name}: that didn't work`, detail: e.message })
    } finally {
      setBusy(null)
      onChange()
    }
  }

  async function sync() {
    setBusy('sync')
    const results = await Promise.allSettled(on.map((c) => api.syncConnector(session, c.id)))
    const failed = results.findIndex((r) => r.status === 'rejected')
    const queued = results.reduce((sum, r) => sum + (r.value?.queued ?? 0), 0)
    notify(failed >= 0
      ? { error: true, title: `${on[failed].name}: that didn't work`, detail: results[failed].reason.message }
      : { title: 'Syncing to Readwise', detail: queued ? `${queued} item${queued === 1 ? '' : 's'} queued` : 'No synced items to queue' })
    setBusy(null)
    onChange()
  }

  return (
    <>
      <div className="px-4 py-3">
        <div className="flex items-center gap-3">
          <img src={`${session.server}/icons/readwise.png`} alt="" className="size-9 shrink-0 rounded-lg" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-stone-900">Readwise</p>
            <p className={`text-xs ${stale.length ? 'text-red-700' : 'text-stone-500'}`}>
              {stale.length ? 'Needs to be linked again' : on.length ? 'Linked' : 'Syncs your place in the book, highlights and reading sessions.'}
            </p>
          </div>
          {on.length > 0 && !stale.length ? (
            <div className="flex shrink-0 items-center gap-1">
              <MatchAndSync name="Readwise" href={`#/settings/${on[0].id}`} busy={busy} onSync={sync} />
              <button type="button" onClick={() => setUnlinking(true)} className="h-9 rounded-full px-3 text-sm font-medium text-red-600 active:bg-stone-100 md:hover:bg-stone-100">
                Unlink
              </button>
            </div>
          ) : (
            <button type="button" onClick={() => setOpenForm(!openForm)} className="h-9 shrink-0 rounded-full px-3.5 text-sm font-semibold text-brand-600 ring-1 ring-brand-200 active:bg-brand-50">
              {openForm ? 'Cancel' : stale.length ? 'Relink' : 'Link'}
            </button>
          )}
        </div>
        {openForm && (
          <LinkForm session={session} conn={stale[0] ?? conns[0]} onLinked={() => {
            setOpenForm(false)
            notify({ title: 'Readwise linked' })
            onChange()
          }} />
        )}
      </div>
      {on.length > 0 && !stale.length && conns.map((conn) => (
        <Service key={conn.id} session={session} conn={conn} onChange={onChange}
          part={<Toggle label={conn.name} checked={conn.linked} disabled={!!busy} onChange={(next) => toggle(conn, next)} />} />
      ))}
      {unlinking && (
        <ActionSheet title="Unlink Readwise?" actionLabel="Unlink" pendingLabel="Unlinking…" danger onClose={() => setUnlinking(false)} onConfirm={async () => {
          try {
            for (const c of conns) await api.unlinkConnector(session, c.id)
            notify({ title: 'Readwise unlinked' })
          } finally {
            onChange()
          }
        }}>
          Its book matches and any queued syncs are removed.
        </ActionSheet>
      )}
    </>
  )
}

// `part`: one switch of an entry that links several services at once.
function Service({ session, conn, onChange, part }) {
  const [unlinking, setUnlinking] = useState(false)
  const [openForm, setOpenForm] = useState(false)
  const [busy, setBusy] = useState(null)
  const needsRelink = conn.linked && conn.status === 'needs_reauth'
  const canUpgrade = conn.linked && !needsRelink && conn.legacy_login
  const icon = `${session.server}/icons/${conn.id}.png`

  async function act(kind, fn, done) {
    setBusy(kind)
    try {
      await fn()
      done?.()
      onChange()
    } catch (e) {
      notify({
        error: true,
        title: `${conn.name}: that didn't work`,
        detail: e.message,
      })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="px-4 py-3">
      <div className="flex items-center gap-3">
        {!part && <img src={icon} alt="" className="size-9 shrink-0 rounded-lg" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />}
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-2 text-sm font-semibold text-stone-900">
            {conn.name}
            {conn.beta && <span className="rounded-full bg-stone-100 px-1.5 py-0.5 text-[0.6rem] font-medium text-stone-500">Beta</span>}
          </p>
          <p className={`text-xs ${part ? '' : 'truncate'} ${needsRelink ? 'text-red-700' : 'text-stone-500'}`}>
            {part ? READWISE[conn.id] : needsRelink ? 'Needs to be linked again' : conn.linked ? `Linked${conn.account ? ` as ${conn.account}` : ''}` : (HINTS[conn.id] ?? HINTS[conn.credential_kind] ?? 'Not linked')}
          </p>
        </div>
        {part ?? (conn.linked && !needsRelink ? (
          <div className="flex shrink-0 items-center gap-1">
            <MatchAndSync name={conn.name} href={conn.matches !== false && `#/settings/${conn.id}`} busy={busy} onSync={() =>
              act('sync', async () => {
                const r = await api.syncConnector(session, conn.id)
                const queued = r?.queued ? `${r.queued} item${r.queued === 1 ? '' : 's'} queued` : conn.id === 'readwise-reader' ? 'No eligible books to send. Sync a book from your device and check its Reader match in Connected services.' : 'No synced items to queue'
                notify({
                  title: `Syncing to ${conn.name}`,
                  detail: r?.pulled === undefined ? queued : `${r.pulled} position${r.pulled === 1 ? '' : 's'} pulled, ${queued.toLowerCase()}`,
                })
              })
            } />
            {canUpgrade && (
              <button
                type="button"
                onClick={() => setOpenForm(!openForm)}
                className="h-9 rounded-full px-3 text-sm font-medium text-brand-600 active:bg-stone-100 md:hover:bg-stone-100"
              >
                {openForm ? 'Cancel' : 'Use API key'}
              </button>
            )}
            {!(canUpgrade && openForm) && (
              <button
                type="button"
                disabled={!!busy}
                onClick={() => setUnlinking(true)}
                className="h-9 rounded-full px-3 text-sm font-medium text-red-600 active:bg-stone-100 md:hover:bg-stone-100"
              >
                {busy === 'unlink' ? <Loader2 className="size-4 animate-spin" /> : 'Unlink'}
              </button>
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setOpenForm(!openForm)}
            className="h-9 shrink-0 rounded-full px-3.5 text-sm font-semibold text-brand-600 ring-1 ring-brand-200 active:bg-brand-50"
          >
            {openForm ? 'Cancel' : needsRelink ? 'Relink' : 'Link'}
          </button>
        ))}
      </div>
      {unlinking && (
        <ActionSheet title={`Unlink ${conn.name}?`} actionLabel="Unlink" pendingLabel="Unlinking…" danger onClose={() => setUnlinking(false)} onConfirm={async () => {
          setBusy('unlink')
          try {
            await api.unlinkConnector(session, conn.id)
            notify({ title: `${conn.name} unlinked` })
            onChange()
          } finally {
            setBusy(null)
          }
        }}>
          Its book matches and any queued syncs are removed.
        </ActionSheet>
      )}
      {conn.linked && (conn.queue?.pending > 0 || conn.queue?.dead > 0) && (
        <p role="status" className="mt-2 text-xs text-stone-500">
          {[conn.queue.pending > 0 && `${conn.queue.pending} item${conn.queue.pending === 1 ? '' : 's'} waiting to sync`,
            conn.queue.dead > 0 && `${conn.queue.dead} item${conn.queue.dead === 1 ? '' : 's'} failed`].filter(Boolean).join(' · ')}
        </p>
      )}
      {conn.linked && conn.queue_errors?.length > 0 && (
        <div className="mt-2 space-y-1 text-xs">
          {conn.queue_errors.map((e) => {
            const noun = { clipping: 'clipping', book: 'book', progress: 'progress update', finished: 'progress update' }[e.kind] ?? e.kind
            const what = `${e.count} ${noun}${e.count === 1 ? '' : 's'}`
            // Older servers send no titles.
            const titles = e.titles?.length ? ` (${e.titles.slice(0, 3).join(', ')}${e.titles.length > 3 ? `, +${e.titles.length - 3} more` : ''})` : ''
            // Not an error: the service just doesn't have that book.
            return e.message === 'no book match' ? (
              <p key={`${e.kind}:${e.message}`} className="text-stone-500">
                {what} not found in {conn.name}{titles}
              </p>
            ) : (
              <p key={`${e.kind}:${e.message}`} role="alert" className="text-red-700">
                {what}: {e.message}{titles}
              </p>
            )
          })}
        </div>
      )}
      {conn.linked && !needsRelink && conn.options && (
        <Options conn={conn} save={(v) => act('options', () => api.setConnectorOptions(session, conn.id, v))} />
      )}
      {conn.id === 'microblog' && conn.linked && !needsRelink && <MicroblogPosting session={session} onChange={onChange} />}
      {canUpgrade && !openForm && (
        <p className="mt-2 text-xs text-stone-500">Linked with a password. Switching to an API key keeps your matches.</p>
      )}
      {openForm && (!conn.linked || needsRelink || canUpgrade) && (
        <LinkForm
          session={session}
          conn={conn}
          onLinked={() => {
            setOpenForm(false)
            notify({ title: `${conn.name} linked` })
            onChange()
          }}
        />
      )}
    </div>
  )
}

// A linked connector's settings (e.g. Hardcover highlights and their privacy).
function Options({ conn, save }) {
  const [values, setValues] = useState(conn.option_values ?? {})
  const set = (key, v) => {
    setValues({ ...values, [key]: v })
    save({ [key]: v })
  }
  return (
    <div className="mt-3 space-y-3">
      {conn.options.map((o) => (
        <label key={o.key} className="flex items-center justify-between gap-3 text-sm text-stone-700">
          {o.label}
          {o.choices ? (
            <select value={values[o.key]} onChange={(e) => set(o.key, e.target.value)} className="h-9 rounded-lg bg-stone-50 px-2 text-sm text-stone-900 ring-1 ring-stone-950/10 outline-none">
              {o.choices.map((ch) => (
                <option key={ch.value} value={ch.value}>{ch.label}</option>
              ))}
            </select>
          ) : (
            <Toggle checked={values[o.key] === true} onChange={(v) => set(o.key, v)} label={o.label} />
          )}
        </label>
      ))}
    </div>
  )
}

function Services({ session, sub }) {
  const [more, setMore] = useState(null) // the unlinked list, once opened or closed by hand
  const [data, error, reload, loading] = useLoad(() => api.connectors(session), [session], `connectors ${session.username}@${session.server}`)
  const reloadRef = useRef(reload)
  reloadRef.current = reload
  const pending = data?.connectors?.some((c) => c.linked && c.queue?.pending > 0)
  useEffect(() => {
    if (!pending || loading) return
    const timer = setTimeout(() => reloadRef.current(), 5000)
    return () => clearTimeout(timer)
  }, [pending, loading, data])
  if (error && !data) return <p className="py-4 text-sm text-stone-500">Couldn&apos;t load services{reason(error)}.</p>
  if (!data) return <Loader2 className="mx-auto my-6 size-5 animate-spin text-stone-400" />
  if (data.encryption === 'disabled') {
    return <p className="py-4 text-sm text-stone-500">This server can&apos;t store service logins (no TOKEN_ENC_KEY is set).</p>
  }
  // Linked services first and always in view; the rest wait behind one row, open only
  // while nothing is linked yet.
  // An older server has no Readwise Books and can't share the token: its services stay apart.
  const readwise = data.connectors.some((c) => c.id === 'readwise-books') ? data.connectors.filter((c) => READWISE[c.id]) : []
  const shown = data.connectors.filter((c) => !readwise.includes(c) || c === readwise[0])
  const isLinked = (c) => c.linked || (readwise.includes(c) && readwise.some((r) => r.linked))
  const linked = shown.filter(isLinked)
  const rest = shown.filter((c) => !isLinked(c))
  const cards = (list) => (
    <Card className="mt-2 divide-y divide-stone-100">
      {list.map((conn) => readwise.includes(conn)
        ? <Readwise key={conn.id} session={session} conns={readwise} onChange={reload} />
        : <Service key={conn.id} session={session} conn={conn} onChange={reload} />)}
    </Card>
  )
  return (
    <>
      {linked.length > 0 && (
        <>
          <h2 className={sub}>Connected</h2>
          {cards(linked)}
        </>
      )}
      {rest.length > 0 && (
        <details className="group" open={more ?? linked.length === 0} onToggle={(e) => setMore(e.currentTarget.open)}>
          <summary className={`${sub} flex min-h-11 cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden`}>
            <span className="flex-1">{linked.length ? 'Add a service' : 'Services'} ({rest.length})</span>
            <ChevronRight className="size-4 transition-transform group-open:rotate-90" />
          </summary>
          {cards(rest)}
        </details>
      )}
    </>
  )
}

// Remembered on this device; the library reloads when it changes.
function UntitledBooks() {
  const [on, setOn] = useState(showUntitled)
  return (
    <label className={row}>
      <span className="flex-1">Show books without metadata</span>
      <Toggle
        checked={on}
        label="Show books without metadata"
        onChange={(next) => {
          setShowUntitled(next)
          setOn(next)
        }}
      />
    </label>
  )
}

// Remembered on this device. CrossPaper keeps working when hidden: shared links still open it.
function CrossPaperShown({ session }) {
  const [on, setOn] = useState(showCrossPaper)
  const countFinished = useIncludeCrossPaperInFinishedBooks(session)
  const [saving, setSaving] = useState(false)
  return (
    <>
      <label className={row}>
        <span className="flex-1">Show CrossPaper</span>
        <Toggle
          checked={on}
          label="Show CrossPaper"
          onChange={(next) => {
            setShowCrossPaper(next)
            setOn(next)
          }}
        />
      </label>
      {on && <label className={row}>
        <span className="flex-1">Count CrossPaper editions as books</span>
        <Toggle checked={countFinished} label="Count CrossPaper editions as books" onChange={async (next) => {
          if (saving) return
          setSaving(true)
          try {
            await api.setCrossPaperCounts(session, next)
            setIncludeCrossPaperInFinishedBooks(next, session)
          } catch (error) {
            notify({ error: true, title: "Couldn't save CrossPaper count setting", detail: error.message })
          } finally { setSaving(false) }
        }} />
      </label>}
    </>
  )
}

// Pause books in progress after N days without new progress (0 = never).
function AutoPause({ session }) {
  const [data, error, reload] = useLoad(() => api.autoPause(session), [session], `auto-pause ${session.username}@${session.server}`)
  const [draft, setDraft] = useState(null) // the typed days while editing, else the saved value shows
  const [busy, setBusy] = useState(false)
  if (error && !data) return <p className="py-4 text-sm text-stone-500">Couldn&apos;t load this setting{reason(error)}.</p>
  if (!data) return <Loader2 className="mx-auto my-6 size-5 animate-spin text-stone-400" />
  const save = async (next) => {
    setDraft(null)
    if (next === data.days) return
    setBusy(true)
    try {
      await api.setAutoPause(session, next)
      reload()
    } catch (e) {
      notify({ error: true, title: "That didn't work", detail: e.message })
    } finally {
      setBusy(false)
    }
  }
  const commit = () => {
    const n = Number(draft)
    if (draft !== null && Number.isInteger(n) && n >= 1 && n <= 365) save(n)
    else setDraft(null)
  }
  return (
    <Card className="mt-3 divide-y divide-stone-100">
      <label className={row}>
        <span className="flex-1">Auto-pause idle books</span>
        {busy ? (
          <Loader2 className="size-5 animate-spin text-stone-400" />
        ) : (
          <Toggle checked={data.days > 0} label="Auto-pause idle books" onChange={(on) => save(on ? 30 : 0)} />
        )}
      </label>
      {data.days > 0 && (
        <label className={row}>
          <span className="flex-1">Days without progress</span>
          <input
            type="number"
            inputMode="numeric"
            min="1"
            max="365"
            aria-label="Days without progress"
            value={draft ?? String(data.days)}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            className="h-9 w-20 rounded-lg bg-stone-100 px-3 text-right text-sm tabular-nums text-stone-900 outline-none focus:ring-2 focus:ring-brand-300"
          />
        </label>
      )}
    </Card>
  )
}

// Opt-in public page with stats and shelves, to link to or embed on a website.
function Profile({ session }) {
  const [data, error, reload] = useLoad(() => api.profile(session), [session], `profile ${session.username}@${session.server}`)
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState(null) // the typed name while editing, else the saved one shows
  if (error && !data) return <p className="py-4 text-sm text-stone-500">Couldn&apos;t load your profile{reason(error)}.</p>
  if (!data) return <Loader2 className="mx-auto my-6 size-5 animate-spin text-stone-400" />
  const saveName = async () => {
    const next = name?.trim() || null
    setName(null)
    if (name === null || next === data.display_name) return
    setBusy(true)
    try {
      await api.setDisplayName(session, next)
      reload()
    } catch (e) {
      notify({ error: true, title: "That didn't work", detail: e.message })
    } finally {
      setBusy(false)
    }
  }
  const url = data.slug && `${session.server.replace(/\/$/, '')}/u/${data.slug}`
  const copy = async (text, what) => {
    await navigator.clipboard.writeText(text)
    notify({ title: `${what} copied` })
  }
  const button = 'flex h-10 flex-1 items-center justify-center gap-2 rounded-xl bg-stone-100 text-sm font-semibold text-stone-800 active:bg-stone-200'
  return (
    <Card className="mt-3 divide-y divide-stone-100">
      <label className={row}>
        <span className="shrink-0">Display name</span>
        <input
          type="text"
          maxLength={64}
          autoComplete="name"
          aria-label="Display name"
          placeholder={session.username}
          value={name ?? data.display_name ?? ''}
          disabled={busy}
          onChange={(e) => setName(e.target.value)}
          onBlur={saveName}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          className="h-9 min-w-0 flex-1 rounded-lg bg-stone-100 px-3 text-right text-sm text-stone-900 outline-none focus:ring-2 focus:ring-brand-300"
        />
      </label>
      <label className={row}>
        <span className="flex-1">Public profile</span>
        {busy ? (
          <Loader2 className="size-5 animate-spin text-stone-400" />
        ) : (
          <Toggle
            checked={!!data.slug}
            label="Public profile"
            onChange={async (on) => {
              setBusy(true)
              try {
                await api.setProfile(session, on)
                reload()
              } catch (e) {
                notify({ error: true, title: "That didn't work", detail: e.message })
              } finally {
                setBusy(false)
              }
            }}
          />
        )}
      </label>
      {url && (
        <div className="space-y-2 px-4 py-3">
          <a href={url} target="_blank" rel="noreferrer" onClick={(e) => isApp && (e.preventDefault(), openUrl(url))} className="block truncate font-mono text-xs text-brand-600">
            {url}
          </a>
          <div className="flex gap-2">
            <button type="button" className={button} onClick={() => copy(url, 'Link')}>
              <Copy className="size-4" /> Copy link
            </button>
            <button type="button" className={button} onClick={() => copy(`<iframe src="${url}" width="100%" height="600" style="border:0"></iframe>`, 'Embed code')}>
              <Copy className="size-4" /> Copy embed
            </button>
          </div>
        </div>
      )}
    </Card>
  )
}

export function AccountTransfer({ session }) {
  const [busy, setBusy] = useState(false)
  const [archive, setArchive] = useState(null)
  const [replace, setReplace] = useState(false)
  const [error, setError] = useState(null)
  const [saved, setSaved] = useState(null)
  const input = useRef(null)
  const button = 'min-h-11 rounded-xl bg-stone-100 px-4 text-sm font-semibold text-stone-800 disabled:opacity-50'
  const intro = `Import into ${session.username} on ${session.server}. Your destination login and connected service credentials stay the same. Public profiles get a link on this server.`
  const replaceLabel = 'Replace existing reading data and book matches'
  const replaceDetail = 'Export a backup first. Without this, importing requires an empty library.'
  async function download() {
    setBusy(true)
    setError(null)
    setSaved(null)
    try {
      const data = await api.exportAccount(session)
      setSaved(savedMessage(await saveFile(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'crosspoint-sync-account.json')))
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }
  async function select(e) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setError(null)
    setReplace(false)
    setBusy(true)
    try {
      if (file.size > 50 * 1024 * 1024) throw new Error('Choose an archive smaller than 50 MB.')
      const data = JSON.parse(await file.text())
      if (data?.format !== 'crosspoint-sync-account' || data.version !== 1 || !data.data) throw new Error('Choose a CrossPoint Sync account export (version 1).')
      setArchive(data)
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }
  return (
    <Card className="mt-3 space-y-3 p-4">
      <p className="text-sm text-stone-500">Move your library, progress, bookmarks, clippings, device reading history and account preferences between servers. Sign in to the destination account before importing.</p>
      <p className="text-sm text-stone-500">Passwords, linked services and their imported history, and device-only settings are excluded. Keep the export private: it contains your reading data.</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} disabled={busy || !!archive} onClick={download}>{busy ? 'Working…' : 'Export account data'}</button>
        <button type="button" className={button} disabled={busy || !!archive} onClick={() => input.current.click()}>Import data</button>
        <input ref={input} type="file" accept=".json,application/json" aria-label="Account archive" className="hidden" onChange={select} />
      </div>
      {saved && <p role="status" className="text-sm text-stone-600">{saved}</p>}
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {archive && (
        <ActionSheet title="Import account data?" actionLabel="Import data" pendingLabel="Importing…" danger={replace}
          rows={[
            { id: 'text', kind: 'text', label: intro },
            { id: 'replace', kind: 'toggle', label: replaceLabel, detail: replaceDetail, on: replace },
          ]}
          onField={(id, v) => id === 'replace' && setReplace(v === 'true')}
          onClose={() => setArchive(null)}
          onConfirm={async () => {
            await api.importAccount(session, archive, replace ? 'replace' : 'empty')
            notify({ title: 'Account data imported' })
            location.hash = '#/'
            location.reload()
          }}>
          <span>{intro}</span>
          <label className="mt-3 flex items-start gap-2">
            <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
            <span>{replaceLabel}. {replaceDetail}</span>
          </label>
        </ActionSheet>
      )}
    </Card>
  )
}

// The recovery token resets the password from the sign-in screen if it's forgotten.
function RecoveryToken({ session }) {
  const [token, setToken] = useState()
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    api.recoveryToken(session).then((r) => setToken(r.token), () => setToken(null))
  }, [session])
  const create = async () => {
    setBusy(true)
    try {
      setToken((await api.newRecoveryToken(session)).token)
    } catch (e) {
      notify({ error: true, title: "That didn't work", detail: e.message })
    } finally {
      setBusy(false)
    }
  }
  const copy = () => copyText(token, 'Recovery token copied')
  const button = 'flex h-10 flex-1 items-center justify-center gap-2 rounded-xl bg-stone-100 text-sm font-semibold text-stone-800 active:bg-stone-200 disabled:opacity-50'
  return (
    <div className="space-y-2 px-4 py-3">
      <p className="flex items-center gap-3 text-sm font-medium text-stone-800">
        <ShieldCheck className="size-4 text-stone-400" /> Recovery token
      </p>
      <p className="text-xs/5 text-stone-500">Resets a forgotten password, under Recover account on the sign-in screen. Keep it safe.</p>
      {token === undefined ? (
        <Loader2 className="size-4 animate-spin text-stone-400" />
      ) : token ? (
        <>
          <code className="block select-all break-all rounded-xl bg-stone-100 px-3 py-2 font-mono text-xs text-stone-800">{token}</code>
          <div className="flex gap-2">
            <button type="button" onClick={copy} className={button}><Copy className="size-4" /> Copy</button>
            <button type="button" disabled={busy} onClick={() => setConfirming(true)} className={button}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />} Replace
            </button>
          </div>
          {confirming && (
            <ActionSheet
              title="Replace recovery token?"
              actionLabel="Replace token"
              pendingLabel="Replacing…"
              danger
              onClose={() => setConfirming(false)}
              onConfirm={async () => {
                await create()
                setConfirming(false)
              }}
            >
              The current token stops working. Save the new one somewhere safe.
            </ActionSheet>
          )}
        </>
      ) : (
        <button type="button" disabled={busy} onClick={create} className={`${button} w-full`}>
          {busy ? <Loader2 className="size-4 animate-spin" /> : 'Create recovery token'}
        </button>
      )}
    </div>
  )
}

// Password, clear data, delete: what the website's account page did.
function Account({ session, onSession, onLogout }) {
  const [action, setAction] = useState(null)
  const [editing, setEditing] = useState(false)
  const [pw, setPw] = useState({ next: '', again: '' })
  const [busy, setBusy] = useState(null)
  const [newToken, setNewToken] = useState(null)
  const row = 'flex w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium active:bg-stone-50'

  async function run(kind, fn) {
    setBusy(kind)
    try {
      await fn()
    } catch (e) {
      notify({ error: true, title: "That didn't work", detail: e.message })
    } finally {
      setBusy(null)
    }
  }
  const savePassword = (e) => {
    e.preventDefault()
    if (pw.next.length < 4) return notify({ error: true, title: 'Use at least 4 characters' })
    if (pw.next !== pw.again) return notify({ error: true, title: "The passwords don't match" })
    run('password', async () => {
      const { token } = await api.changePassword(session, pw.next)
      onSession({ ...session, key: SparkMD5.hash(pw.next) })
      if (token) setNewToken(token)
      setEditing(false)
      setPw({ next: '', again: '' })
      notify({
        title: 'Password changed',
        detail: 'Enter the new one in CrossPoint Sync on your reader too.',
      })
    })
  }

  return (
    <Card className="mt-3 divide-y divide-stone-100">
      {newToken && <SaveRecoveryToken token={newToken} onDone={() => setNewToken(null)} />}
      <RecoveryToken session={session} />
      <button type="button" disabled={!!busy || !!action} onClick={() => setEditing(!editing)} className={`${row} text-stone-800`}>
        <KeyRound className="size-4 text-stone-400" />
        <span className="flex-1">Change sync password</span>
        <ChevronRight className={`size-4 text-stone-400 transition ${editing ? 'rotate-90' : ''}`} />
      </button>
      {editing && (
        <form onSubmit={savePassword} className="space-y-2 px-4 py-3">
          <input
            className={field}
            type="password"
            placeholder="New password"
            value={pw.next}
            onChange={(e) => setPw({ ...pw, next: e.target.value })}
            autoComplete="new-password"
          />
          <input
            className={field}
            type="password"
            placeholder="New password again"
            value={pw.again}
            onChange={(e) => setPw({ ...pw, again: e.target.value })}
            autoComplete="new-password"
          />
          <button
            disabled={!!busy || !!action}
            className="flex h-11 w-full items-center justify-center rounded-xl bg-brand-500 text-sm font-semibold text-white transition active:scale-[0.98] disabled:opacity-50"
          >
            {busy === 'password' ? <Loader2 className="size-4 animate-spin" /> : 'Save password'}
          </button>
        </form>
      )}
      <button type="button" disabled={!!busy || !!action} onClick={() => setAction('clear')} className={`${row} text-red-600`}>
        {busy === 'clear' ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
        Clear reading data
      </button>
      <button type="button" disabled={!!busy || !!action} onClick={() => setAction('delete')} className={`${row} text-red-600`}>
        {busy === 'delete' ? <Loader2 className="size-4 animate-spin" /> : <UserX className="size-4" />}
        Delete account
      </button>
      {action && (
        <ActionSheet
          key={action}
          title={action === 'clear' ? 'Clear reading data?' : 'Delete account?'}
          actionLabel={action === 'clear' ? 'Clear reading data' : 'Delete account'}
          pendingLabel={action === 'clear' ? 'Clearing…' : 'Deleting…'}
          danger
          inputLabel={action === 'delete' ? 'Username' : undefined}
          isValid={(value) => action !== 'delete' || value === session.username}
          onClose={() => setAction(null)}
          onConfirm={async () => {
            setBusy(action)
            try {
              if (action === 'clear') {
                await api.clearData(session)
                notify({ title: 'Reading data cleared' })
                location.hash = '#/'
                location.reload()
              } else {
                await api.deleteAccount(session)
                await onLogout()
              }
            } finally {
              setBusy(null)
            }
          }}
        >
          {action === 'clear'
            ? 'Progress, clippings, stats and linked services are deleted. Your account stays, and readers sync again from scratch.'
            : `This deletes the account and everything in it, for good. Type ${session.username} to confirm.`}
        </ActionSheet>
      )}
    </Card>
  )
}

// Every settings page: a back button in line with the title, as on the rest of the phone.
function Page({ title, back = '#/', label = 'Library', children }) {
  useNativeBack(back)
  return (
    <div className="settings-page max-w-2xl px-4 pt-4 pb-8 md:px-8 md:pt-6 lg:px-12">
      <div className="settings-header flex min-h-11 items-center gap-3">
        <a href={back} aria-label={`Back to ${label}`} className={`native-hide -ml-2 grid size-11 shrink-0 place-items-center rounded-full text-brand-600 transition active:bg-stone-200/70 ${back === '#/' ? 'md:hidden' : ''}`}>
          <ArrowLeft className="size-6" strokeWidth={2} />
        </a>
        <h1 className="font-display text-[2.125rem]/11 font-semibold text-title">{title}</h1>
      </div>
      <OfflineNote stale={false} />
      {children}
    </div>
  )
}

function ServicesPage({ session }) {
  return (
    <Page title="Services" back="#/settings" label="Settings">
      <p className="mt-3 text-sm/6 text-stone-500">Link a service once and it stays up to date as you read.</p>
      <Services session={session} sub={section} />
    </Page>
  )
}

function AccountPage({ session, onSession, onLogout }) {
  return (
    <Page title="Account" back="#/settings" label="Settings">
      <p className="mt-3 truncate font-mono text-xs text-stone-500">{session.username} · {new URL(session.server).host}</p>
      <h2 className={section}>Profile</h2>
      <Profile session={session} />
      <p className={note}>A public page with your reading stats and shelves. Turning it off and on makes a new link.</p>

      <h2 className={section}>Security</h2>
      <Account session={session} onSession={onSession} onLogout={onLogout} />

      <h2 className={section}>Your Data</h2>
      <Fold title="Import reading history"><HistoryImport session={session} /></Fold>
      <Fold title="Reading history on your reader"><ReaderStats session={session} /></Fold>
      <Fold title="Move to another server"><AccountTransfer session={session} /></Fold>

      <button type="button" onClick={onLogout} className="mt-8 flex h-13 w-full items-center justify-center gap-2 rounded-xl bg-surface text-base font-medium text-red-600 active:bg-stone-100">
        <LogOut className="size-4" /> Sign out
      </button>
    </Page>
  )
}

export default function Settings({ session, theme, onSession, onLogout, onSignIn, page, focusGoals = false }) {
  useEffect(() => { if (focusGoals) document.getElementById('reading-goals')?.scrollIntoView?.({ block: 'start' }) }, [focusGoals])
  if (page === 'fonts' && isApp) return (
    <div className="max-w-2xl px-4 pt-4 pb-8 md:px-8 md:pt-6 lg:px-12">
      <BackBar back="#/settings" label="Settings" />
      <h1 className="font-display text-[2.125rem]/11 font-semibold text-title">Fonts</h1>
      <ManageFonts />
    </div>
  )
  if (!session) return <GuestSettings theme={theme} onSignIn={onSignIn} />
  if (page === 'account') return <AccountPage session={session} onSession={onSession} onLogout={onLogout} />
  if (page === 'services') return <ServicesPage session={session} />
  return (
    <Page title="Settings">
      <Card className="mt-5">
        <a href="#/settings/account" className="flex items-center gap-3 px-5 py-4 active:bg-stone-100">
          <span className="min-w-0 flex-1">
            <span className="block truncate text-base font-semibold text-stone-900">{session.username}</span>
            <span className="block truncate text-sm text-stone-500">Account, profile and your data</span>
          </span>
          <ChevronRight className="size-4 text-stone-400" />
        </a>
      </Card>
      {isApp && <Card className="mt-4"><LinkRow href="#/reader/settings">E-reader settings</LinkRow></Card>}

      <h2 className={section}>Appearance</h2>
      <div className="mt-3"><Appearance theme={theme} /></div>

      <h2 className={section}>Library</h2>
      <Card className="mt-3 divide-y divide-stone-100">
        <UntitledBooks />
        {isApp && <LinkRow href="#/browse/manage">Catalogs</LinkRow>}
      </Card>
      <AutoPause session={session} />
      <p className={note}>Books with no progress for this long are marked Paused.</p>

      {isApp && <ReadingSettings />}

      <h2 id="reading-goals" className={section}>Reading Goal</h2>
      <ReadingGoals session={session} />

      {isApp && <>
        <h2 className={section}>Sending</h2>
        <SendingOptions session={session} />
      </>}

      <h2 className={section}>CrossPaper</h2>
      <Card className="mt-3 divide-y divide-stone-100"><CrossPaperShown session={session} /></Card>

      <h2 className={section}>Sync</h2>
      <Card className="mt-3"><LinkRow href="#/settings/services">Connected services</LinkRow></Card>
      {!isApp && <CrossPointOpds session={session} />}

      <h2 className={section}>Legal</h2>
      <Card className="mt-3"><LinkRow href="#/settings/licenses">Font licenses</LinkRow></Card>

      <Versions server={session.server} />
    </Page>
  )
}

// The switch for CrossPoint OPDS and, on the web, the account's catalogs. The app shows the
// switch on its Catalogs page, which manages the same list; onCatalogs gets the account's.
export function CrossPointOpds({ session, onCatalogs }) {
  const [data, error, reload] = useLoad(() => api.opdsSources(session), [session], `opds-sources ${session.username}@${session.server}`)
  const [v, setV] = useState(null) // the form while adding
  const [busy, setBusy] = useState(false)
  if (error && !data) return <p className="py-4 text-sm text-stone-500">Couldn&apos;t load your catalogs{reason(error)}.</p>
  if (!data) return <Loader2 className="mx-auto my-6 size-5 animate-spin text-stone-400" />
  const run = async (work) => {
    setBusy(true)
    try {
      await work()
      setV(null)
      reload()
    } catch (e) {
      notify({ error: true, title: "That didn't work", detail: e.message })
    } finally {
      setBusy(false)
    }
  }
  const set = (key) => (e) => setV({ ...v, [key]: e.target.value })
  const turn = (on) => run(async () => {
    await api.setOpds(session, on)
    // Turning it on in the app puts this device's catalogs on the account straight away; off, the account is left out.
    const list = isApp && await pullCatalogs(session)
    if (list) onCatalogs(list)
  })
  return (
    <Card className="mt-3 divide-y divide-stone-100">
      <label className={row}>
        <span className="flex-1">
          Enable CrossPoint OPDS
          <span className="block text-xs/5 text-stone-500">Combines all your catalogs into one OPDS feed you can access anywhere via CrossPoint Sync. Catalog logins are stored encrypted.</span>
        </span>
        {busy && !v ? <Loader2 className="size-5 animate-spin text-stone-400" /> : <Toggle checked={data.enabled} label="Enable CrossPoint OPDS" onChange={turn} />}
      </label>
      {data.enabled && (
        <p className="px-5 py-3 text-sm text-stone-500">
          On your reader, add this OPDS server and sign in with your sync login:
          <span className="mt-1 block font-mono text-xs break-all text-stone-800">{session.server}/opds</span>
        </p>
      )}
      {data.enabled && !isApp && data.sources.map((source) => (
        <div key={source.id} className="flex items-center gap-3 py-2 pr-2 pl-4">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-stone-800">{source.name}</p>
            <p className="truncate font-mono text-xs text-stone-500">{source.url}</p>
          </div>
          <button type="button" disabled={busy} aria-label={`Remove ${source.name}`} onClick={() => run(() => api.removeOpdsSource(session, source.id))} className="grid size-11 shrink-0 place-items-center rounded-full text-stone-500 active:bg-stone-100 disabled:opacity-50">
            <Trash2 className="size-4" />
          </button>
        </div>
      ))}
      {!data.enabled || isApp ? null : v ? (
        <form className="space-y-3 p-4" onSubmit={(e) => { e.preventDefault(); run(() => api.addOpdsSource(session, { ...v, url: v.url.trim() })) }}>
          <input className={`${field} font-mono`} aria-label="Catalog address" placeholder="https://library.example.com/opds" value={v.url} onChange={set('url')} inputMode="url" autoCapitalize="none" autoComplete="off" required />
          <input className={field} aria-label="Catalog username" placeholder="Username (if the catalog needs one)" value={v.username} onChange={set('username')} autoCapitalize="none" autoComplete="off" />
          <input className={field} aria-label="Catalog password" type="password" placeholder="Password" value={v.password} onChange={set('password')} autoComplete="off" />
          <div className="flex items-center gap-3">
            <button type="submit" disabled={busy} className="flex h-11 flex-1 items-center justify-center rounded-xl bg-brand-500 text-sm font-semibold text-white transition active:scale-[0.98] disabled:opacity-50">
              {busy ? <Loader2 className="size-4 animate-spin" /> : 'Add catalog'}
            </button>
            <button type="button" disabled={busy} onClick={() => setV(null)} className="h-11 px-3 text-sm font-medium text-stone-600">Cancel</button>
          </div>
        </form>
      ) : (
        <button type="button" onClick={() => setV({ url: '', username: '', password: '' })} className="flex w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium text-brand-600 active:bg-stone-50">
          <Server className="size-5" strokeWidth={1.75} />
          Add a catalog
        </button>
      )}
    </Card>
  )
}

// A long, rarely used card behind its title. The card's own heading repeats the title, so it is hidden.
function Fold({ title, children }) {
  return (
    <details className="group mt-3">
      <summary className="flex min-h-12 cursor-pointer list-none items-center gap-3 rounded-xl bg-surface px-5 text-base text-stone-900 [&::-webkit-details-marker]:hidden">
        <span className="flex-1">{title}</span>
        <ChevronRight className="size-4 text-stone-400 transition-transform group-open:rotate-90" />
      </summary>
      <div className="[&_h3]:hidden">{children}</div>
    </details>
  )
}

function Versions({ server }) {
  const [app] = useLoad(() => (isApp ? getVersion() : Promise.resolve(null)), [])
  const [health] = useLoad(() => (server ? api.health(server) : Promise.resolve(null)), [server], server && `health ${server}`)
  const text = [app && `App Version ${app}`, health?.version && `Server Version ${health.version}`].filter(Boolean).join(', ')
  return text && <p className="mt-8 text-center text-xs/5 text-stone-500">{text}</p>
}

function ReadingSettings() {
  return (
    <>
      <h2 className={section}>Reading</h2>
      <Card className="mt-3"><LinkRow href="#/settings/fonts">Fonts</LinkRow></Card>
    </>
  )
}

// Skipped sign-in: only what works without an account.
function GuestSettings({ theme, onSignIn }) {
  return (
    <div className="settings-page max-w-2xl px-4 pt-4 pb-8 md:px-8 md:pt-6 lg:px-12">
      <h1 className="flex min-h-11 items-center font-display text-[2.125rem]/11 font-semibold text-title md:text-4xl">Settings</h1>
      <Card className="mt-6 p-4">
        <p className="font-semibold text-stone-900">Not signed in</p>
        <p className="mt-1 text-sm/6 text-stone-500">Sign in or create an account to sync reading progress, clippings and stats from your reader.</p>
        <button type="button" onClick={onSignIn} className="mt-4 h-12 w-full rounded-2xl bg-brand-500 text-sm font-semibold text-white active:bg-brand-600">
          Sign in or create an account
        </button>
      </Card>

      {isApp && <Card className="mt-4 divide-y divide-stone-100">
        <LinkRow href="#/reader/settings">E-reader settings</LinkRow>
        <LinkRow href="#/browse/manage">Catalogs</LinkRow>
      </Card>}

      <h2 className={section}>Appearance</h2>
      <div className="mt-3"><Appearance theme={theme} /></div>

      {isApp && <>
        <ReadingSettings />
        <h2 className={section}>Sending</h2>
        <SendingOptions />
      </>}

      <h2 className={section}>Legal</h2>
      <Card className="mt-3"><LinkRow href="#/settings/licenses">Font licenses</LinkRow></Card>

      <Versions />
    </div>
  )
}

// One service's matches: which book there each synced title maps to. Fix wrong
// ones, pick one for books that didn't match, or stop syncing a book.
export function Matches({ session, id }) {
  useNativeBack('#/settings/services')
  const [conns] = useLoad(() => api.connectors(session), [session], `connectors ${session.username}@${session.server}`)
  const [books, error, reload] = useLoad(() => api.review(session, id), [session, id])
  const [picking, setPicking] = useState(null)
  const conn = conns?.connectors.find((c) => c.id === id)
  const name = conn?.name ?? id
  const service = READWISE[id] ? 'Readwise' : name
  const readwise = READWISE[id] ? conns?.connectors.filter((c) => READWISE[c.id] && c.linked) ?? [] : []

  return (
    <div className="max-w-2xl px-4 pt-6 pb-8 md:px-8 md:pt-6 lg:px-12">
      <div className="back-bar mb-6 flex h-11 items-center md:mb-0">
        <a href="#/settings/services" className="native-hide flex h-11 items-center gap-1.5 text-sm font-medium text-stone-500">
          <ArrowLeft className="size-4" /> Services
        </a>
      </div>
      <h1 className="font-display text-[2.125rem]/11 font-semibold text-title md:mt-3 md:text-4xl">{service} matches</h1>
      <p className="mt-1 text-sm/6 text-stone-500">Which book on {service} each title you read maps to. Fix any that matched wrong.</p>
      {books && <OfflineNote />}
      {readwise.length > 1 && <Tabs route="settings" tabs={readwise.map((c) => [c.id, c.name])} tab={id} />}

      {error && !books ? (
        error.unreachable ? <ErrorNote error={error} /> : <p className="py-6 text-sm text-stone-500">Couldn&apos;t load matches ({error.message}).</p>
      ) : !books ? (
        <Card className="mt-4 divide-y divide-stone-100">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="space-y-2 px-4 py-3">
              <Bone className="h-4 w-2/3" />
              <Bone className="h-3 w-1/3" />
            </div>
          ))}
        </Card>
      ) : !books.length ? (
        <EmptyState icon={ListChecks} title="Nothing to match yet" note="Read something on your reader and it shows up here." />
      ) : (
        <Card className="mt-4 divide-y divide-stone-100">
          {books.map((b) => (
            <div key={b.document} className="px-4 py-3">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-stone-900">{b.title || <span className="font-mono">{b.document.slice(0, 12)}…</span>}</p>
                  <p className="truncate text-xs text-stone-500">
                    {b.author && `${b.author} · `}
                    {b.matched ? (
                      <span className="text-emerald-700">{b.source === 'manual' ? 'Matched by you' : 'Matched'}</span>
                    ) : isOff(b) ? (
                      'Not syncing'
                    ) : (
                      <span className="text-amber-700">Not matched</span>
                    )}
                  </p>
                  {b.push_note && <p className="mt-1 text-xs text-amber-700">{b.push_note}</p>}
                </div>
                <button
                  type="button"
                  onClick={() => setPicking(picking === b.document ? null : b.document)}
                  className="h-8 shrink-0 rounded-full px-3 text-sm font-semibold text-brand-600 ring-1 ring-brand-200 active:bg-brand-50"
                >
                  {picking === b.document ? 'Cancel' : b.matched ? 'Change' : 'Match'}
                </button>
              </div>
              {picking === b.document && (
                <Picker
                  session={session}
                  id={id}
                  name={name}
                  book={b}
                  off={isOff(b)}
                  onDone={() => {
                    setPicking(null)
                    reload()
                  }}
                />
              )}
            </div>
          ))}
        </Card>
      )}
    </div>
  )
}

// Set by the user not to sync to the service.
export const isOff = (m) => !!m && !m.matched && m.source === 'manual'

// Finds and saves a book's match on a service. Without an id it waits: the native sheet picks the service first.
export function useMatchPicker({ session, id, name, book, off, onDone }) {
  const [reading] = useLoad(() => (id ? api.candidates(session, id).catch(() => []) : Promise.resolve([])), [session, id], `candidates ${id}`)
  const [q, setQ] = useState(book.title ?? '')
  const [searchError, setSearchError] = useState(null)
  const [results, setResults] = useState(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(null)
  const [service, setService] = useState(id)
  if (service !== id) { // Nothing of the last service may stay, not even for a moment.
    setService(id)
    setQ(book.title ?? '')
    setSearchError(null)
    setResults(null)
    setBusy(false)
    setFailed(null)
  }
  const latest = useRef(0)
  const saves = useRef(0)
  async function search(text) {
    const run = ++latest.current
    setSearchError(null)
    if (!text.trim()) return setResults([])
    setResults(null)
    try {
      const found = await api.searchConnector(session, id, text.trim())
      if (run === latest.current) setResults(found)
    } catch (error) {
      if (run !== latest.current) return
      setSearchError(error.message)
      setResults([])
    }
  }
  useEffect(() => {
    if (!id) return
    if (book.title) search(book.title)
    else setResults([])
    return () => { latest.current++; saves.current++ }
  }, [id]) // eslint-disable-line react-hooks/exhaustive-deps
  // pick: a book there, or null to turn syncing this book off, or on again.
  async function choose(pick) {
    const run = ++saves.current
    setBusy(true)
    setFailed(null)
    try {
      await (off && !pick ? api.clearMatch(session, id, book.document) : api.setMatch(session, id, book.document, pick))
      notify({
        title: pick ? `Matched to ${pick.title}` : off ? `${book.title || 'Book'} syncs to ${name} again` : `${book.title || 'Book'} won't sync to ${name}`,
      })
      onDone()
    } catch (e) {
      notify({
        error: true,
        title: "Couldn't save the match",
        detail: e.message,
      })
      if (run !== saves.current) return // another service is open by now
      setFailed(e.message)
      setBusy(false)
    }
  }
  return { reading, q, setQ, search, searchError, results, busy, failed, choose, toggle: off ? 'Sync this book again' : "Don't sync this book" }
}

export function Picker({ session, id, name, book, off, onDone }) {
  const { reading, q, setQ, search, searchError, results, busy, choose, toggle } = useMatchPicker({ session, id, name, book, off, onDone })
  const rows = (list) =>
    list.map((c) => (
      <button
        key={c.externalId}
        type="button"
        disabled={busy}
        onClick={() => choose(c)}
        className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left active:bg-stone-50 md:hover:bg-stone-50"
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-stone-900">{c.title}</span>
          {c.author && <span className="block truncate text-xs text-stone-500">{c.author}</span>}
        </span>
        <span className="text-xs font-semibold text-brand-600">Use</span>
      </button>
    ))
  const group = 'mt-3 px-2 text-[0.65rem] font-semibold tracking-wider text-stone-400 uppercase'

  return (
    <div className="mt-3 rounded-xl bg-stone-50 p-2">
      {reading?.length > 0 && (
        <>
          <p className={group}>Currently reading</p>
          {rows(reading)}
        </>
      )}
      <p className={group}>Results</p>
      {searchError ? (
        <p role="alert" className="px-2 py-2 text-sm text-red-700">{searchError}</p>
      ) : results === null ? (
        <Loader2 className="mx-auto my-3 size-4 animate-spin text-stone-400" />
      ) : results.length ? (
        rows(results)
      ) : (
        <p className="px-2 py-2 text-sm text-stone-500">No matches found.</p>
      )}
      <form
        className="mt-2 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          search(q)
        }}
      >
        <input className={`${field} bg-surface`} placeholder={`Search ${name}`} value={q} onChange={(e) => setQ(e.target.value)} />
        <button aria-label="Search" className="grid size-11 shrink-0 place-items-center rounded-xl bg-brand-500 text-white">
          <Search className="size-4" />
        </button>
      </form>
      <button type="button" disabled={busy} onClick={() => choose(null)} className="mt-2 w-full py-2 text-sm font-medium text-stone-500">
        {toggle}
      </button>
    </div>
  )
}
