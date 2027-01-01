import { useEffect, useId, useRef, useState } from 'react'
import { impactFeedback } from '@tauri-apps/plugin-haptics'
import { ArrowLeft, CalendarDays, ChevronRight, ChevronsUpDown, Copy, MoreHorizontal, PenLine, Split, Trash2, Image as ImageIcon, Laptop, Loader2, Merge, Quote, Search, Smartphone, Star } from 'lucide-react'
import { api, isApp, readerKey, untitled } from './api.js'
import { isIosApp, renderCard, renderProgressCard } from './shareCard.js'
import { android } from './navIcons.js'
import { crossPaperCredit } from './crossPaperAttribution.js'
import { isPace, moodEmoji } from './moods.js'
import ShareSheet from './ShareSheet.jsx'
import ClippingNoteEditor, { AddNote, SavedNote } from './ClippingNoteEditor.jsx'
import { useNativeBack, useNativeButton } from './tabbar.js'
import { nativeSheets, useDataUrls, useNativeMenu, useNativeSheet } from './nativeSheet.js'
import { ReadButton, ReaderSheet, TopRead, bookFiles, catalogSearchHref, fileBook, isCopyOf, rememberCover, removeFiles, useLocalEpub, useNewFile, usePhoneFiles } from './ReadBook.jsx'
import { savedPlace } from './epub/position.js'
import SpotifyCard from './SpotifyCard.jsx'
import AbsCard from './AbsCard.jsx'
import { isOff, Picker, useMatchPicker } from './Settings.jsx'
import { STATUS, ActionSheet, Card, Chip, Cover, EmptyState, ErrorNote, MenuList, OfflineNote, ProgressBar, ShareIcon, Sheet, Spinner, ViaHardcover, ago, copyText, duration, haptic, notify, pct, useLoad } from './ui.jsx'

