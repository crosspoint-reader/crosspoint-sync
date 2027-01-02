import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Download, ImagePlus, Loader2, RotateCcw, RotateCw, Search, Send as SendIcon, Undo2 } from 'lucide-react'
import ImportedAssets, { runImportedAsset } from './ImportedAssets.jsx'
import { isApp } from './api.js'
import { reader, sendFile } from './catalogs.js'
import { connect, folders, loadDevicePrefs, makeFolder } from './device.js'
import { findReader, readerFor, readers, refreshReaders } from './readers.js'
import { isIosApp, saveImage, savedMessage } from './shareCard.js'
import { Card, EmptyState, notify, Spinner, Toggle } from './ui.jsx'
import { locale, t, translateError } from './i18n.js'
import { CATEGORIES, canFilter, communityPage, fullImage } from './wallpaper/community.js'
import { DEFAULTS, DITHERS, autoLevels, placement, renderWallpaper, toBmp } from './wallpaper/render.js'

// Sleep-screen wallpaper creator, ported from zgredex's crosspoint-pxc-converter.
// Settings other than the picture are remembered per device.
const PREFS = 'crosspoint-wallpaper'
function loadPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS)) ?? {}
    return { ...DEFAULTS, device: readerFor(saved.device).id, dither: saved.dither ?? DEFAULTS.dither }
  } catch {
    return DEFAULTS
  }
}

const section = 'font-display text-xl text-stone-900'
const row = 'flex min-h-13 items-center gap-3 px-5 text-base text-stone-900'

function Slider({ label, value, min, max, step, onChange, format = (v) => v }) {
  return (
    <label className={row}>
      <span className="w-20 shrink-0">{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="min-w-0 flex-1 accent-brand-500" />
      <span className="w-11 text-right text-sm tabular-nums text-stone-500">{format(value)}</span>
    </label>
  )
}

function Choice({ label, value, options, onChange }) {
  return (
    <label className={row}>
      <span className="shrink-0">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} className="h-11 min-w-0 flex-1 truncate bg-transparent text-right text-stone-500 outline-none">
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  )
}

// Grid columns for the community grid: grid-cols-3 sm:grid-cols-4 lg:grid-cols-6.
const COLUMN_QUERIES = [
  ['(min-width: 64rem)', 6],
  ['(min-width: 40rem)', 4],
]
function useColumns() {
  const current = () => COLUMN_QUERIES.find(([q]) => window.matchMedia(q).matches)?.[1] ?? 3
  const [cols, setCols] = useState(current)
  useEffect(() => {
    const lists = COLUMN_QUERIES.map(([q]) => window.matchMedia(q))
    const on = () => setCols(current())
    lists.forEach((l) => l.addEventListener('change', on))
    return () => lists.forEach((l) => l.removeEventListener('change', on))
  }, [])
  return cols
}

