import { useEffect, useId, useRef, useState } from 'react'
import { Copy, Download, X } from 'lucide-react'
import { isApp } from './api.js'
import {
  CLIPPING_PLATFORMS, PLATFORMS, canShareMarkdown, canShareNatively, clippingMarkdown,
  copyImage, copyImageAltText, postMarkdown, postMicroblogInApp, postTo, saveImage, shareMarkdown, shareNatively, shareText,
} from './shareCard.js'
import { ShareIcon, Spinner } from './ui.jsx'
import { useSheet } from './tabbar.js'
import { blobUrl, nativeSheets, useNativeSheet } from './nativeSheet.js'

// Preview a generated share card, then share it natively, copy/save it, or post it
// Used for clippings, the stats card and reading progress.
// `autoShare` attempts native sharing as soon as the card is ready. The Share
// button remains available if the platform requires a fresh user gesture.
// `controls` ({ rows, onField }) are the native sheet's version of `children`.
export default function ShareSheet({ heading, meta, render, renderKey, onClose, autoShare = false, children, controls, clipping = false }) {
  const [card, setCard] = useState(null) // { blob, url, data }
  const [status, setStatus] = useState(null)
  const autoShared = useRef(false)
  const [imageError, setImageError] = useState(false)
  const [format, setFormat] = useState('Image')
  const [includeNote, setIncludeNote] = useState(false)
  const sharedMeta = clipping && !includeNote ? { ...meta, note: undefined } : meta
  const textMode = clipping && format === 'Text'
  const markdown = textMode ? clippingMarkdown(sharedMeta) : ''
  useSheet(!nativeSheets())

  useEffect(() => {
    setCard(null)
    setImageError(false)
    let url
    let live = true
    ;(async () => {
      const blob = await render(sharedMeta)
      const data = nativeSheets() ? await blobUrl(blob) : undefined
      if (!live) return
      url = URL.createObjectURL(blob)
      setCard({ blob, url, data })
      if (autoShare && !autoShared.current && canShareNatively(blob)) {
        autoShared.current = true
        shareNatively(blob, sharedMeta).catch(() => {})
      }
    })().catch(() => live && setImageError(true))
    return () => {
      live = false
      if (url) URL.revokeObjectURL(url)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renderKey, includeNote])

  const native = textMode ? canShareMarkdown(markdown) : card && canShareNatively(card.blob)
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  const mobile = ios || /android/i.test(navigator.userAgent)
  const desktop = !mobile
  const platforms = [
    ...(desktop || clipping ? PLATFORMS : []),
    ...(clipping ? CLIPPING_PLATFORMS : []),
  ]
  const error = status?.error || (!textMode && imageError && "Couldn't make the share card.")
  async function act(fn, done) {
    setStatus({ busy: true })
    try {
      const note = await fn()
      setStatus(note ? { note: done(note) } : null)
    } catch (e) {
      if (e?.name !== 'AbortError') setStatus({ error: "That didn't work on this device." })
      else setStatus(null)
    }
  }

  function copyText(text, message) {
    return act(async () => {
      await navigator.clipboard.writeText(text)
      return true
    }, () => message)
  }

  function shareSelectedFormat() {
    if (textMode) return act(() => shareMarkdown(markdown, sharedMeta.title), () => null)
    return act(async () => {
      const altCopied = clipping && copyImageAltText(sharedMeta)
      await shareNatively(card.blob, sharedMeta, { imageOnly: clipping })
      return altCopied
    }, () => 'Alt text copied to the clipboard.')
  }

  function post(platform) {
    const microblogApp = isApp && ios && platform.id === 'microblog'
    if (textMode) {
      return act(() => microblogApp ? postMicroblogInApp(markdown) : postMarkdown(platform, sharedMeta), () => null)
    }
    return act(async () => {
      if (!clipping) return await postTo(platform, card.blob, sharedMeta) ? 'copied' : 'opened'
      const copy = () => copyImage(card.blob, sharedMeta, { imageOnly: true })
      if (!microblogApp) return postMarkdown(platform, sharedMeta, copy)
      const copied = await copy()
      await postMicroblogInApp(clippingMarkdown(sharedMeta))
      return copied ? 'copied' : 'opened'
    }, (result) => {
      if (result === 'blocked') return `Allow pop-ups to open your ${platform.name} draft.`
      return result === 'copied'
        ? `Image copied. Paste it into your ${platform.name} post.`
        : `Opened ${platform.name}. Save the image to attach it.`
    })
  }

  const copyMarkdown = () => copyText(markdown, 'Markdown copied to the clipboard.')
  const copyCard = () => act(() => copyImage(card.blob, sharedMeta, { imageOnly: clipping }).then((ok) => (ok ? 'copied' : 'nocopy')), (r) => (r === 'copied' ? 'Image copied to the clipboard.' : "This device can't copy images; use Save instead."))
  const saveCard = () => act(() => saveImage(card.blob, sharedMeta).then((r) => (r.photos ? 'photos' : 'saved')), (n) => (n === 'photos' ? 'Saved to your photos.' : desktop ? 'Saved to your Downloads folder.' : 'Image saved.'))
  const copyAlt = () => copyText(shareText(sharedMeta), 'Alt text copied to the clipboard.')
  const chooseFormat = (option) => { setFormat(option); setStatus(null) }
  const toggleNote = () => { setIncludeNote((current) => !current); setStatus(null) }
  const shareLabel = clipping ? (textMode ? 'Share text' : 'Share image') : 'Share'
  const busy = !!status?.busy
  const message = error || status?.note

  const inNative = useNativeSheet(useId(), { title: heading, rows: [
    ...(controls?.rows ?? []),
    clipping && { id: 'format', kind: 'segmented', label: '', value: format, disabled: busy, options: ['Image', 'Text'].map((value) => ({ value, label: value })) },
    textMode ? { id: 'markdown', kind: 'textarea', label: 'Markdown preview', placeholder: 'Markdown preview', value: markdown, disabled: true }
      : { id: 'card', kind: 'image', label: 'Share card preview', ...(card?.data && { image: card.data }), disabled: imageError },
    clipping && meta.note && { id: 'note', kind: 'toggle', label: 'Include note', on: includeNote, ...(!textMode && { detail: 'Long notes may be shortened on the image.' }) },
    native && { id: 'share', kind: 'submit', label: shareLabel, sfSymbol: 'square.and.arrow.up', disabled: busy },
    { id: 'copy', kind: 'buttons', label: '', disabled: busy || (!textMode && !card), options: textMode
      ? [{ value: 'copy-markdown', label: 'Copy Markdown', sfSymbol: 'doc.on.doc' }]
      : [{ value: 'copy-image', label: 'Copy image', sfSymbol: 'doc.on.doc' }, { value: 'save-image', label: 'Save image', sfSymbol: 'square.and.arrow.down' }] },
    clipping && !textMode && navigator.clipboard?.writeText && { id: 'alt', kind: 'buttons', label: '', disabled: busy, options: [{ value: 'copy-alt', label: 'Copy alt text', sfSymbol: 'doc.on.doc' }] },
    message && { id: 'status', kind: 'text', label: message, destructive: !!error },
    platforms.length > 0 && { id: 'post-group', kind: 'section' },
    platforms.length > 0 && { id: 'post-hint', kind: 'text', label: clipping && !textMode ? 'Post to: opens a draft with the clipping text and copies the image for you to paste.' : 'Post to' },
    platforms.length > 0 && { id: 'post', kind: 'buttons', label: '', max: 3, disabled: busy || (!textMode && !card), options: platforms.map((p) => ({ value: `post-${p.id}`, label: p.name })) },
  ].filter(Boolean) }, {
    onField: (id, value) => {
      if (id === 'format') chooseFormat(value)
      else if (id === 'note') toggleNote()
      else controls?.onField(id, value)
    },
    onSubmit: shareSelectedFormat,
    onRow: (id) => ({ 'copy-markdown': copyMarkdown, 'copy-image': copyCard, 'save-image': saveCard, 'copy-alt': copyAlt }[id] ?? (() => post(platforms.find((p) => `post-${p.id}` === id))))(),
    onDismiss: onClose,
  })
  if (inNative) return null

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center pr-[var(--safe-right)] pl-[var(--safe-left)] md:items-center">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative max-h-[92dvh] w-full overflow-y-auto overscroll-contain rounded-t-[28px] bg-stone-50 p-5 pb-[max(1.25rem,var(--safe-bottom))] md:max-w-md md:rounded-[28px] md:p-6">
        <div className="mx-auto mb-4 h-1.5 w-10 rounded-full bg-stone-300 md:hidden" />
        <button onClick={onClose} className="absolute top-3 right-3 grid size-10 place-items-center rounded-full text-stone-500 active:bg-stone-200" aria-label="Close">
          <X className="size-5" />
        </button>
        <h2 className="font-display text-xl font-semibold text-stone-900">{heading}</h2>
        {children}
        {clipping && (
          <div role="group" aria-label="Share format" className="mt-4 grid grid-cols-2 gap-1 rounded-xl bg-stone-100 p-1">
            {['Image', 'Text'].map((option) => (
              <button
                key={option}
                aria-pressed={format === option}
                disabled={status?.busy}
                onClick={() => chooseFormat(option)}
                className="h-10 rounded-lg text-sm font-semibold text-stone-700 aria-pressed:bg-surface aria-pressed:shadow-sm"
              >
                {option}
              </button>
            ))}
          </div>
        )}
        {textMode ? (
          <textarea
            aria-label="Markdown preview"
            readOnly
            value={markdown}
            rows={6}
            className="mt-4 w-full resize-none rounded-xl bg-surface p-3 font-mono text-sm text-stone-800 ring-1 ring-stone-950/10"
          />
        ) : (
          <div className="mx-auto mt-4 aspect-[4/5] w-full max-w-72 overflow-hidden rounded-xl shadow-lg ring-1 ring-stone-950/10">
            {card ? <img src={card.url} alt="Share card preview" className="size-full" /> : !imageError && <div className="grid size-full place-items-center bg-cover"><Spinner /></div>}
          </div>
        )}
        {clipping && meta.note && <div className="mt-4 px-1">
          <button type="button" aria-pressed={includeNote} onClick={toggleNote}
            className="min-h-11 text-sm font-semibold text-brand-600 underline underline-offset-2">
            {includeNote ? 'Remove note' : 'Include note'}
          </button>
          {format === 'Image' && <p className="mt-2 text-xs text-stone-500">Long notes may be shortened on the image.</p>}
        </div>}

        {native && (
          <button
            disabled={status?.busy}
            onClick={shareSelectedFormat}
            className="mt-5 flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-brand-500 text-base font-semibold text-white shadow-sm active:scale-[0.98] disabled:opacity-60"
          >
            <ShareIcon className="size-5" /> {shareLabel}
          </button>
        )}

        {textMode ? (
          <button
            disabled={status?.busy}
            onClick={copyMarkdown}
            className="mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-surface text-sm font-semibold text-stone-700 ring-1 ring-stone-950/10 active:bg-stone-100 disabled:opacity-50"
          >
            <Copy className="size-4" /> Copy Markdown
          </button>
        ) : (
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              disabled={!card || status?.busy}
              onClick={copyCard}
              className="flex h-12 items-center justify-center gap-2 rounded-2xl bg-surface text-sm font-semibold text-stone-700 ring-1 ring-stone-950/10 active:bg-stone-100 disabled:opacity-50"
            >
              <Copy className="size-4" /> Copy image
            </button>
            <button
              disabled={!card || status?.busy}
              onClick={saveCard}
              className="flex h-12 items-center justify-center gap-2 rounded-2xl bg-surface text-sm font-semibold text-stone-700 ring-1 ring-stone-950/10 active:bg-stone-100 disabled:opacity-50"
            >
              <Download className="size-4" /> Save image
            </button>
            {clipping && navigator.clipboard?.writeText && (
              <button
                disabled={status?.busy}
                onClick={copyAlt}
                className="col-span-2 flex h-12 items-center justify-center gap-2 rounded-2xl bg-surface text-sm font-semibold text-stone-700 ring-1 ring-stone-950/10 active:bg-stone-100 disabled:opacity-50"
              >
                <Copy className="size-4" /> Copy alt text
              </button>
            )}
          </div>
        )}

        {platforms.length > 0 && (
          <>
            <p className="mt-5 text-xs font-medium text-stone-500">Post to</p>
            {clipping && !textMode && (
              <p className="mt-1 text-sm text-stone-600">
                Choose a destination to open a draft with the clipping text and copy the image for you to paste.
              </p>
            )}
            <div className={`mt-2 grid grid-cols-3 gap-2 ${clipping ? '' : 'sm:grid-cols-5'}`}>
              {platforms.map((p) => (
                <button
                  key={p.id}
                  disabled={(!textMode && !card) || status?.busy}
                  onClick={() => post(p)}
                  className="h-11 rounded-xl bg-surface text-sm font-semibold text-stone-700 ring-1 ring-stone-950/10 active:bg-stone-100 disabled:opacity-50 md:hover:bg-stone-100"
                >
                  {p.name}
                </button>
              ))}
            </div>
          </>
        )}

        {message && (
          <p className={`mt-4 text-center text-sm ${error ? 'text-red-600' : 'text-stone-600'}`}>{message}</p>
        )}
      </div>
    </div>
  )
}