const date = (unix, opts) =>
  unix ? new Date(unix * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', ...opts }) : null
// CrossInk stats dates are calendar dates sent as UTC midnight: show them in UTC so they don't slip a day.
const calendarDate = (unix) => date(unix, { timeZone: 'UTC' })

export const RATING_WORDS = ['Not for me', 'It was okay', 'Liked it', 'Really liked it', 'Loved it']

// One queue per book, outside the component: closing and reopening a rating sheet must not
// let a newer save overtake an older one, since the server keeps whichever arrives last.
const ratingSaves = new Map()
const lastTap = new Map() // per account and book: only the newest tap reports back, even from a closed sheet
const accepted = new Map() // per account and book: the last rating the server accepted in the current run of saves
// Keyed by account and book: the same book in another account has its own saves.
const ratingKey = (session, document) => `${session?.server ?? ''}\n${session?.username ?? ''}\n${document}`
function saveRating(session, key, document, rating) {
  if (!ratingSaves.has(key)) accepted.delete(key)
  const save = (ratingSaves.get(key) ?? Promise.resolve()).catch(() => {}).then(() => api.setRating(session, document, rating))
  ratingSaves.set(key, save)
  save.finally(() => { if (ratingSaves.get(key) === save) ratingSaves.delete(key) }).catch(() => {})
  return save
}

// Saves the user's rating, rolling back on failure. Shared by StarRating and the native rating sheet.
export function useRating(session, book, onChange) {
  // 0 is no rating: StoryGraph exports unrated books as 0.
  const saved = book.user_rating || null
  const [value, setValue] = useState(saved)
  const [announce, setAnnounce] = useState('')
  const [error, setError] = useState(null) // also a toast, which a native sheet covers
  const saving = useRef(0)
  const docShown = useRef(book.document)
  docShown.current = book.document
  const confirmed = useRef(saved) // the last rating the server accepted: failures roll back to it
  useEffect(() => {
    // A reload that started before a tap still being saved carries an older rating: the tap wins.
    if (ratingSaves.has(ratingKey(session, book.document))) return
    setValue(saved)
    confirmed.current = saved
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.document, saved])
  // Leaving the book or closing the sheet: late results must not touch what is shown next.
  useEffect(() => () => { saving.current++ }, [book.document])
  const whole = value === null ? null : Math.max(1, Math.floor(value))
  async function rate(n) {
    const next = whole === n ? null : n // the checked star clears, also for an imported 3.5
    setValue(next)
    setError(null)
    const seq = ++saving.current
    const doc = book.document
    const key = ratingKey(session, doc)
    const tap = {}
    lastTap.set(key, tap)
    // here: still the control's newest tap, on screen. A closed sheet still reports the
    // result to its parent and shows a failure, but leaves the screen alone.
    const outcome = () => ({ latest: lastTap.get(key) === tap, here: seq === saving.current })
    try {
      await saveRating(session, key, doc, next)
      accepted.set(key, next)
      if (docShown.current === doc) confirmed.current = next // saves land in tap order, so each success is the server's value
      const { latest, here } = outcome()
      if (!latest) return // a later tap owns the outcome
      if (here) setValue(next)
      if (here) setAnnounce(next ? `Rated ${next} star${next > 1 ? 's' : ''}, ${RATING_WORDS[next - 1]}` : 'Rating cleared')
      onChange?.(next, here)
    } catch (err) {
      const { latest, here } = outcome()
      if (!latest) return
      // A save from a closed sheet may have landed since this sheet opened.
      const back = accepted.has(key) ? accepted.get(key) : confirmed.current
      if (here) { setValue(back); setError(err.message) }
      if (accepted.has(key)) onChange?.(back, false)
      notify({ error: true, title: "Couldn't save your rating", detail: err.message })
    }
  }
  return { value, whole, announce, error, rate }
}

// The user's own rating: tap a star to set it, tap the same star again to clear it.
// Imported halves and quarters show as partly filled stars. One Tab stop; arrow keys
// move between stars, Enter or Space saves. Only a mouse hover previews: focus (keyboard,
// VoiceOver) must not look like a saved rating.
// centered: on a phone the stars stand in the middle, with the label below them.
export function StarRating({ session, book, onChange, centered = false }) {
  const { value, whole, announce, rate } = useRating(session, book, onChange)
  const [hover, setHover] = useState(null)
  const [pop, setPop] = useState(null)
  const stars = useRef([])
  function tap(n) {
    setHover(null) // a tap leaves focus (and WebKit's emulated hover) on the star
    setPop(whole === n ? null : n)
    rate(n)
  }
  const shown = hover ?? value ?? 0
  function onKeyDown(e) {
    const at = stars.current.indexOf(document.activeElement) + 1
    const to = { ArrowRight: at + 1, ArrowUp: at + 1, ArrowLeft: at - 1, ArrowDown: at - 1, Home: 1, End: 5 }[e.key]
    if (!to || at === 0) return
    e.preventDefault()
    stars.current[Math.min(5, Math.max(1, to)) - 1]?.focus()
  }
  const words = hover ? RATING_WORDS[hover - 1] : whole ? RATING_WORDS[whole - 1] : 'Tap to rate'
  return (
    // The label moves under the stars when they fill the line.
    <div className={`flex flex-wrap items-center gap-x-1 max-[479px]:-mt-1.5 ${centered ? 'max-md:flex-col' : ''}`}>
      {/* Read first, so VoiceOver hears the saved rating without finding the checked star. */}
      <span className="sr-only">{value ? `Your rating: ${value} of 5 stars, ${RATING_WORDS[whole - 1]}` : 'Not rated yet'}</span>
      <div role="radiogroup" aria-label="Your rating" className={`-ml-2.5 flex ${centered ? 'max-md:ml-0' : ''}`} onMouseLeave={() => setHover(null)} onKeyDown={onKeyDown}>
        {[1, 2, 3, 4, 5].map((n) => {
          const fill = Math.min(1, Math.max(0, shown - (n - 1)))
          return (
            <button
              key={n}
              ref={(el) => { stars.current[n - 1] = el }}
              type="button"
              role="radio"
              tabIndex={n === (whole ?? 1) ? 0 : -1}
              aria-checked={whole === n}
              aria-label={whole === n ? `${n} star${n > 1 ? 's' : ''}, ${RATING_WORDS[n - 1]}, tap again to clear` : `Rate ${n} star${n > 1 ? 's' : ''}, ${RATING_WORDS[n - 1]}`}
              onMouseEnter={() => setHover(n)}
              onClick={() => tap(n)}
              className={`relative grid size-11 place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-brand-500/60 motion-safe:transition motion-safe:active:scale-90`}
            >
              <Star aria-hidden className="size-6 text-star-empty" strokeWidth={1.5} />
              <span
                aria-hidden
                className={`absolute inset-0 grid place-items-center motion-safe:transition-transform motion-safe:duration-300 ${pop !== null && n <= pop ? 'motion-safe:scale-110' : ''}`}
                style={{ transitionDelay: `${(n - 1) * 30}ms` }}
                onTransitionEnd={() => setPop(null)}
              >
                {/* Clipped at the star's own size, so 3.25 fills a quarter of the star. */}
                <span className="block size-6" style={{ clipPath: `inset(0 ${(1 - fill) * 100}% 0 0)` }}>
                  <Star className={`size-6 ${hover ? 'text-amber-400' : 'text-amber-500'}`} fill="currentColor" strokeWidth={1.5} />
                </span>
              </span>
            </button>
          )
        })}
      </div>
      <span aria-hidden className={`whitespace-nowrap text-xs max-[479px]:leading-3.5 ${centered ? 'max-md:-mt-1' : ''} ${hover || value ? 'font-medium text-stone-700' : 'text-stone-500'}`}>{words}</span>
      <span aria-live="polite" className="sr-only">{announce}</span>
    </div>
  )
}

// The reading status, with what is passed in beside it.
function StatusPicker({ session, book, onChange, children }) {
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState(null)
  async function pick(id) {
    setBusy(id)
    setError(null)
    try {
      await api.setStatus(session, book.document, id)
      onChange()
    } catch (err) {
      setError(err.message || "Couldn’t update reading status. Try again.")
    } finally {
      setBusy(null)
    }
  }
  return (
    <>
      <div className="flex items-center justify-between gap-4">
        <span className="relative flex shrink-0 items-center">
          <select
            aria-label="Reading status"
            value={book.status ?? ''}
            disabled={busy !== null}
            onChange={(e) => pick(e.target.value)}
            className="field-sizing-content min-h-11 appearance-none rounded-lg bg-transparent pr-5 text-base font-semibold text-brand-700 disabled:opacity-60"
          >
            {!book.status && <option value="">Not started</option>}
            {STATUS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
          <ChevronsUpDown aria-hidden="true" className="pointer-events-none absolute right-0 size-4 text-stone-500" />
        </span>
        <span className="min-w-0 truncate text-sm text-stone-500 tabular-nums">{children}</span>
      </div>
      {busy && <p role="status" className="mb-2 text-sm text-stone-500">Saving status…</p>}
      {error && <p role="alert" className="mb-2 text-sm text-red-700">{error}</p>}
    </>
  )
}

// Device stats (CrossInk) when present, else what the sync history shows.
// Tablet/desktop layout? (Tailwind's md breakpoint.)
const wideQuery = window.matchMedia('(min-width: 48rem)')
function useWide() {
  const [wide, setWide] = useState(wideQuery.matches)
  useEffect(() => {
    const on = () => setWide(wideQuery.matches)
    wideQuery.addEventListener('change', on)
    return () => wideQuery.removeEventListener('change', on)
  }, [])
  return wide
}

function Stats({ session, doc, aliases, activity: a, wide = false, revision = 0 }) {
  // Merging or separating copies changes which stats count, so refetch then.
  const [data] = useLoad(() => api.bookStats(session, doc), [session, doc, aliases?.join(), revision], `bookstats:${doc}`)
  const c = data?.combined
  let cells
  if (c?.sessions) {
    cells = [
      ['Time read', duration(c.seconds)],
      ['Sessions', c.sessions],
      ['Pages turned', c.pages],
      // Dates set by hand win over the device's; without a device date, the synced one.
      ['Started', a?.start_manual || !c.start_date ? date(a?.started_at) : calendarDate(c.start_date)],
      ['Finished', a?.finish_manual || !c.finished_date ? date(a?.finished_at) : calendarDate(c.finished_date)],
    ]
  } else if (a) {
    const days = a.days_to_finish ?? (a.started_at && (!a.completed || a.finished_at) ? Math.max(1, Math.round(((a.finished_at ?? Date.now() / 1000) - a.started_at) / 86400)) : null)
    cells = [
      ['Print pages', a.page_count && a.pages_read != null ? `${a.pages_read} of ${a.page_count}` : 'Unknown'],
      [a.completed || a.finished_at ? 'Took' : 'Reading for', days == null ? null : `${days} ${days === 1 ? 'day' : 'days'}`],
      [a.start_manual ? 'Started' : 'First synced', date(a.started_at)],
      ['Finished', date(a.finished_at)],
    ]
  } else return null
  cells = cells.filter(([, v]) => v)
  return (
    <Card className={`mt-4 gap-px overflow-hidden bg-stone-100 ${wide ? 'flex flex-wrap' : 'grid grid-cols-2'}`}>
      {cells.map(([l, v]) => (
        <div key={l} className={`bg-surface py-3 ${wide ? 'min-w-fit flex-1 px-3 whitespace-nowrap lg:px-4' : 'px-4 last:odd:col-span-2'}`}>
          <p className="text-xs font-medium text-stone-500">{l}</p>
          <p className="mt-1 text-base text-stone-800">{v}</p>
        </div>
      ))}
    </Card>
  )
}

// A clipping's share card: the quote with its book's cover, title and author.
export function ClipShare({ session, book, clip, onClose }) {
  const meta = { quote: clip.text, title: book.title || book.filename || 'Untitled book', author: book.author, chapter: clip.chapter, note: clip.note, ...(clip.source ? { source: clip.source } : {}) }
  return (
    <ShareSheet
      heading="Share clipping"
      clipping
      meta={meta}
      renderKey={clip.id}
      onClose={onClose}
      render={async (sharedMeta) => {
        const coverUrl = book.cover_url ?? (await api.cover(session, book.document).then((r) => r.url, () => null))
        return renderCard({ ...sharedMeta, coverUrl })
      }}
    />
  )
}

// What the reading-progress card shows, from the book, its sync activity and its
// device stats (`stats` is /stats/books/:document's answer, or null).
export function progressCard(book, a, stats) {
  const c = stats?.combined
  const finished = book.status === 'finished'
  const progress = finished ? 1 : (book.percentage ?? 0)
  const total = a?.page_count ?? book.page_count
  // From the shown percentage, not activity's pages_read (the furthest ever reached), so a reread matches.
  const read = total ? Math.round(progress * total) : null
  // The freshest device's own estimate of the time left.
  const eta = [...(stats?.devices ?? [])].sort((x, y) => y.updated_at - x.updated_at).find((d) => d.stats?.eta > 0)?.stats.eta
  const started = a?.start_manual ? a.started_at : c?.start_date || a?.started_at
  // Dates set by hand win over the device's, as on the book's page.
  const deviceEnd = !a?.finish_manual && c?.finished_date
  const end = finished ? deviceEnd || a?.finished_at : Date.now() / 1000
  const days = started && end ? Math.max(1, Math.round((end - started) / 86400)) : null
  const tiles = [
    c?.seconds > 0 && ['time read', duration(c.seconds)],
    days && [finished ? 'days to finish' : 'days reading', days.toLocaleString()],
    c?.sessions > 0 && ['sessions', c.sessions.toLocaleString()],
    c?.avg_fwd > 0 && ['per page', c.avg_fwd < 60 ? `${c.avg_fwd}s` : duration(c.avg_fwd)],
    !c?.sessions && started && ['started', date(started, { year: undefined })],
  ].filter(Boolean)
  return {
    title: book.title || book.filename || 'Untitled book',
    author: book.author,
    series: seriesLabel(book),
    progress,
    ...(finished ? { label: 'Finished', caption: end ? `on ${deviceEnd ? calendarDate(end) : date(end)}` : '' } : {}),
    pages: !total ? null : finished ? `${total.toLocaleString()} pages` : `Page ${Math.min(read, total).toLocaleString()} of ${total.toLocaleString()}`,
    left: eta && !finished ? `${duration(eta)} left` : null,
    tiles,
    moods: (book.moods ?? []).filter((m) => !isPace(m)).slice(0, 3),
  }
}

// A reading or finished book's progress card, straight to the native share sheet where it can.
function ProgressShare({ session, book, activity, onClose }) {
  const title = book.title || book.filename || 'Untitled book'
  const finished = book.status === 'finished'
  const meta = {
    title,
    author: book.author,
    postTitle: `${finished ? 'Finished' : 'Currently reading'} ${title}`,
    fileName: `${title} ${finished ? 'finished' : 'progress'}.png`,
    text: `${finished ? 'Finished' : `${pct(book.percentage ?? 0)} through`} ${title}${book.author ? ` by ${book.author}` : ''}. Tracked with CrossPoint Sync.`,
  }
  return (
    <ShareSheet
      heading={finished ? 'Share your finished book' : 'Share your progress'}
      meta={meta}
      renderKey={`${book.document}-${book.status}-${book.percentage}`}
      onClose={onClose}
      autoShare
      render={async () => {
        const [coverUrl, stats] = await Promise.all([
          book.cover_url ?? api.cover(session, book.document).then((r) => r.url, () => null),
          api.bookStats(session, book.document).catch(() => null),
        ])
        return renderProgressCard({ ...progressCard(book, activity, stats), coverUrl })
      }}
    />
  )
}

// Touch: press and hold a clipping for its menu (desktop uses ClipMenu). One press at a time, so one timer.
let holdTimer
export function ClipCard({ clip, onShare, onDelete, children }) {
  const [menu, setMenu] = useState(null) // where the finger is while open, from the corner of the card too
  const [held, setHeld] = useState(false)
  const close = () => setMenu(null)
  const stop = () => { clearTimeout(holdTimer); setHeld(false) }
  const entries = [
    { id: 'copy', title: 'Copy', Icon: Copy, sfSymbol: 'doc.on.doc', run: () => copyText(clip.text, 'Clipping copied') },
    { id: 'share', title: 'Share', Icon: ShareIcon, sfSymbol: 'square.and.arrow.up', run: () => onShare(clip) },
    { id: 'delete', title: 'Delete', Icon: Trash2, sfSymbol: 'trash', destructive: true, run: () => onDelete(clip) },
  ]
  const native = useNativeMenu(menu && { x: menu.x, y: menu.y, width: 1, height: 1 }, entries, close)
  return (
    <article
      // Shrinks while held and springs back as the menu opens. The delay leaves out taps and scrolls.
      className={`group relative flex flex-col rounded-xl bg-surface motion-safe:transition-[scale] pointer-coarse:select-none [-webkit-touch-callout:none] ${menu ? 'z-10' : ''} ${held ? 'motion-safe:scale-[0.96] delay-150 duration-350 ease-out' : 'duration-300 ease-[cubic-bezier(0.34,1.56,0.64,1)]'}`}
      onPointerDown={({ pointerType, clientX: x, clientY: y, currentTarget }) => {
        stop()
        if (pointerType === 'mouse' || menu) return
        const card = currentTarget.getBoundingClientRect()
        setHeld(true)
        holdTimer = setTimeout(() => {
          setHeld(false)
          haptic(() => impactFeedback('medium'))
          // Centered under the finger, as far as the card goes.
          setMenu({ x, y, top: y - card.top, right: Math.max(0, Math.min(card.width - 176, card.right - x - 88)) })
        }, 500)
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop} // fires when a touch turns into a scroll
    >
      {children}
      {menu && !native && (
        <div className="absolute" style={{ top: menu.top, right: menu.right }}>
          <MenuList entries={entries} onClose={close} width="w-44" place={menu.y > window.innerHeight / 2 ? 'bottom-4' : 'top-4'} />
        </div>
      )}
    </article>
  )
}

// Desktop: a ⋯ button on hover with the clip's actions.
export function ClipMenu({ onDelete }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={`relative hidden md:block ${open ? '' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'}`}>
      <button
        type="button"
        aria-label="Clip actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="grid size-8 place-items-center rounded-full text-stone-500 hover:bg-stone-100"
      >
        <MoreHorizontal className="size-5" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          <div role="menu" className="absolute top-9 right-0 z-30 w-44 overflow-hidden rounded-xl bg-surface shadow-lg ring-1 ring-stone-950/10">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false)
                onDelete()
              }}
              className="flex w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium text-red-600 hover:bg-stone-50"
            >
              <Trash2 className="size-4" /> Delete clip
            </button>
          </div>
        </>
      )}
    </div>
  )
}