// Community wallpapers from readme.club: category, search and paging in the app;
// the newest 50 (search by title) in a plain browser.
function Community({ onPick }) {
  const [category, setCategory] = useState('')
  const [q, setQ] = useState('')
  const [query, setQuery] = useState('') // debounced q
  const [pages, setPages] = useState([]) // loaded pages of items
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  useEffect(() => {
    const t = setTimeout(() => setQuery(q), canFilter ? 400 : 0)
    return () => clearTimeout(t)
  }, [q])

  function load(page) {
    setLoading(true)
    setError(null)
    return communityPage({ category, q: query, page })
      .then((r) => {
        setPages((cur) => (page === 1 ? [r.items] : [...cur, r.items]))
        setTotal(r.total)
      })
      .catch((e) => setError(translateError(String(e?.message ?? e))))
      .finally(() => setLoading(false))
  }
  useEffect(() => {
    setPages([])
    load(1)
  }, [category, query])

  let items = pages.flat()
  // The RSS fallback has no server search: match titles here.
  if (!canFilter) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    items = items.filter((w) => words.every((t) => w.title.toLowerCase().includes(t)))
  }
  const more = canFilter && pages.length > 0 && pages.length * 32 < total && pages.at(-1).length > 0
  // Only whole rows while more can load; the remainder shows with the next page.
  const cols = useColumns()
  if (more && items.length >= cols) items = items.slice(0, items.length - (items.length % cols))

  return (
    <section className="mt-10">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 className="font-display text-xl text-stone-900">{t('wallpaper.community')}</h2>
        <a href="https://www.readme.club/wallpapers" target="_blank" rel="noreferrer" className="text-xs font-medium text-stone-500">
          {t('wallpaper.fromSite')}
        </a>
      </div>
      <div className="mt-3 flex max-w-xl gap-2">
        {canFilter && (
          <label className="flex h-11 shrink-0 items-center rounded-xl bg-surface px-3 ring-1 ring-stone-950/10">
            <span className="sr-only">{t('wallpaper.categoryLabel')}</span>
            <select value={category} onChange={(e) => setCategory(e.target.value)} className="h-full bg-transparent text-sm text-stone-900 outline-none">
              {CATEGORIES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-xl bg-surface px-3 ring-1 ring-stone-950/10 focus-within:ring-2 focus-within:ring-brand-500/60">
          <Search className="size-4 shrink-0 text-stone-400" />
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={canFilter ? t('wallpaper.search') : t('wallpaper.searchNewest')}
            className="h-full min-w-0 flex-1 bg-transparent text-sm text-stone-900 outline-none placeholder:text-stone-400"
          />
        </label>
      </div>
      {canFilter && total > 0 && <p className="mt-2 font-mono text-xs text-stone-500">{t('wallpaper.total', { count: total })}</p>}

      {items.length > 0 && (
        <div className="mt-4 grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-6">
          {items.map((w) => (
            <button key={w.id} type="button" onClick={() => onPick(w)} className="group min-w-0 text-left">
              <img
                src={w.thumb}
                alt=""
                loading="lazy"
                className="aspect-[3/5] w-full rounded-lg bg-stone-100 object-cover ring-1 ring-stone-950/10 transition group-active:scale-[0.97]"
              />
              <p className="mt-1 truncate text-xs text-stone-600">{w.title}</p>
            </button>
          ))}
        </div>
      )}
      {error ? (
        <p className="mt-4 text-sm text-stone-500">{t('wallpaper.loadFailed', { error })}</p>
      ) : loading ? (
        <div className="mt-6 grid place-items-center">
          <Loader2 className="size-6 animate-spin text-stone-400" />
        </div>
      ) : !items.length ? (
        <EmptyState compact icon={Search} title={t('wallpaper.noMatch')}>
          {t('wallpaper.noMatchHint')}
        </EmptyState>
      ) : (
        more && (
          <button
            type="button"
            onClick={() => load(pages.length + 1)}
            className="mx-auto mt-6 flex h-11 w-full max-w-xs items-center justify-center rounded-xl bg-surface px-6 text-sm font-semibold text-stone-800 ring-1 ring-stone-950/10 active:bg-stone-50 md:hover:bg-stone-50"
          >
            {t('wallpaper.loadMore')}
          </button>
        )
      )}
    </section>
  )
}

const decimals = (v, digits) => v.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits })
const baseName = (name) => name.replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'wallpaper'

const EDITOR = '#/send/wallpaper/edit'