export function DeleteClip({ session, clip, document, onDone, onClose }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null) // also a toast, which a native sheet covers
  async function remove() {
    setBusy(true)
    setError(null)
    try {
      await api.deleteClipping(session, document, clip.id)
      onDone()
    } catch (e) {
      setBusy(false)
      setError(e.message)
      notify({ error: true, title: "Couldn't delete the clip", detail: e.message })
    }
  }
  const native = useNativeSheet(useId(), {
    title: 'Delete this clip?',
    rows: [
      { id: 'clip', kind: 'text', label: clip.text.length > 160 ? clip.text.slice(0, 160).trimEnd() + '…' : clip.text },
      error && { id: 'error', kind: 'text', label: error, destructive: true },
      { id: 'delete', kind: 'submit', label: 'Delete', destructive: true, disabled: busy },
      { id: 'cancel', label: 'Cancel', button: true },
    ].filter(Boolean),
  }, { onSubmit: remove, onRow: onClose, onDismiss: onClose })
  if (native) return null
  return (
    <Sheet title="Delete this clip?" onClose={onClose}>
      <blockquote className="mt-3 line-clamp-3 border-l-2 border-brand-300 pl-3 font-serif text-[0.95rem]/relaxed text-stone-600 italic">{clip.text}</blockquote>
      <div className="mt-5 grid gap-2">
        <button disabled={busy} onClick={remove} className="h-12 rounded-xl bg-red-600 text-base font-semibold text-white active:bg-red-700 disabled:opacity-60">
          Delete
        </button>
        <button onClick={onClose} className="h-12 rounded-xl bg-surface text-base font-semibold text-stone-700 ring-1 ring-stone-950/10 active:bg-stone-100">
          Cancel
        </button>
      </div>
    </Sheet>
  )
}

function Clippings({ session, book, revision = 0 }) {
  const [items, error, reload, , , , updateMemo] = useLoad(() => api.clippings(session, book.document), [session, book.document, revision], `clips:${book.document}`, undefined, { retries: 2 })
  // The reader over this page saved or removed one.
  useEffect(() => {
    window.addEventListener('crosspoint-clippings-saved', reload)
    return () => window.removeEventListener('crosspoint-clippings-saved', reload)
  }, [reload])
  const activeDocument = useRef(book.document)
  activeDocument.current = book.document
  const [sharing, setSharing] = useState(null)
  const [deleting, setDeleting] = useState(null)
  const [editing, setEditing] = useState(null)
  const editSequence = useRef(0)
  const openNoteEditor = (clip) => setEditing({ ...clip, document: book.document, instance: ++editSequence.current })
  const savedNote = (saved, clip) => {
    const applySaved = (current) => current?.map((item) => item.id === clip.id && (item.revision ?? 0) <= (saved.revision ?? 0) ? { ...item, ...saved } : item)
    updateMemo?.(`clips:${clip.document}`, applySaved)
    if (clip.document === activeDocument.current) reload()
    updateMemo?.(`clippings:${session.username}`, (current) => current?.map((item) => item.id === clip.id && item.document === clip.document && (item.revision ?? 0) <= (saved.revision ?? 0) ? { ...item, ...saved } : item))
    setEditing((current) => current?.instance === clip.instance ? null : current)
  }
  if (error) return <ErrorNote error={error} />
  if (!items) return <Spinner />
  if (!items.length) {
    return (
      <EmptyState compact icon={Quote} title="No clippings from this book yet">
        Highlight passages on your reader and they collect here.
      </EmptyState>
    )
  }
  // Consecutive clippings under the same chapter share a heading.
  const chapters = []
  for (const c of items) {
    const last = chapters.at(-1)
    if (last && (!c.chapter || c.chapter === last.chapter)) last.clips.push(c)
    else chapters.push({ chapter: c.chapter, clips: [c] })
  }
  return (
    <div className="space-y-3">
      {chapters.map(({ chapter, clips }) => (
        <div key={clips[0].id}>
          {chapter && <p className="mt-5 mb-2 text-sm font-medium text-stone-500">{chapter}</p>}
          <div className="grid gap-4 md:grid-cols-2 md:gap-5">
            {clips.map((c) => (
              <ClipCard key={c.id} clip={c} onShare={setSharing} onDelete={setDeleting}>
                <div className="p-5">
                <div className="-mt-3 -mr-3 flex items-center justify-between gap-2">
                  <p className="min-w-0 py-3 text-xs text-pretty text-stone-500">{[c.source && crossPaperCredit(c.source), date(c.created_at)].filter(Boolean).join(' · ')}</p>
                  <div className="flex shrink-0 items-center">
                    <ClipMenu onDelete={() => setDeleting(c)} />
                    <button onClick={() => setSharing(c)} className="grid size-11 place-items-center rounded-full text-brand-600 active:bg-stone-100" aria-label="Share clipping" title="Share clipping">
                      <ShareIcon className="size-4.5" />
                    </button>
                  </div>
                </div>
                <blockquote className="font-serif text-lg/relaxed text-stone-800">
                  {c.text}
                </blockquote>
                {!c.note && !(editing?.id === c.id && editing.document === book.document) && <AddNote onClick={() => openNoteEditor(c)} />}
                </div>
                <div className="mt-auto">
                  {editing?.id === c.id && editing.document === book.document ? <ClippingNoteEditor key={editing.instance} session={session} clip={editing} onClose={() => setEditing((current) => current?.instance === editing.instance ? null : current)} onDone={(saved) => savedNote(saved, editing)} />
                    : c.note && <SavedNote note={c.note} onEdit={() => openNoteEditor(c)} />}
                </div>
              </ClipCard>
            ))}
          </div>
        </div>
      ))}
      {sharing && <ClipShare session={session} book={book} clip={sharing} onClose={() => setSharing(null)} />}
      {deleting && (
        <DeleteClip
          session={session}
          clip={deleting}
          document={book.document}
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

// Letters, marks and digits of every script: an ASCII-only pattern reduces Japanese titles to their
// digits, and dropping marks merges Thai or Hindi words that differ only in a tone or vowel sign.
export const norm = (s) => (s ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()
// Same normalized title (and author when both have one): probably the same book synced twice.
export const looksLikeSame = (a, b) =>
  a.document !== b.document && norm(a.title) && norm(a.title) === norm(b.title) && (!a.author || !b.author || norm(a.author) === norm(b.author))

// First book that looks like another copy of itself, in one pass: per title, how many books
// have each author and how many have none (looksLikeSame's rules, without comparing every pair).
export function firstDuplicate(books) {
  const byTitle = new Map()
  for (const b of books) {
    const t = norm(b.title)
    if (!t) continue
    if (!byTitle.has(t)) byTitle.set(t, { size: 0, noAuthor: 0, authors: new Map() })
    const g = byTitle.get(t)
    g.size++
    if (!b.author) g.noAuthor++
    else g.authors.set(norm(b.author), (g.authors.get(norm(b.author)) ?? 0) + 1)
  }
  return books.find((b) => {
    const g = byTitle.get(norm(b.title))
    if (!g || g.size < 2) return false
    return !b.author || g.noAuthor > 0 || g.authors.get(norm(b.author)) > 1
  })
}

export const field =
  'h-11 w-full rounded-xl bg-surface px-3 text-base text-stone-900 ring-1 ring-stone-950/10 outline-none placeholder:text-stone-400 focus:ring-2 focus:ring-brand-500/60'

function CoverPicker({ session, book, onDone, onClose }) {
  const [q, setQ] = useState('')
  const [search, setSearch] = useState('')
  const [url, setUrl] = useState('')
  const [items, error] = useLoad(() => api.coverCandidates(session, book.document, search), [session, book.document, search])
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(null)
  async function choose(patch) {
    setBusy(true)
    setFailed(null)
    try {
      await api.setInfo(session, book.document, patch)
      rememberCover(book.document, patch.cover_url)
      onDone()
    } catch (e) {
      setFailed(e.message)
      notify({ error: true, title: "Couldn't change the cover", detail: e.message })
    } finally {
      setBusy(false)
    }
  }
  const link = /^https?:\/\//.test(url.trim()) && url.trim()
  const images = useDataUrls(items?.map((c) => c.url) ?? [])
  const loaded = items?.filter((c) => images[c.url]) ?? []
  const native = useNativeSheet(useId(), {
    title: 'Choose a cover',
    rows: [
      { id: 'q', kind: 'search', label: `Search a different title (${book.title})`, placeholder: `Search a different title (${book.title})`, value: q, keyboard: 'plain' },
      (failed || error) && { id: 'error', kind: 'text', label: failed || error.message || "Couldn't load covers", destructive: true },
      items?.length === 0 && { id: 'empty', kind: 'text', label: 'No covers found', detail: 'Try another search, or paste an image link.' },
      loaded.length > 0 && { id: 'covers', kind: 'grid', label: 'Covers', items: loaded.map((c) => ({ id: `cover:${c.url}`, image: images[c.url], label: c.source })) },
      { id: 'url', kind: 'textfield', label: 'Or paste an image link', placeholder: 'Or paste an image link', value: url, keyboard: 'url', actionLabel: 'Use' },
      { id: 'auto', label: 'Use automatic cover', link: true, disabled: busy },
    ].filter(Boolean),
  }, {
    onField: (id, v) => (id === 'q' ? setQ(v) : setUrl(v)),
    onRow: (id) => !busy && (id !== 'url' || link) && choose({ cover_url: id === 'auto' ? null : id === 'url' ? link : id.slice('cover:'.length) }),
    onDismiss: onClose,
  })
  // The native search runs as you type, after a pause.
  useEffect(() => {
    if (!native) return
    const t = setTimeout(() => setSearch(q.trim()), 500)
    return () => clearTimeout(t)
  }, [native, q])
  if (native) return null
  return (
    <Sheet title="Choose a cover" onClose={onClose}>
      <form
        className="mt-4 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          setSearch(q.trim())
        }}
      >
        <input className={field} value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search a different title (${book.title})`} enterKeyHint="search" />
      </form>
      {error ? (
        <p className="mt-4 text-sm text-red-600">{error.message}</p>
      ) : !items ? (
        <Spinner />
      ) : items.length === 0 ? (
        <EmptyState compact icon={ImageIcon} title="No covers found">
          Try another search, or paste an image link.
        </EmptyState>
      ) : (
        <div className="mt-4 grid grid-cols-3 gap-3 sm:grid-cols-4">
          {items.map((c) => (
            <button key={c.url} disabled={busy} onClick={() => choose({ cover_url: c.url })} className="group text-left">
              <img src={c.url} alt="" loading="lazy" className="aspect-[2/3] w-full rounded-md object-cover shadow-sm ring-1 ring-stone-950/10 group-active:scale-[0.98]" />
              <p className="mt-1 truncate text-[0.7rem] text-stone-500">{c.source}</p>
            </button>
          ))}
        </div>
      )}
      <form
        className="mt-5 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (/^https?:\/\//.test(url.trim())) choose({ cover_url: url.trim() })
        }}
      >
        <input className={field} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Or paste an image link" inputMode="url" autoCapitalize="none" />
        <button disabled={busy} className="h-11 shrink-0 rounded-xl bg-brand-500 px-4 text-sm font-semibold text-white disabled:opacity-60">
          Use
        </button>
      </form>
      <button disabled={busy} onClick={() => choose({ cover_url: null })} className="mt-3 w-full py-2 text-sm font-medium text-stone-500 active:text-stone-800">
        Use automatic cover
      </button>
    </Sheet>
  )
}

function MergePicker({ session, book, books, onDone, onClose }) {
  const [selected, setSelected] = useState(null)
  const [stats, setStats] = useState(true)
  const [query, setQuery] = useState('')
  // Syncs with no title or filename (e.g. KOReader on a binary hash) are hidden from
  // the library; list them here, newest first, so they can be folded into the real book.
  const [untitled] = useLoad(() => api.untitledBooks(session).catch(() => []), [session], 'untitled books')
  const others = books
    .filter((b) => b.document !== book.document)
    .sort((a, b) => Number(looksLikeSame(book, b)) - Number(looksLikeSame(book, a)) || (a.title ?? '').localeCompare(b.title ?? ''))
    .concat([...(untitled ?? [])].filter((u) => !books.some((b) => b.document === u.document)).sort((a, b) => b.timestamp - a.timestamp))
  // Matched the way duplicates are, so any script, width or case finds the book.
  const q = norm(query)
  const shown = q ? others.filter((b) => [b.title, b.author, b.filename].some((v) => norm(v).includes(q))) : others
  const covers = useDataUrls(shown.slice(0, 30).map((b) => b.cover_url).filter(Boolean)) // the first screens only
  const native = useNativeSheet(useId(), !selected && {
    title: 'Merge duplicate books',
    rows: [
      { id: 'text', kind: 'text', label: 'Choose another copy of this book to merge. The farthest-along reading position is kept, whichever copy it comes from. Clippings and service matches are combined.' },
      { id: 'stats', kind: 'toggle', label: 'Combine reading stats (time, pages, sessions)', on: stats },
      { id: 'query', kind: 'search', label: 'Search books', placeholder: 'Search title, author or file', value: query, keyboard: 'plain' },
      shown.length === 0 && { id: 'empty', kind: 'text', label: 'No book matches.' },
      ...shown.map((b) => ({
        id: `book:${b.document}`,
        label: b.title || b.filename || 'Untitled book',
        detail: [b.author, pct(b.percentage), b.device, !b.title && !b.filename && b.timestamp && `synced ${ago(b.timestamp)}`].filter(Boolean).join(' · '),
        image: covers[b.cover_url],
        badge: looksLikeSame(book, b) ? 'Likely duplicate' : undefined,
      })),
    ].filter(Boolean),
  }, {
    onField: (id, v) => (id === 'stats' ? setStats(v === 'true') : setQuery(v)),
    // From all books: a tap can arrive after a search has hidden its row.
    onRow: (id) => {
      const copy = others.find((b) => `book:${b.document}` === id)
      if (copy) setSelected({ book: copy, stats })
    },
    onDismiss: onClose,
  })
  if (selected) {
    return (
      <ActionSheet title={`Merge with "${selected.book.title || selected.book.filename || 'Untitled book'}"?`} actionLabel="Merge" pendingLabel="Merging…" onClose={() => setSelected(null)} onConfirm={async () => {
        await api.merge(session, selected.book.document, book.document, selected.stats)
        onDone()
      }}>
        <span className="block">The farthest-along reading position from either copy is kept. Clippings and service matches are combined.</span>
        <span className="mt-2 block">{selected.stats ? 'Reading stats are combined too.' : 'Reading stats are not combined.'} Future syncs from either copy update this book.</span>
      </ActionSheet>
    )
  }
  if (native) return null
  return (
    <Sheet title="Merge duplicate books" onClose={onClose}>
      <p className="mt-2 text-sm/6 text-stone-500">
        Choose another copy of this book to merge. The farthest-along reading position is kept, whichever copy it comes from. Clippings and service matches are combined.
      </p>
      <label className="mt-3 flex items-center gap-2 text-sm text-stone-600">
        <input type="checkbox" checked={stats} onChange={(e) => setStats(e.target.checked)} className="size-4 accent-brand-500" />
        Combine reading stats (time, pages, sessions)
      </label>
      <input
        className={`${field} mt-4 scroll-mt-4`}
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search title, author or file"
        aria-label="Search books"
        autoCapitalize="none"
        autoCorrect="off"
      />
      {shown.length === 0 && <p className="mt-4 text-center text-sm text-stone-500">No book matches.</p>}
      <Card className="mt-4 divide-y divide-stone-100">
        {shown.map((b) => (
          <button key={b.document} onClick={() => setSelected({ book: b, stats })} className="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-stone-50">
            <Cover session={session} book={b} small className="w-9" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-stone-900">{b.title || b.filename || 'Untitled book'}</p>
              <p className="truncate text-xs text-stone-500">
                {[b.author, pct(b.percentage), b.device, !b.title && !b.filename && b.timestamp && `synced ${ago(b.timestamp)}`].filter(Boolean).join(' · ')}
              </p>
            </div>
            {looksLikeSame(book, b) && <span className="shrink-0 rounded-full bg-brand-50 px-2 py-0.5 text-[0.65rem] font-semibold text-brand-700">Likely duplicate</span>}
          </button>
        ))}
      </Card>
    </Sheet>
  )
}

// The ⋯ menu: fix what the automatic lookups got wrong, fold duplicates together, or remove the book.
// A local calendar date as an <input type="date"> value. Activity dates are
// pinned to local noon, so the local date is the intended day.
export const dateInput = (unix) => {
  if (!unix) return ''
  const d = new Date(unix * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function DatesSheet({ session, book, activity: a, onDone, onClose }) {
  const initial = { start_date: dateInput(a?.started_at), finished_date: dateInput(a?.finished_at) }
  const [form, setForm] = useState(initial)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const today = dateInput(Date.now() / 1000)
  async function send(dates) {
    setSaving(true)
    setError(null)
    try {
      await api.setDates(session, book.document, dates)
      onDone()
    } catch (e) {
      setError(e.message)
    } finally {
      setSaving(false)
    }
  }
  function save(e) {
    e?.preventDefault()
    if (form.start_date && form.finished_date && form.start_date > form.finished_date) {
      return setError('The start date is after the finish date.')
    }
    // Only what changed: untouched dates keep following the reader.
    const changed = Object.fromEntries(Object.keys(form).filter((k) => form[k] !== initial[k]).map((k) => [k, form[k] || null]))
    if (!Object.keys(changed).length) return onClose()
    send(changed)
  }
  const input = (key, label) => (
    <label className="block">
      <span className="text-xs font-medium text-stone-500">{label}</span>
      <input
        type="date"
        value={form[key]}
        max={today}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
        className={`${field} mt-1`}
      />
    </label>
  )
  const help = "Dates you set here win over your reader's. Setting a finish date marks the book finished. Only the start and finish days are added to your reading grid."
  const manual = a?.start_manual || a?.finish_manual
  const native = useNativeSheet(useId(), {
    title: 'Reading dates',
    rows: [
      { id: 'help', kind: 'text', label: help },
      { id: 'start_date', kind: 'datetime', label: 'Started', value: form.start_date },
      { id: 'finished_date', kind: 'datetime', label: 'Finished', value: form.finished_date },
      error && { id: 'error', kind: 'text', label: error, destructive: true },
      manual && { id: 'reader', label: "Use reader's dates", disabled: saving },
      { id: 'save', kind: 'submit', check: true, label: 'Save', disabled: saving },
    ].filter(Boolean),
  }, {
    onField: (id, v) => setForm((f) => ({ ...f, [id]: v })),
    onRow: (id) => id === 'reader' && send({ start_date: null, finished_date: null }),
    onSubmit: () => save(),
    onDismiss: onClose,
  })
  if (native) return null
  return (
    <Sheet title="Reading dates" onClose={onClose}>
      <p className="mt-1 text-sm text-stone-500">{help}</p>
      <form onSubmit={save} className="mt-4 space-y-3">
        <div className="grid grid-cols-2 gap-3">
          {input('start_date', 'Started')}
          {input('finished_date', 'Finished')}
        </div>
        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}
        <div className="flex gap-2 pt-1">
          {manual && (
            <button
              type="button"
              disabled={saving}
              onClick={() => send({ start_date: null, finished_date: null })}
              className="h-11 rounded-xl px-4 text-sm font-semibold text-stone-700 ring-1 ring-stone-950/10 active:bg-stone-100 disabled:opacity-60"
            >
              Use reader&apos;s dates
            </button>
          )}
          <button disabled={saving} className="ml-auto h-11 shrink-0 rounded-xl bg-brand-500 px-5 text-sm font-semibold text-white disabled:opacity-60">
            Save
          </button>
        </div>
      </form>
    </Sheet>
  )
}

// Lists Hardcover fills in, with the server's limits (API.md: PUT /documents/{document}/info).
const LIST_FIELDS = [
  { key: 'genres', label: 'Genres', max: 10, placeholder: 'Add a genre' },
  { key: 'moods', label: 'Moods', max: 12, placeholder: 'Add a mood' },
  { key: 'content_warnings', label: 'Content warnings', max: 12, placeholder: 'Add a warning' },
]

function ChipField({ label, items, onChange, max, placeholder }) {
  const [draft, setDraft] = useState('')
  const full = items.length >= max
  function add() {
    const name = draft.trim().slice(0, 64)
    if (!name || full) return
    if (!items.some((i) => i.toLowerCase() === name.toLowerCase())) onChange([...items, name])
    setDraft('')
  }
  return (
    <div>
      <p className="text-sm font-medium text-stone-700">{label}</p>
      {items.length > 0 && (
        <ul className="mt-1.5 flex flex-wrap gap-2" aria-label={label}>
          {items.map((name) => (
            <li key={name} className="min-w-0"><Chip name={name} onRemove={() => onChange(items.filter((i) => i !== name))} /></li>
          ))}
        </ul>
      )}
      <div className="mt-1.5 flex gap-2">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              add()
            }
          }}
          onBlur={add}
          disabled={full}
          placeholder={full ? `Up to ${max}` : placeholder}
          aria-label={placeholder}
          enterKeyHint="done"
          className={field}
        />
        <button type="button" onClick={add} disabled={full || !draft.trim()} className="h-11 shrink-0 rounded-xl px-4 text-sm font-semibold text-brand-600 ring-1 ring-stone-950/10 disabled:opacity-40">
          Add
        </button>
      </div>
    </div>
  )
}

const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])

// Every detail but the cover and reading dates, in one form. Only changed fields are sent: an emptied list or
// description is saved empty, while a cleared series, year or page count goes back to the lookup. A new title
// sticks over later device syncs and the cover and catalog details are looked up again with it.
function EditDetailsSheet({ session, book: current, onDone, onClose }) {
  const [book] = useState(current) // the values the form opened with, so a background refresh is not saved as an edit
  const [about] = useLoad(() => api.about(session, book.document), [book.document], `about ${book.document}`)
  const [title, setTitle] = useState(book.title ?? '')
  const [author, setAuthor] = useState(book.author ?? '')
  const [lists, setLists] = useState(() => Object.fromEntries(LIST_FIELDS.map((f) => [f.key, book[f.key] ?? []])))
  const [description, setDescription] = useState(null) // null until edited: the stored one loads separately
  const [series, setSeries] = useState(book.series ?? '')
  const [position, setPosition] = useState(book.series_position ?? '')
  const [year, setYear] = useState(book.release_year ?? '')
  const [pages, setPages] = useState(book.page_count ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null) // also a toast, which a native sheet covers
  const fail = (title, detail) => { setError(detail ?? title); notify({ error: true, title, detail }) }
  const shownDescription = description ?? about?.description ?? ''

  async function save(e) {
    e?.preventDefault()
    const titleChanged = title.trim() !== (book.title ?? '')
    if (titleChanged && !title.trim()) return fail('A title is needed')
    const n = String(position).trim() === '' ? null : Number(String(position).replace(',', '.'))
    if (n !== null && !(n >= 0 && n <= 10000)) return fail('The series number is from 0 to 10000')
    const y = String(year).trim() === '' ? null : parseInt(year, 10)
    if (y !== null && !(y >= 1 && y <= 9999)) return fail('Enter a release year')
    const p = String(pages).trim() === '' ? null : parseInt(pages, 10)
    if (p !== null && !(p > 0 && p <= 100000)) return fail('Enter the number of pages')

    const patch = {}
    if (titleChanged) patch.title = title.trim()
    if (author.trim() !== (book.author ?? '')) patch.author = author.trim()
    for (const f of LIST_FIELDS) if (!sameList(lists[f.key], book[f.key] ?? [])) patch[f.key] = lists[f.key]
    if (description !== null && description.trim() !== (about?.description ?? '')) patch.description = description.trim()
    if (series.trim() !== (book.series ?? '') || n !== (book.series_position ?? null)) Object.assign(patch, series.trim() ? { series: series.trim(), series_position: n } : { series: null })
    if (y !== (book.release_year ?? null)) patch.release_year = y
    if (p !== (book.page_count ?? null)) patch.page_count = p
    if (!Object.keys(patch).length) return onClose()

    setSaving(true)
    setError(null)
    try {
      await api.setInfo(session, book.document, patch)
      notify(patch.title !== undefined || patch.author !== undefined ? { title: 'Saved', detail: 'Looking up the cover and details again.' } : { title: 'Saved' })
      onDone()
    } catch (err) {
      fail("Couldn't save", err.message)
      setSaving(false)
    }
  }

  // Each field keeps the web form's input rules.
  const setters = {
    title: setTitle,
    author: setAuthor,
    description: (v) => setDescription(v.slice(0, 6000)),
    series: (v) => setSeries(v.slice(0, 200)),
    position: (v) => setPosition(v.replace(/[^\d.,]/g, '')),
    year: (v) => setYear(v.replace(/\D/g, '').slice(0, 4)),
    pages: (v) => setPages(v.replace(/\D/g, '')),
  }
  const native = useNativeSheet(useId(), {
    title: 'Edit details',
    full: true,
    rows: [
      { id: 'title', kind: 'textfield', label: 'Title', value: title },
      { id: 'author', kind: 'textfield', label: 'Author', value: author },
      ...LIST_FIELDS.map((f) => ({ id: f.key, kind: 'chips', label: f.label, value: JSON.stringify(lists[f.key]), max: f.max, placeholder: f.placeholder })),
      { id: 'description', kind: 'textarea', label: 'Description', value: shownDescription, max: 6000 },
      { id: 'series', kind: 'textfield', label: 'Series', value: series, max: 200 },
      { id: 'position', kind: 'textfield', label: 'Number', value: String(position), placeholder: 'e.g. 2', keyboard: 'decimal' },
      { id: 'year', kind: 'textfield', label: 'Release year', value: String(year), placeholder: 'e.g. 1945', keyboard: 'number', max: 4 },
      { id: 'pages', kind: 'textfield', label: 'Print pages', value: String(pages), placeholder: 'e.g. 384', keyboard: 'number' },
      error && { id: 'error', kind: 'text', label: error, destructive: true },
      { id: 'save', kind: 'submit', check: true, label: 'Save', disabled: saving },
    ].filter(Boolean),
  }, {
    onField: (id, v) => {
      if (setters[id]) return setters[id](v)
      // Chips: trimmed, at most 64 characters, no repeats in any case.
      const items = JSON.parse(v).map((i) => i.trim().slice(0, 64)).filter(Boolean)
      setLists((l) => ({ ...l, [id]: items.filter((i, n) => items.findIndex((o) => o.toLowerCase() === i.toLowerCase()) === n) }))
    },
    onSubmit: () => save(),
    onDismiss: onClose,
  })
  if (native) return null

  const label = 'block text-sm font-medium text-stone-700'
  return (
    <Sheet title="Edit details" onClose={onClose}>
      <form onSubmit={save} className="mt-4 space-y-4">
        <label className={label}>
          Title
          <input value={title} onChange={(e) => setTitle(e.target.value)} className={`${field} mt-1.5`} />
        </label>
        <label className={label}>
          Author
          <input value={author} onChange={(e) => setAuthor(e.target.value)} className={`${field} mt-1.5`} />
        </label>
        {LIST_FIELDS.map((f) => (
          <ChipField key={f.key} label={f.label} max={f.max} placeholder={f.placeholder} items={lists[f.key]} onChange={(items) => setLists({ ...lists, [f.key]: items })} />
        ))}
        <label className={label}>
          Description
          <textarea value={shownDescription} onChange={(e) => setDescription(e.target.value.slice(0, 6000))} rows={6} className={`${field} mt-1.5 h-auto py-2.5 leading-6`} />
        </label>
        <div className="grid grid-cols-[1fr_6rem] gap-3">
          <label className={label}>
            Series
            <input value={series} onChange={(e) => setSeries(e.target.value)} maxLength={200} className={`${field} mt-1.5`} />
          </label>
          <label className={label}>
            Number
            <input value={position} onChange={(e) => setPosition(e.target.value.replace(/[^\d.,]/g, ''))} inputMode="decimal" placeholder="e.g. 2" className={`${field} mt-1.5`} />
          </label>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className={label}>
            Release year
            <input value={year} onChange={(e) => setYear(e.target.value.replace(/\D/g, '').slice(0, 4))} inputMode="numeric" placeholder="e.g. 1945" className={`${field} mt-1.5`} />
          </label>
          <label className={label}>
            Print pages
            <input value={pages} onChange={(e) => setPages(e.target.value.replace(/\D/g, ''))} inputMode="numeric" placeholder="e.g. 384" className={`${field} mt-1.5`} />
          </label>
        </div>
        <button disabled={saving} className="flex h-11 w-full items-center justify-center rounded-xl bg-brand-500 text-sm font-semibold text-white disabled:opacity-60">
          {saving ? <Loader2 className="size-4 animate-spin" /> : 'Save'}
        </button>
      </form>
    </Sheet>
  )
}

// onFileRemoved: its files left this phone, so look for them again.
// onRemoved: the book is gone, so its page must not load it again.
function BookMenu({ session, book, books, activity, onChange, onFileRemoved, onRemoved }) {
  const onPhone = usePhoneFiles()?.some(isCopyOf(book, books)) // also with two copies, where Read cannot choose one
  const computer = isApp && !isIosApp() && !android
  const here = computer ? 'computer' : 'phone'
  const [action, setAction] = useState(null)
  const [open, setOpen] = useState(null) // 'share' | 'edit' | 'cover' | 'dates' | 'merge'
  const [menu, setMenu] = useState(false)
  const dupes = books.filter((b) => looksLikeSame(book, b)).length
  const separate = book.aliases?.length ?? 0
  // One list for the iPhone's native menu and the HTML menu elsewhere.
  const entries = [
    // A finished book's card needs no synced position, so history-only ones share too.
    (book.status === 'finished' || (book.status === 'reading' && !book.history_only)) && { id: 'share', title: 'Share', Icon: ShareIcon, sfSymbol: 'square.and.arrow.up', run: () => setOpen('share') },
    ...STATUS.filter((s) => s.id !== book.status).map((s) => ({
      id: s.id,
      title: `Move to ${s.label}`,
      Icon: s.icon,
      sfSymbol: s.sfSymbol,
      run: () => api.setStatus(session, book.document, s.id).then(onChange, (err) => notify({ error: true, title: "Couldn’t update reading status", detail: err.message })),
    })),
    { id: 'edit', title: 'Edit details', Icon: PenLine, sfSymbol: 'pencil', run: () => setOpen('edit') },
    { id: 'cover', title: 'Change cover', Icon: ImageIcon, sfSymbol: 'photo', run: () => setOpen('cover') },
    { id: 'dates', title: 'Reading dates', Icon: CalendarDays, sfSymbol: 'calendar', run: () => setOpen('dates') },
    { id: 'merge', title: 'Merge a duplicate', Icon: Merge, sfSymbol: 'arrow.triangle.merge', badge: dupes > 0 ? `${dupes} likely` : null, run: () => setOpen('merge') },
    separate > 0 && {
      id: 'separate',
      title: separate === 1 ? 'Separate merged copy' : `Separate ${separate} merged copies`,
      Icon: Split,
      sfSymbol: 'arrow.triangle.branch',
      run: () => setAction({ kind: 'separate', aliases: [...book.aliases] }),
    },
    // Without a status the file is all there is of the book.
    onPhone && book.status && { id: 'remove-file', title: `Remove from ${here}`, Icon: computer ? Laptop : Smartphone, sfSymbol: 'iphone.slash', run: () => setAction({ kind: 'file' }) },
    { id: 'remove', title: 'Remove from library', Icon: Trash2, sfSymbol: 'trash', destructive: true, run: async () => setAction({ kind: 'remove', document: book.document, title: book.title, unread: !book.status, files: isApp ? await bookFiles(book, books) : [] }) },
  ].filter(Boolean)
  useNativeButton(
    'more',
    {
      sfSymbol: 'ellipsis',
      anchor: 'topTrailing',
      label: 'More',
      menu: entries.map(({ id, title, sfSymbol, badge, destructive }) => ({ id, title, sfSymbol, ...(badge ? { subtitle: badge } : {}), ...(destructive ? { destructive } : {}) })),
    },
    () => setMenu((m) => !m),
    (id) => entries.find((e) => e.id === id)?.run()
  )
  const done = () => {
    setOpen(null)
    onChange()
  }

  return (
    <div className="relative ml-auto">
      <button
        type="button"
        aria-label="More"
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => setMenu(!menu)}
        className="native-hide grid size-11 place-items-center rounded-full text-stone-600 transition active:bg-stone-200/70 md:hover:bg-stone-100"
      >
        <MoreHorizontal className="size-6" />
      </button>
      {menu && <MenuList entries={entries} onClose={() => setMenu(false)} />}
      {action && (
        <ActionSheet
          title={action.kind === 'separate' ? 'Separate merged copies?' : action.kind === 'file' ? `Remove "${book.title || 'this book'}" from this ${here}?` : `Remove "${action.title || 'this book'}" from your library?`}
          actionLabel={action.kind === 'separate' ? 'Separate' : 'Remove'}
          pendingLabel={action.kind === 'separate' ? 'Separating…' : 'Removing…'}
          danger={action.kind !== 'separate'}
          onClose={() => setAction(null)}
          onConfirm={async () => {
            if (action.kind === 'separate') {
              for (const alias of action.aliases) {
                await api.unmerge(session, alias)
                // Retry only the remaining copies if a later request fails.
                setAction((current) => ({ ...current, aliases: current.aliases.filter((id) => id !== alias) }))
              }
              onChange()
            } else if (action.kind === 'file') {
              await removeFiles(await bookFiles(book, books, true)).finally(onFileRemoved)
            } else {
              // An unread book has nothing in the account to lose, so its file goes without a connection too.
              await api.removeBook(session, action.document).catch((err) => { if (!action.unread) throw err })
              await removeFiles(action.files)
              rememberCover(action.document, null)
              location.hash = '#/'
              onRemoved()
            }
          }}
        >
          {action.kind === 'separate'
            ? 'Future syncs from the separated copies will show as their own books.'
            : action.kind === 'file' ? `${computer ? 'Its file is deleted from the folder Books/CrossPoint Sync. ' : ''}It stays in your library with its progress, clippings and stats. To read it here again, you need to add the file again.`
            : `${action.files.length ? `Its file on this ${here}, progress` : 'Its progress'}, clippings and stats are deleted. A reader that still has it will sync it again.`}
        </ActionSheet>
      )}
      {open === 'share' && <ProgressShare session={session} book={book} activity={activity} onClose={() => setOpen(null)} />}
      {open === 'cover' && <CoverPicker session={session} book={book} onDone={done} onClose={() => setOpen(null)} />}
      {open === 'dates' && <DatesSheet session={session} book={book} activity={activity} onDone={done} onClose={() => setOpen(null)} />}
      {open === 'merge' && <MergePicker session={session} book={book} books={books} onDone={done} onClose={() => setOpen(null)} />}
      {open === 'edit' && <EditDetailsSheet session={session} book={book} onDone={done} onClose={() => setOpen(null)} />}
    </div>
  )
}

// Moods, genres, content warnings, year and rating from Hardcover's catalog (when the server has them).
function Details({ book }) {
  const moods = (book.moods ?? []).filter((m) => !isPace(m)).slice(0, 5)
  const pace = (book.moods ?? []).find(isPace)
  const genres = (book.genres ?? []).slice(0, 5)
  const warnings = book.content_warnings ?? []
  if (!moods.length && !genres.length && !warnings.length && !book.release_year && !(book.rating > 0)) return null
  return (
    <Card className="mt-4 grid grid-cols-2 gap-x-8 gap-y-4 p-4 md:col-span-2">
      {moods.length > 0 && (
        <div className={`col-span-2 ${genres.length ? 'md:col-span-1' : ''}`}>
          <p className="text-xs font-medium text-stone-500">Moods{pace ? ` · ${pace.toLowerCase()} ${moodEmoji(pace)}` : ''}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {moods.map((m) => (
              <span
                key={m}
                className="inline-flex items-center gap-1 rounded-full border-[1.5px] border-stone-900 bg-surface px-2.5 py-1 text-xs font-semibold text-stone-900 shadow-[2px_2px_0_var(--color-stone-900)]"
              >
                <span aria-hidden="true">{moodEmoji(m)}</span>
                {m}
              </span>
            ))}
          </div>
        </div>
      )}
      {genres.length > 0 && (
        <div className={`col-span-2 ${moods.length ? 'md:col-span-1' : ''}`}>
          <p className="text-xs font-medium text-stone-500">Genres</p>
          <p className="mt-1 text-base text-stone-800">{genres.join(' · ')}</p>
        </div>
      )}
      {warnings.length > 0 && (
        <details className="col-span-2 text-xs text-stone-500">
          <summary className="cursor-pointer font-medium">Content warnings ({warnings.length})</summary>
          <p className="mt-1.5 text-stone-600">{warnings.join(', ')}</p>
        </details>
      )}
      {book.release_year && (
        <div>
          <p className="text-xs font-medium text-stone-500">Published</p>
          <p className="mt-1 text-base text-stone-800">{book.release_year}</p>
        </div>
      )}
      {book.rating > 0 && (
        <div>
          <p className="text-xs font-medium text-stone-500">Hardcover rating</p>
          <p className="mt-1 text-base text-stone-800">
            <Star aria-hidden className="-mt-1 mr-1 inline size-4 fill-current text-amber-500" strokeWidth={0} />
            {book.rating.toFixed(1)}
          </p>
        </div>
      )}
    </Card>
  )
}

// Readwise's two services share one row and one sheet.
const partName = (m) => m.id === 'readwise-reader' ? 'Reader' : 'Books'
const matchStatus = (m) => m.matched ? (m.match_by === 'document' ? 'Linked by document' : m.source === 'manual' ? 'Matched by you' : 'Matched') : isOff(m) ? 'Not syncing' : 'Not matched'

// A book's match on a service. list: the services to choose from first; picked: the one that is open.
function MatchSheet({ session, book, list, picked, onPick, onBack, onDone, onClose }) {
  const title = picked ? picked.name : 'Readwise'
  const status = (m) => `${matchStatus(m)}${m.sync?.enabled === false ? ' · Sync unavailable' : ''}`
  // The web sheet's Picker finds its own matches.
  const match = useMatchPicker({ session, id: nativeSheets() ? picked?.id : undefined, name: title, book, off: isOff(picked), onDone })
  const typing = useRef()
  useEffect(() => () => clearTimeout(typing.current), [picked?.id])
  const choices = [
    ...(match.reading ?? []).map((c) => ({ pick: c, id: `reading:${c.externalId}`, badge: 'Currently reading' })),
    ...(match.results ?? []).map((c) => ({ pick: c, id: `result:${c.externalId}` })),
  ]
  const error = match.failed || match.searchError
  const native = useNativeSheet(useId(), {
    title,
    back: !!(picked && list),
    rows: picked ? [
      { id: 'q', kind: 'search', label: `Search ${title}`, placeholder: `Search ${title}`, value: match.q, keyboard: 'plain' },
      error && { id: 'error', kind: 'text', label: error, destructive: true },
      ...choices.map(({ id, pick, badge }) => ({ id, label: pick.title, detail: pick.author || undefined, badge, on: false, disabled: match.busy })),
      match.q.trim() && !match.searchError && !match.results?.length && { id: 'status', kind: 'text', label: match.results ? 'No matches found.' : 'Searching…' },
      { id: 'none', label: match.toggle, link: true, disabled: match.busy },
    ].filter(Boolean) : list.map((m) => ({ id: m.id, label: partName(m), detail: status(m) })),
  }, {
    // The native search runs as you type, after a pause.
    onField: (_, v) => {
      match.setQ(v)
      clearTimeout(typing.current)
      typing.current = setTimeout(() => match.search(v), v.trim() ? 500 : 0)
    },
    onRow: (id) => {
      if (!picked) return onPick(id)
      const choice = choices.find((c) => c.id === id)
      if (match.busy || !(choice || id === 'none')) return
      match.choose(choice?.pick ?? null)
    },
    onBack,
    onDismiss: onClose,
  })
  if (native) return null
  return (
    <Sheet title={title} onClose={onClose} onBack={picked && list ? onBack : undefined}>
      {picked ? (
        <div className="-mx-2">
          <Picker key={picked.id} session={session} id={picked.id} name={picked.name} book={book} off={isOff(picked)} onDone={onDone} />
        </div>
      ) : (
        <Card className="mt-4 divide-y divide-stone-100">
          {list.map((m) => (
            <button key={m.id} type="button" aria-label={`${m.name} match`} onClick={() => onPick(m.id)}
              className="flex min-h-12 w-full items-center gap-1 px-4 text-sm text-stone-500 active:bg-stone-50">
              <span className="flex-1 text-left font-medium text-stone-900">{partName(m)}</span>
              {status(m)}
              <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-stone-400" />
            </button>
          ))}
        </Card>
      )}
    </Sheet>
  )
}

// The book's description (from Hardcover), clamped with Read more when it's long.
// Beyond this book: the next one in its series, and where this one syncs to
// (its match at each linked service, fixable in place).
function Services({ session, book, onSync }) {
  const done = book.status === 'finished' || book.percentage >= 0.9
  const [series] = useLoad(() => (book.series && done ? api.next(session, book.document) : Promise.resolve(null)), [book.document, done], `next ${book.document}`)
  const [data, , reload] = useLoad(() => api.bookMatches(session, book.document), [book.document], `matches ${book.document}`)
  const [picking, setPicking] = useState(null)
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState(null)
  const [syncResult, setSyncResult] = useState(null)
  const readwise = ['readwise-reader', 'readwise-books'].flatMap((id) => data?.filter((m) => m.id === id) ?? [])
  const canSync = (m) => m.sync?.enabled && (m.sync.read || m.sync.write)
  // One row per service; Readwise's two share one, and find their own match while syncing.
  const rows = (data ?? []).filter((m) => !readwise.includes(m) || m === readwise[0]).map((m) => readwise.includes(m)
    ? { id: 'readwise', name: 'Readwise', parts: readwise, targets: readwise.filter((r) => canSync(r) && !isOff(r)) }
    : { id: m.id, name: m.name, parts: [m], targets: m.matched && canSync(m) ? [m] : [] })
  function rowStatus(parts) {
    if (new Set(parts.map(matchStatus)).size === 1) return matchStatus(parts[0])
    return parts.filter((m) => !m.matched).map((m) => `${partName(m)} ${matchStatus(m).toLowerCase()}`).join(' · ') || 'Matched'
  }
  async function sync({ id, targets }) {
    setSyncing(id)
    setSyncError(null)
    setSyncResult(null)
    const results = []
    const errors = []
    // Pull Reader's position before queuing Books sessions. A failed service
    // must not prevent syncing the other one.
    for (const target of targets) {
      try {
        results.push({ target, ...await api.syncBook(session, target.id, book.document) })
      } catch (err) {
        errors.push({ target, text: err.message || 'Couldn’t sync this book. Try again.' })
      }
    }
    if (results.length) {
      const text = [
        results.some((r) => r.target.sync.read && r.matched !== false) && 'Updated.',
        results.some((r) => r.queued) && 'Sending your changes.',
        results.some((r) => r.history_pending) && 'More history remains, sync again.',
        // Books adds a missing book itself once it has sessions to send.
        ...results.filter((r) => r.matched === false && !(r.queued && r.target.id === 'readwise-books')).map((r) => `No ${partName(r.target)} match found.`),
      ].filter(Boolean).join(' ')
      setSyncResult({ id, text: text || 'No updates to send.' })
      onSync()
    }
    if (id === 'readwise') reload() // the server keeps a new match even when the sync after it failed
    if (errors.length) {
      const same = errors.length === targets.length && new Set(errors.map((e) => e.text)).size === 1
      setSyncError({ id, text: same ? errors[0].text : errors.map((e) => `${partName(e.target)}: ${e.text}`).join(' ') })
    }
    setSyncing(false)
  }
  const picked = data?.find((m) => m.id === picking)
  // Reader and Books are listed first; every other service opens its match directly.
  const list = readwise.length > 1 && (picking === 'readwise' || readwise.includes(picked)) ? 'readwise' : null
  if (!series?.next && !data?.length) return null
  return (
    <>
      <Card className="mt-4 divide-y divide-stone-100">
        {series?.next && <NextInSeries book={book} data={series} />}
        {data?.length > 0 && (
          <div className="py-2">
            <p className="px-4 pt-2 text-xs font-medium text-stone-500">Connected services</p>
            {rows.map((row) => {
              const { id, name, parts, targets } = row
              const result = syncResult?.id === id && syncResult.text
              const error = syncError?.id === id && syncError.text
              const notes = parts.filter((m) => m.push_note).map((m) => `${parts.length > 1 ? `${partName(m)}: ` : ''}${m.push_note}`).join(' ')
              return (
                <div key={id} className="relative mx-4 flex min-h-16 items-center gap-3 border-t border-stone-100 py-2 first-of-type:border-t-0">
                  <img src={`${session.server}/icons/${id}.png`} alt="" className="size-8 shrink-0 rounded-lg" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />
                  <div className="min-w-0 flex-1">
                    {parts[0].match_by === 'document' ? <p className="truncate text-sm font-semibold text-stone-900">{name}</p> : (
                      // The whole row opens the match, except Sync now, which lies above it.
                      <button type="button" aria-label={`${name} match`} aria-haspopup="dialog" onClick={() => setPicking(parts.length > 1 ? id : parts[0].id)}
                        className="flex max-w-full items-center gap-0.5 text-sm font-semibold text-stone-900 after:absolute after:inset-0">
                        <span className="truncate">{name}</span>
                        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-stone-400" />
                      </button>
                    )}
                    {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
                    {result && <p role="status" className="text-xs text-stone-500">{result}</p>}
                    {!error && !result && <p className={`text-xs ${notes ? 'text-amber-700' : 'text-stone-500'}`}>{notes || rowStatus(parts)}</p>}
                  </div>
                  {targets.length > 0 && (
                    <button type="button" disabled={!!syncing} onClick={() => sync(row)}
                      className="relative inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-sm font-semibold text-brand-600 ring-1 ring-brand-200 before:absolute before:inset-x-0 before:-inset-y-1 active:bg-brand-50 disabled:opacity-60">
                      {syncing === id && <Loader2 aria-hidden="true" className="size-4 animate-spin" />}
                      {syncing === id ? 'Syncing…' : 'Sync now'}
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </Card>
      {(picked || list) && (
        <MatchSheet session={session} book={book} list={list && readwise} picked={picked} onPick={setPicking} onBack={() => setPicking(list)} onClose={() => setPicking(null)}
          onDone={() => {
            setPicking((now) => now === picking ? list : now) // the reader may have moved on during the save
            setSyncResult(null)
            setSyncError(null)
            reload()
            onSync() // the Spotify card follows a changed match
          }} />
      )}
    </>
  )
}

function About({ session, book, revision }) {
  const [data] = useLoad(() => api.about(session, book.document), [book.document, revision], `about ${book.document}`)
  const [open, setOpen] = useState(false)
  const [long, setLong] = useState(false)
  const text = useRef(null)
  const description = data?.description
  useEffect(() => {
    const el = text.current
    if (el) setLong(el.scrollHeight > el.clientHeight + 2)
  }, [description])
  if (!description) return null
  return (
    <Card className="relative mt-4 p-4">
      {!data.manual && <ViaHardcover slug={book.hardcover_slug} />}
      <p className="text-xs font-medium text-stone-500">About this book</p>
      <p ref={text} className={`mt-1.5 text-sm/6 whitespace-pre-line text-stone-700 ${open ? '' : 'line-clamp-6'}`}>
        {description}
      </p>
      {(long || open) && (
        <button type="button" onClick={() => setOpen(!open)} className="mt-1 text-sm font-semibold text-brand-600">
          {open ? 'Show less' : 'Read more'}
        </button>
      )}
    </Card>
  )
}

// Finished (or nearly) a book in a series: show what comes next, and search the
// Browse catalogs for it so it's a tap away from being on the reader.
function NextInSeries({ book, data }) {
  const next = data.next
  // Title only: many OPDS catalogs (Mayberry included) match the whole query against
  // titles, so adding the author turns a hit into no results.
  const query = next.title
  return (
    <div className="px-4 py-3">
      <p className="text-xs font-medium text-stone-500">Next in {data.series ?? book.series}</p>
      <div className="mt-2 flex gap-3">
        {next.cover ? (
          <img src={next.cover} alt="" loading="lazy" className="aspect-[2/3] w-14 shrink-0 rounded-md object-cover shadow-sm ring-1 ring-stone-950/10" />
        ) : (
          <div className="aspect-[2/3] w-14 shrink-0 rounded-md bg-cover ring-1 ring-stone-950/10" />
        )}
        <div className="min-w-0 flex-1">
          <p className="text-base/tight font-semibold text-stone-900">{next.title}</p>
          <p className="mt-0.5 text-xs text-stone-500">
            Book {Number.isInteger(next.position) ? next.position : next.position.toFixed(1)}
            {next.year ? ` · ${next.year}` : ''}
          </p>
          {isApp && (
            <a
              href={catalogSearchHref(query)}
              className="mt-2 inline-flex h-9 items-center gap-1.5 rounded-full bg-brand-500 px-3.5 text-xs font-semibold text-white transition active:scale-[0.98]"
            >
              <Search className="size-3.5" strokeWidth={2.25} /> Find it in your catalogs
            </a>
          )}
        </div>
      </div>
    </div>
  )
}

// CJK characters are twice as wide as Latin ones.
export const textWidth = (t) => t.replace(/[\u2e80-\uffef]/g, 'xx').length

// The longer the title, the smaller, so that it stays a few lines.
function titleSize(title) {
  const width = textWidth(title)
  return width > 84 ? 'text-xl/tight md:text-2xl/tight' : width > 44 ? 'text-2xl/tight md:text-3xl/tight' : 'text-3xl/tight md:text-4xl/tight'
}

const seriesLabel = (b) =>
  b.series ? `${b.series}${b.series_position ? ` · Book ${Number.isInteger(b.series_position) ? b.series_position : b.series_position.toFixed(1)}` : ''}` : null

// id: the document in the address. Without a book it can be a file on this phone that you have not read yet:
// opening its page adds it to the account, which looks up its details.
export default function Book({ session, id, book: known, books, activity, back = { href: '#/', label: 'Library' }, onChange }) {
  const wide = useWide()
  const [revision, setRevision] = useState(0)
  const [naming, setNaming] = useState(false)
  const [edits, setEdits] = useState(0)
  const synced = () => { setRevision((n) => n + 1); setEdits((n) => n + 1); onChange() }
  useNativeBack(back.href)
  const [added, setAdded] = useState(0)
  // Held here, so the reader stays open if the file is looked up again.
  const [reading, setReading] = useState(null)
  const copy = useLocalEpub(isApp ? known : null, added, books)
  const file = useNewFile(isApp && !known ? id : null)
  const epub = known ? copy : file
  const [details, setDetails] = useState(null)
  useEffect(() => {
    if (!file) return
    let live = true
    let timer
    const add = async (again) => {
      const found = await api.addBook(session, { document: id, filename: file.name, title: file.meta?.title, authors: file.meta?.author })
      if (!live) return
      setDetails(found)
      setRevision((n) => n + 1)
      if (again) return
      // Listing the library makes the server look up new books; see a little later what it found.
      onChange()
      timer = setTimeout(() => add(true).catch(() => {}), 5000)
    }
    add().catch(() => {}) // Without a connection the page shows what the file says.
    return () => { live = false; clearTimeout(timer) }
  }, [session, id, file, edits])
  if (!known && isApp && id && file === undefined) return null
  // Read without a connection, its place is only on this phone.
  const book = known ?? (file && { ...fileBook(file, details?.document === id ? details : undefined), percentage: savedPlace(readerKey(session, id))?.percentage ?? 0 })
  if (!book) return <p className="py-16 text-center text-sm text-stone-500">Book not found.</p>
  const title = book.title || book.filename || 'Untitled book'
  // Where the progress comes from; a finished book needs no bar.
  const source = book.history_only ? 'Historical reading · No synced position' : known ? `${book.device || book.device_id} · ${ago(book.timestamp)}` : 'On this phone'
  const progress = !book.history_only && book.status !== 'finished'
  return (
    <div className="book-page px-4 pt-6 pb-6 md:px-8 md:pt-6 lg:px-12">
      {/* The cover, blurred, behind the top of the page and up under the status bar. The top buttons sit
          on it with their own background; the title block is always dark (data-theme). */}
      <div className="relative -mx-4 -mt-6 px-4 pt-6 pb-6 md:mx-0 md:mt-0 md:px-6 md:pt-4">
        <div aria-hidden="true" data-theme="dark" className="absolute inset-x-0 -top-[max(var(--safe-top),var(--native-inset-top,0px))] bottom-0 overflow-hidden bg-stone-100 md:top-0 md:rounded-xl">
          <div className="absolute -inset-1/4 blur-2xl saturate-125"><Cover session={session} book={book} className="size-full" /></div>
          <div className="absolute inset-0 bg-black/65" />
        </div>
        <div className="relative flex h-11 items-center">
          <a href={back.href} aria-label={`Back to ${back.label}`} className="native-hide grid size-11 place-items-center rounded-full bg-surface text-brand-600">
            <ArrowLeft className="size-6" strokeWidth={2} />
          </a>
          <div className="ml-auto flex items-center gap-2 [&_.native-hide]:bg-surface">
            {epub !== undefined && <TopRead key={book.document} session={session} book={book} file={epub} onAdded={() => setAdded((n) => n + 1)} />}
            <BookMenu key={`menu-${book.document}`} session={session} book={book} books={books} activity={activity} onChange={synced} onFileRemoved={() => setAdded((n) => n + 1)} onRemoved={onChange} />
          </div>
        </div>
        <div data-theme="dark" className="relative mt-2 flex flex-col items-center text-center md:flex-row md:gap-8 md:text-left">
          <Cover session={session} book={book} moves className="w-36 md:w-44" />
          <div className="mt-4 flex min-w-0 flex-col items-center md:items-start">
            <h1 className={`font-display font-semibold tracking-tight text-pretty! text-stone-900 ${titleSize(title)}`}>
              {title}
            </h1>
            <p className="mt-1 text-base text-stone-800">{book.author}</p>
            {untitled(book) && (
              <div className="mt-2">
                <p className="text-xs text-stone-700">
                  Synced without a title or author <span className="font-mono">({book.document.slice(0, 12)}…)</span>
                </p>
                <button
                  type="button"
                  onClick={() => setNaming(true)}
                  className="mt-2 inline-flex h-9 items-center gap-1.5 rounded-full bg-brand-500 px-3.5 text-xs font-semibold text-white transition active:scale-[0.98]"
                >
                  <PenLine className="size-3.5" strokeWidth={2.25} /> Add title &amp; author
                </button>
              </div>
            )}
            {seriesLabel(book) && <p className="mt-1 text-sm text-balance text-stone-700">{seriesLabel(book)}</p>}
            {/* Rated once read; a book in progress keeps a rating it already has (an import, a reread). */}
            {(book.status === 'finished' || book.status === 'dnf' || book.user_rating > 0) && <div className="mt-2"><StarRating session={session} book={book} onChange={onChange} centered /></div>}
          </div>
        </div>
      </div>
      <div>
        <div>
          <OfflineNote className="mt-4 justify-center md:justify-start" />
          {epub && <ReadButton file={epub} onRead={setReading} />}
          {reading && <ReaderSheet session={session} file={reading} onClose={() => setReading(null)} />}
          <Card className="mt-4 px-5 py-1.5">
            <StatusPicker session={session} book={book} onChange={onChange}>{progress ? pct(book.percentage) : !book.history_only && source}</StatusPicker>
            {progress && <ProgressBar value={book.percentage} className="mt-1 mb-2.5" />}
            {(progress || book.history_only) && <p className="mb-2.5 truncate text-sm text-stone-500">{source}</p>}
          </Card>
          {wide && <Stats session={session} doc={book.document} aliases={book.aliases} activity={activity} wide revision={revision} />}
          <About session={session} book={book} revision={revision} />
          {/* Cards two-up in a grid, so the rest reflow when one (Spotify, ABS) drops out. */}
          <div className="md:mt-4 md:grid md:grid-cols-2 md:items-start md:gap-4 md:[&>*]:mt-0">
            <Details book={book} />
            {!wide && <Stats session={session} doc={book.document} aliases={book.aliases} activity={activity} revision={revision} />}
            <SpotifyCard session={session} book={book} onChange={onChange} revision={revision} />
            <AbsCard session={session} book={book} revision={revision} />
            <Services key={book.document} session={session} book={book} onSync={synced} />
          </div>
        </div>

        <section>
          <h2 className="mt-8 mb-3 font-display text-xl font-semibold text-stone-900 md:mt-6 md:text-2xl">Clippings</h2>
          <Clippings session={session} book={book} revision={revision} />
        </section>
      </div>
      {naming && <EditDetailsSheet session={session} book={book} onDone={() => { setNaming(false); synced() }} onClose={() => setNaming(false)} />}
    </div>
  )
}