export default function Wallpaper({ editing }) {
  const [img, setImg] = useState(null) // { el, name }
  const [status, setStatus] = useState(null) // { busy, text, error }
  const loaded = editing && img
  const shown = loaded || (editing && status) // loading, or it failed
  // The list stays while an image is open, so going back shows it as it was left.
  const listTop = useRef(0)
  useLayoutEffect(() => { window.scrollTo(0, shown ? 0 : listTop.current) }, [!shown])
  const [s, setS] = useState(loadPrefs)
  const [devices, setDevices] = useState(readers)
  // Pick the connected reader's model when it's reachable; otherwise keep the saved choice.
  useEffect(() => {
    refreshReaders()
      .then((list) => {
        setDevices(list)
        return connect(loadDevicePrefs().host)
      })
      .then(({ status }) => {
        const found = findReader(status.device)
        if (found) set({ device: found.id })
      })
      .catch(() => {})
  }, [])
  const [auto, setAuto] = useState(false)
  const canvas = useRef(null)
  const result = useRef(null)
  const input = useRef(null)
  const drag = useRef(null)

  const set = (patch) => {
    setS((cur) => {
      const next = { ...cur, ...patch }
      try {
        localStorage.setItem(PREFS, JSON.stringify({ device: next.device, dither: next.dither }))
      } catch {
        // remembered for this session only
      }
      return next
    })
    setStatus((cur) => (cur?.busy ? cur : null)) // the reader can turn up while an image loads
  }
  // Manual tone changes drop the auto-levels lock, like the web converter.
  const tone = (patch) => {
    setAuto(false)
    set(patch)
  }

  const imageRequest = useRef(0)
  const pendingImport = useRef(null)
  useEffect(() => () => { imageRequest.current += 1 }, [])
  useEffect(() => {
    if (img) return
    if (editing && !status) location.replace('#/send/wallpaper') // reloaded: the image is gone
    if (editing) return
    imageRequest.current += 1 // left before the image arrived
    setStatus(null)
  }, [editing])

  function load(src, name, failure, importId = null, objectURL = false) {
    const request = ++imageRequest.current
    pendingImport.current = importId
    const el = new Image()
    el.crossOrigin = 'anonymous' // community images: keep the canvas readable
    el.onload = () => {
      if (objectURL) URL.revokeObjectURL(src)
      if (request !== imageRequest.current) return
      if (!objectURL && location.hash !== EDITOR) return // left the community image just now
      pendingImport.current = null
      if (location.hash === EDITOR) window.scrollTo(0, 0)
      else listTop.current = window.scrollY
      setImg({ el, name, importId })
      setStatus(null)
      location.hash = EDITOR
      set({ zoom: 1, cx: 0.5, cy: 0.5, rotation: 0 })
      setAuto(true)
    }
    el.onerror = () => {
      if (objectURL) URL.revokeObjectURL(src)
      if (request === imageRequest.current) setStatus({ error: true, text: failure })
    }
    el.src = src
  }
  const open = (file, entry) => {
    if (!file) return
    setStatus(null)
    return load(URL.createObjectURL(file), file.name, t('wallpaper.notAnImage'), entry?.id, true)
  }
  const pick = async (w) => {
    const failed = t('wallpaper.downloadFailed')
    const request = ++imageRequest.current
    listTop.current = window.scrollY
    setImg(null)
    setStatus({ busy: true, text: t('wallpaper.loading') })
    location.hash = EDITOR
    try {
      const src = await fullImage(w)
      if (request === imageRequest.current) load(src, w.title, failed)
    } catch {
      if (request === imageRequest.current) setStatus({ error: true, text: failed })
    }
  }

  // Re-run auto levels when the framing changes while it's on.
  const framing = `${s.device}|${s.mode}|${s.zoom}|${s.cx}|${s.cy}|${s.rotation}|${s.background}`
  useEffect(() => {
    if (!img || !auto) return
    const t = setTimeout(() => setS((cur) => ({ ...cur, ...autoLevels(img.el, cur), gammaValue: 1 })), 150)
    return () => clearTimeout(t)
  }, [img, auto, framing])

  // Render on the next frame so slider drags stay smooth.
  useEffect(() => {
    if (!loaded) return
    const id = requestAnimationFrame(() => {
      const r = renderWallpaper(img.el, s)
      result.current = r
      const c = canvas.current
      if (!c) return
      c.width = r.w
      c.height = r.h
      c.getContext('2d').putImageData(r.preview, 0, 0)
    })
    return () => cancelAnimationFrame(id)
  }, [loaded, s])

  // Drag the preview to move the crop. A finger holds first, so a swipe still scrolls the page.
  const [moving, setMoving] = useState(false)
  const holding = useRef(null) // { x, y, timer }
  const onPointerDown = (e) => {
    if (s.mode !== 'fill') return
    const { clientX: x, clientY: y } = e
    const start = () => {
      drag.current = { x, y, cx: s.cx, cy: s.cy }
      setMoving(true)
    }
    if (e.pointerType !== 'mouse') holding.current = { x, y, timer: setTimeout(start, 300) }
    else {
      e.currentTarget.setPointerCapture(e.pointerId)
      start()
    }
  }
  useEffect(() => {
    if (!loaded) return
    const el = canvas.current
    const keepPage = (e) => { if (drag.current) e.preventDefault() } // React's own touchmove can't stop a scroll
    el.addEventListener('touchmove', keepPage, { passive: false })
    return () => el.removeEventListener('touchmove', keepPage)
  }, [loaded])
  const onPointerMove = (e) => {
    const d = drag.current
    if (!d) {
      const h = holding.current
      if (h && Math.hypot(e.clientX - h.x, e.clientY - h.y) > 10) clearTimeout(h.timer)
      return
    }
    const p = placement(img.el, s)
    const perScreenPx = p.w / e.currentTarget.getBoundingClientRect().width // device px per CSS px
    const clamp = (v) => Math.min(1, Math.max(0, v))
    set({
      cx: clamp(d.cx - ((e.clientX - d.x) * perScreenPx) / p.scale / p.sw),
      cy: clamp(d.cy - ((e.clientY - d.y) * perScreenPx) / p.scale / p.sh),
    })
  }
  const endDrag = () => {
    // Store the clamped centre so the next drag starts where the crop visibly is.
    if (drag.current) {
      const p = placement(img.el, s)
      set({ cx: (p.w / 2 - p.dx) / p.scale / p.sw, cy: (p.h / 2 - p.dy) / p.scale / p.sh })
    }
    drag.current = null
    clearTimeout(holding.current?.timer)
    setMoving(false)
  }

  // Every option but the device, as when the image opened.
  const startOver = () => {
    const fresh = { ...DEFAULTS, device: s.device }
    set({ ...fresh, ...autoLevels(img.el, fresh), gammaValue: 1 })
    setAuto(true)
  }

  const fileName = () => `${baseName(img.name)}-${s.device}-${Date.now().toString(36).slice(-4)}.bmp`

  async function send() {
    setStatus({ busy: true, text: t('wallpaper.sending') })
    const prefs = { ...loadDevicePrefs(), optimize: false, renameFromMetadata: false }
    try {
      const file = new File([toBmp(renderWallpaper(img.el, s))], fileName(), { type: 'image/bmp' })
      const upload = async () => {
        const base = await reader(prefs)
        let folder = '/.sleep'
        try {
          await sendFile(file, { ...prefs, folder })
        } catch {
          // No /.sleep yet, and the reader won't create dot folders over Wi-Fi: use /sleep,
          // which CrossPoint reads whenever /.sleep has no wallpapers.
          folder = '/sleep'
          if (!(await folders(base)).includes('sleep')) await makeFolder(base, '/', 'sleep')
          await sendFile(file, { ...prefs, folder })
        }
        return folder
      }
      const folder = await (img.importId ? runImportedAsset(img.importId, upload) : upload())
      setImg(current => current === img ? { ...current, importId: null } : current)
      setStatus(null)
      notify({ title: t('wallpaper.sent'), detail: t('wallpaper.sentTo', { file: file.name, folder }) })
    } catch (e) {
      setStatus(null)
      notify({ error: true, title: t('wallpaper.sendFailed'), detail: translateError(String(e?.message ?? e)) })
    }
  }

  async function save() {
    setStatus({ busy: true, text: t('common.saving') })
    try {
      const name = fileName()
      const saved = await saveImage(toBmp(result.current), { fileName: name })
      setStatus(null)
      // iOS keeps the BMP as is in Files; Photos would need it converted.
      const ios = !saved.photos && isIosApp()
      notify({
        title: saved.photos ? t('wallpaper.savedPhotos') : ios ? t('wallpaper.savedFiles') : isApp ? t('wallpaper.savedDownloads') : t('wallpaper.downloaded'),
        detail: ios ? savedMessage(saved) : name,
      })
    } catch (e) {
      setStatus(null)
      notify({ error: true, title: t('wallpaper.saveFailed'), detail: translateError(String(e?.message ?? e)) })
    }
  }

  const { width: w, height: h } = readerFor(s.device)
  const actionBase = 'flex h-12 items-center justify-center gap-2 rounded-xl text-sm font-semibold transition active:scale-[0.98] disabled:opacity-50'

  return (
    <div className="mt-5">
      <div hidden={!!shown}><ImportedAssets kind="wallpaper" actionLabel={t('wallpaper.edit')} onAction={open} removeAfter={false} onRemoved={entry => {
        if (pendingImport.current === entry.id) { imageRequest.current += 1; pendingImport.current = null }
        setImg(current => current?.importId === entry.id ? { ...current, importId: null } : current)
      }} actionDisabled={!!status?.busy} removalDisabled={!!status?.busy} /></div>

      <input
        ref={input}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          open(e.target.files?.[0])
          e.target.value = ''
        }}
      />

      {!shown ? (
        <button
          onClick={() => input.current?.click()}
          className="flex w-full max-w-xl items-center gap-3 rounded-xl border border-dashed border-stone-300 p-4 text-left transition active:scale-[0.99] md:hover:border-stone-400"
        >
          <ImagePlus className="size-6 shrink-0 text-brand-500" strokeWidth={1.5} />
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-stone-900">{t('wallpaper.choosePhoto')}</span>
            <span className="block text-xs text-stone-500">{t('wallpaper.choosePhotoHint')}</span>
          </span>
        </button>
      ) : null}
      {!img && status?.busy ? <Spinner>{status.text}</Spinner> : !loaded && status?.text && <p className={`mt-3 text-sm ${status.error ? 'text-red-700' : 'text-stone-600'}`}>{status.text}</p>}
      <div hidden={!!shown}><Community onPick={pick} /></div>
      {loaded && (
        <div className="md:grid md:grid-cols-[minmax(0,22rem)_1fr] md:items-start md:gap-8">
          <div className="md:sticky md:top-6">
            <canvas
              ref={canvas}
              width={w}
              height={h}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              style={{ imageRendering: 'pixelated' }}
              className={`mx-auto block h-auto max-h-[60vh] w-auto max-w-full rounded-xl bg-surface ${moving ? 'ring-2 ring-brand-500/60' : 'ring-1 ring-stone-950/10'} ${
                s.mode === 'fill' ? 'cursor-grab touch-pan-y active:cursor-grabbing' : ''
              }`}
            />
            <p className="mt-2 text-center font-mono text-[0.65rem] text-stone-400">
              {w}×{h}
              {s.mode === 'fill' && ` · ${t('wallpaper.holdHint')}`}
            </p>
          </div>

          <div className="mt-6 md:mt-0">
            <h2 className={section}>{t('wallpaper.layout')}</h2>
            <Card className="mt-3 divide-y divide-stone-100">
              <Choice label={t('wallpaper.device')} value={s.device} options={devices.map((d) => [d.id, `${d.name} (${d.width}×${d.height})`])} onChange={(device) => set({ device })} />
              <Choice label={t('wallpaper.size')} value={s.mode} options={[['fill', t('wallpaper.fill')], ['fit', t('wallpaper.fit')]]} onChange={(mode) => set({ mode })} />
              {s.mode === 'fill' ? (
                <Slider label={t('wallpaper.zoom')} value={s.zoom} min={1} max={4} step={0.05} onChange={(zoom) => set({ zoom })} format={(v) => `${decimals(v, 1)}×`} />
              ) : (
                <Choice label={t('wallpaper.edges')} value={s.background} options={[['white', t('wallpaper.white')], ['black', t('wallpaper.black')]]} onChange={(background) => set({ background })} />
              )}
              <div className={row}>
                <span className="flex-1">{t('wallpaper.rotate')}</span>
                {[[t('wallpaper.rotateLeft'), RotateCcw, 270], [t('wallpaper.rotateRight'), RotateCw, 90]].map(([label, Icon, by]) => (
                  <button key={label} type="button" aria-label={label} onClick={() => set({ rotation: (s.rotation + by) % 360 })} className="-mr-3 grid size-11 place-items-center rounded-full text-stone-600 active:bg-stone-100">
                    <Icon className="size-5" />
                  </button>
                ))}
              </div>
            </Card>

            <div className="mt-6 flex items-center justify-between">
              <h2 className={section}>{t('wallpaper.tone')}</h2>
              <button
                type="button"
                onClick={() => tone({ blackPoint: 0, whitePoint: 255, gammaValue: 1, contrastValue: 0, invert: false })}
                className="-my-2 h-11 px-2 text-sm font-semibold text-brand-600"
              >
                {t('wallpaper.reset')}
              </button>
            </div>
            <Card className="mt-3 divide-y divide-stone-100">
              <label className={row}><span className="flex-1">{t('wallpaper.auto')}</span><Toggle checked={auto} label={t('wallpaper.auto')} onChange={setAuto} /></label>
              <Slider label={t('wallpaper.blacks')} value={s.blackPoint} min={0} max={254} step={1} onChange={(v) => tone({ blackPoint: Math.min(v, s.whitePoint - 1) })} />
              <Slider label={t('wallpaper.whites')} value={s.whitePoint} min={1} max={255} step={1} onChange={(v) => tone({ whitePoint: Math.max(v, s.blackPoint + 1) })} />
              <Slider label={t('wallpaper.gamma')} value={s.gammaValue} min={0.3} max={3} step={0.05} onChange={(gammaValue) => tone({ gammaValue })} format={(v) => decimals(v, 2)} />
              <Slider label={t('wallpaper.contrast')} value={s.contrastValue} min={-100} max={100} step={1} onChange={(contrastValue) => tone({ contrastValue })} />
              <label className={row}><span className="flex-1">{t('wallpaper.invert')}</span><Toggle checked={s.invert} label={t('wallpaper.invert')} onChange={(invert) => tone({ invert })} /></label>
              <Choice label={t('wallpaper.dithering')} value={s.dither} options={DITHERS} onChange={(dither) => set({ dither })} />
            </Card>

            <div className="mt-6 grid grid-cols-2 gap-2">
              {isApp && (
                <button onClick={send} disabled={status?.busy} className={`${actionBase} col-span-2 bg-brand-500 text-white md:hover:bg-brand-600`}>
                  {status?.busy ? <Loader2 className="size-5 animate-spin" /> : <SendIcon className="size-5" />} {t('wallpaper.send')}
                </button>
              )}
              <button onClick={save} disabled={status?.busy} className={`${actionBase} bg-surface text-stone-800 ring-1 ring-stone-950/10`}>
                <Download className="size-4" /> {t('wallpaper.saveImage')}
              </button>
              <button onClick={startOver} disabled={status?.busy} className={`${actionBase} bg-surface text-stone-800 ring-1 ring-stone-950/10`}>
                <Undo2 className="size-4" /> {t('wallpaper.startOver')}
              </button>
            </div>
            {status?.text && <p className={`mt-3 text-sm ${status.error ? 'text-red-700' : 'text-stone-600'}`}>{status.text}</p>}
            <p className="mt-3 text-xs/5 text-stone-500">
              {t('wallpaper.readerHint')}
            </p>
          </div>
        </div>
      )}
    </div>
  )
}
