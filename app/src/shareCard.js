import parseTweet from 'twitter-text/dist/parseTweet.js'
import tweetConfigs from 'twitter-text/dist/configs.js'
import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'
import { http, ipcBytes, isApp, loadSession } from './api.js'
import { crossPaperCredit } from './crossPaperAttribution.js'
import { t } from './i18n.js'

// Clipping share cards: a 1080x1350 image (the portrait size feeds prefer) drawn
// on a canvas with the app's own fonts and colours, then handed to the native
// share sheet (Android bridge in MainActivity.kt, Web Share on iOS/macOS).

const W = 1080
const H = 1350
const PAD = 96
const C = {
  paper: '#f5f4ef',
  ink: '#292524',
  soft: '#78716c',
  faint: '#a8a29e',
  rule: '#d6d3d1',
  brand: '#3d6652',
  brandSoft: '#b3cfc2',
  brandRule: '#8fb9a6',
  tray: '#e8e6dd',
}
const NOTE_FONT = '500 46px Caveat'
const NOTE_LH = 64

export async function loadImage(url, viaApp) {
  const image = async (res) => {
    if (!res.ok) return null
    return createImageBitmap(await res.blob())
  }
  const get = viaApp ? http : fetch
  try {
    // Remote covers go through Rust in the app: a cross-origin image would taint the canvas.
    const direct = await image(await get(url))
    if (direct) return direct
  } catch {
    // In a browser the image can still be visible in <img> while CORS keeps its bytes unreadable.
  }
  if (!/^https?:\/\//.test(url)) return null
  const session = loadSession()
  if (!session) return null
  try {
    return await image(await get(`${session.server}/api/v1/cover-image?url=${encodeURIComponent(url)}`, {
      credentials: 'omit',
      headers: { 'x-auth-user': session.username, 'x-auth-key': session.key },
    }))
  } catch {
    return null
  }
}

function wrap(ctx, text, width) {
  const lines = []
  for (const para of text.split(/\n+/)) {
    let line = ''
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word
      if (ctx.measureText(next).width > width && line) {
        lines.push(line)
        line = word
      } else line = next
      // File names and Japanese have no spaces to break at, so split them where the line is full.
      if (ctx.measureText(line).width > width) {
        let part = ''
        for (const { segment } of graphemes.segment(line)) {
          if (part && ctx.measureText(part + segment).width > width) {
            lines.push(part)
            part = ''
          }
          part += segment
        }
        line = part
      }
    }
    if (line) lines.push(line)
  }
  return lines
}

function fitLine(ctx, line, width, forceEllipsis = false) {
  if (!forceEllipsis && ctx.measureText(line).width <= width) return line
  const parts = Array.from(graphemes.segment(line), ({ segment }) => segment)
  while (parts.length && ctx.measureText(`${parts.join('')}…`).width > width) parts.pop()
  return `${parts.join('').trimEnd()}…`
}

// Largest font size (68 down to 34) whose wrapped quote fits the box; beyond that, truncate.
function fitQuote(ctx, text, width, height) {
  for (let size = 88; size >= 34; size -= 2) {
    ctx.font = `italic 400 ${size}px Lora`
    const lh = Math.round(size * 1.42)
    const lines = wrap(ctx, text, width)
    if (lines.length * lh <= height) return { size, lh, lines }
  }
  const size = 34
  const lh = Math.round(size * 1.42)
  ctx.font = `italic 400 ${size}px Lora`
  const lines = wrap(ctx, text, width).slice(0, Math.floor(height / lh))
  const last = lines[lines.length - 1]
  lines[lines.length - 1] = /\s/.test(last) ? last.replace(/\s*\S*$/, '…') : fitLine(ctx, last, width, true)
  return { size, lh, lines }
}

function coverPlaceholder(ctx, x, y, w, h, title, r = 10) {
  ctx.fillStyle = '#ebe7dd'
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, r)
  ctx.fill()
  ctx.fillStyle = C.ink
  ctx.font = '600 22px Lora'
  wrap(ctx, title, w - 28)
    .slice(0, 5)
    .forEach((l, i) => ctx.fillText(l, x + 14, y + 38 + i * 28))
}

export async function renderCard({ quote, title, author, chapter, coverUrl, source, note }) {
  // Fonts are split by script, so ask for the letters of everything drawn.
  const text = [t('shareCard.passage'), quote, title, author, chapter, note, ...Object.values(source ?? {})].join(' ')
  await Promise.all(
    ['italic 400 48px Lora', '600 48px Lora', '500 34px "Inter Variable"', '500 40px Caveat', '500 30px Caveat', '400 24px "Geist Mono"'].map((f) =>
      document.fonts.load(f, text)
    )
  )
  const [cover, logo] = await Promise.all([coverUrl ? loadImage(coverUrl, isApp) : null, loadImage(`${import.meta.env.BASE_URL}logo.png`, false)])

  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d')

  // Paper with a faint grain, like the app's covers.
  ctx.fillStyle = C.paper
  ctx.fillRect(0, 0, W, H)
  ctx.fillStyle = 'rgba(0,0,0,0.035)'
  for (let i = 0; i < 9000; i++) ctx.fillRect(Math.random() * W, Math.random() * H, 1.5, 1.5)

  // The clipping's card as on the page: the passage, and its note in a tray below. The tray shows
  // up to four lines, or as few as two when the passage needs the room.
  ctx.textBaseline = 'alphabetic'
  const edge = 64
  const textX = edge + 64
  const textW = W - textX * 2
  ctx.font = NOTE_FONT
  const noteLines = note?.trim() ? wrap(ctx, note.trim(), textW - 32) : []
  let shown = Math.min(noteLines.length, 4)
  let tray, fitted
  do {
    tray = shown && shown * NOTE_LH + 112
    fitted = fitQuote(ctx, quote, textW, 560 - tray)
  } while (fitted.size < 52 && shown > 2 && shown--)
  const { size, lh, lines } = fitted
  const y0 = 156
  const trayY = y0 + lines.length * lh + 64
  const cardH = trayY + tray
  // Heading, card and book sit in the middle of the picture as one group.
  const top = (H - 260 - cardH) / 2
  ctx.save()
  ctx.translate(0, top)
  ctx.fillStyle = C.brand
  ctx.font = '500 48px Caveat'
  ctx.save()
  ctx.translate(edge + 8, -56)
  ctx.rotate(-0.02)
  ctx.fillText(t('shareCard.passage'), 0, 0)
  ctx.restore()

  ctx.save()
  ctx.shadowColor = 'rgba(0,0,0,0.12)'
  ctx.shadowBlur = 14
  ctx.shadowOffsetY = 4
  ctx.fillStyle = '#fff'
  ctx.beginPath()
  ctx.roundRect(edge, 0, W - edge * 2, cardH, 30)
  ctx.fill()
  if (shown) {
    ctx.shadowColor = 'transparent'
    ctx.clip()
    ctx.fillStyle = C.tray
    ctx.fillRect(edge, trayY, W - edge * 2, tray)
    // The perforated edge runs around a small pull tab at its centre; filling the path fills the tab.
    const tab = W / 2 - 46
    ctx.beginPath()
    ctx.moveTo(edge, trayY)
    ctx.lineTo(tab, trayY)
    ctx.arcTo(tab, trayY + 12, W / 2, trayY + 12, 10)
    ctx.arcTo(W - tab, trayY + 12, W - tab, trayY, 10)
    ctx.lineTo(W - tab, trayY)
    ctx.lineTo(W - edge, trayY)
    ctx.fillStyle = '#fff'
    ctx.fill()
    ctx.strokeStyle = '#c8c9bb'
    ctx.lineWidth = 3
    ctx.setLineDash([10, 8])
    ctx.stroke()
  }
  ctx.restore()
  ctx.fillStyle = C.brandSoft
  ctx.font = '600 180px Lora'
  ctx.fillText('“', textX - 12, y0 + 42)
  ctx.font = `italic 400 ${size}px Lora`
  ctx.fillStyle = C.ink
  lines.forEach((l, i) => ctx.fillText(l, textX, y0 + (i + 0.78) * lh))

  if (shown) {
    ctx.fillStyle = C.brandRule
    ctx.fillRect(textX, trayY + 56, 5, shown * NOTE_LH)
    ctx.fillStyle = C.ink
    ctx.font = NOTE_FONT
    noteLines.slice(0, shown).forEach((line, i) =>
      ctx.fillText(fitLine(ctx, line, textW - 32, i === shown - 1 && noteLines.length > shown), textX + 32, trayY + 56 + (i + 0.72) * NOTE_LH)
    )
  }
  ctx.restore()

  // Book: cover, title, author, chapter.
  const cx = edge
  const cy = top + cardH + 68
  const cw = 150
  const ch = 225
  if (cover) {
    ctx.save()
    ctx.shadowColor = 'rgba(0,0,0,0.22)'
    ctx.shadowBlur = 24
    ctx.shadowOffsetY = 10
    ctx.beginPath()
    ctx.roundRect(cx, cy, cw, ch, 10)
    ctx.fillStyle = '#fff'
    ctx.fill()
    ctx.restore()
    ctx.save()
    ctx.beginPath()
    ctx.roundRect(cx, cy, cw, ch, 10)
    ctx.clip()
    // Cover-fit crop to 2:3.
    const s = Math.max(cw / cover.width, ch / cover.height)
    ctx.drawImage(cover, cx + (cw - cover.width * s) / 2, cy + (ch - cover.height * s) / 2, cover.width * s, cover.height * s)
    ctx.restore()
  } else coverPlaceholder(ctx, cx, cy, cw, ch, title)

  const tx = cx + cw + 44
  const tw = W - tx - edge
  ctx.fillStyle = C.ink
  ctx.font = '600 46px Lora'
  const allTitleLines = wrap(ctx, title, tw)
  const titleLines = allTitleLines.slice(0, 2)
  // Centered beside the cover: the title's cap height, its lines, and what follows below.
  const below = source ? 91 : chapter ? (author ? 114 : 64) : author ? 60 : 0
  const ty = cy + (ch + 32 - (titleLines.length - 1) * 56 - below) / 2
  titleLines.forEach((l, i) => ctx.fillText(fitLine(ctx, l, tw, i === 1 && allTitleLines.length > 2), tx, ty + i * 56))
  let y = ty + titleLines.length * 56
  if (author && !source) {
    ctx.fillStyle = C.soft
    ctx.font = '500 32px "Inter Variable"'
    ctx.fillText(fitLine(ctx, author, tw), tx, y + 4)
    y += 50
  }
  if (chapter && !source) {
    ctx.fillStyle = C.faint
    ctx.font = '400 24px "Geist Mono"'
    ctx.fillText(fitLine(ctx, chapter.toUpperCase().slice(0, 40), tw), tx, y + 8)
  }
  if (source) {
    ctx.fillStyle = C.soft
    ctx.font = '500 22px "Inter Variable"'
    const titleCredit = wrap(ctx, source.title, tw)
    ctx.fillText(titleCredit[0] + (titleCredit.length > 1 ? '…' : ''), tx, y + 8)
    const origin = source.kind === 'kagi'
      ? `Kagi News${source.category ? ` · ${source.category}` : ''}` : source.feed
    ctx.fillText(wrap(ctx, `via CrossPaper · ${origin}`, tw)[0], tx, y + 35)
  }
  // Maker's mark.
  ctx.fillStyle = C.faint
  ctx.font = '500 26px "Inter Variable"'
  ctx.textAlign = 'right'
  ctx.fillText('CrossPoint Sync', W - edge, H - 58)
  ctx.textAlign = 'left'
  if (logo) {
    const lw = ctx.measureText('CrossPoint Sync').width
    ctx.save()
    ctx.beginPath()
    ctx.roundRect(W - edge - lw - 50, H - 90, 38, 38, 9)
    ctx.clip()
    ctx.drawImage(logo, W - edge - lw - 50, H - 90, 38, 38)
    ctx.restore()
  }

  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
}

const toBase64 = (blob) =>
  new Promise((resolve) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).split(',')[1])
    r.readAsDataURL(blob)
  })

const byline = ({ title, author, source }) => source ? crossPaperCredit(source) : `${title}${author ? `, ${author}` : ''}`

const limitedSourceByline = (source, limit) => {
  const credit = crossPaperCredit(source)
  if (credit.length <= limit) return credit
  const suffix = ' · via CrossPaper'
  return `${credit.slice(0, Math.max(0, limit - suffix.length - 1)).trimEnd()}…${suffix}`
}

/** "quote" — Title, Author, trimming the quote so the whole post fits `limit` characters. */
export function shareText(meta, limit = Infinity) {
  // Stats and other non-quote cards bring their own text.
  if (meta.text) return meta.text.length > limit ? `${meta.text.slice(0, limit - 1).replace(/\s+\S*$/, '')}\u2026` : meta.text
  const bylineTail = `${t('shareCard.quoteEnd')}\n\u2014 ${meta.source && Number.isFinite(limit) ? limitedSourceByline(meta.source, Math.max(0, limit - 6)) : byline(meta)}`
  const note = meta.note?.trim() || ''
  const noteRoom = Number.isFinite(limit) ? Math.max(0, limit - bylineTail.length - 5) : Infinity
  const noteTail = note && noteRoom > 0 ? `\n\n${note.length > noteRoom ? `${note.slice(0, noteRoom - 1).trimEnd()}…` : note}` : ''
  const tail = `${t('shareCard.quoteEnd')}${noteTail}${bylineTail.slice(t('shareCard.quoteEnd').length)}`
  const room = limit - tail.length - t('shareCard.quoteStart').length
  const quote = meta.quote.length > room ? `${meta.quote.slice(0, Math.max(0, room - 1)).replace(/\s+\S*$/, '')}\u2026` : meta.quote
  return `${t('shareCard.quoteStart')}${quote}${tail}`
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function xPrefix(text, limit) {
  if (limit <= 0) return ''
  const normalized = text.normalize()
  const result = parseTweet(normalized, { ...tweetConfigs.defaults, maxWeightedTweetLength: limit })
  if (result.weightedLength <= limit) return normalized

  // The parser's valid range accounts for whole URLs and emoji sequences.
  const end = result.validRangeEnd + 1
  const last = graphemes.segment(normalized).containing(end - 1)
  return normalized.slice(0, end === last.index + last.segment.length ? end : last.index)
}

function clippingMarkdownForX(quote, attribution, limit) {
  const full = quote + attribution
  if (parseTweet(full).weightedLength <= limit) return full

  const ellipsis = parseTweet('…').weightedLength
  const credit = parseTweet(attribution).weightedLength
  if (credit > limit - ellipsis - 2) {
    const prefix = '> …'
    const excerpt = xPrefix(attribution, limit - parseTweet(prefix).weightedLength - ellipsis)
    return `${prefix}${excerpt.trimEnd()}…`
  }
  const excerpt = xPrefix(quote, limit - credit - ellipsis).replace(/\n> ?$/, '').trimEnd()
  return `${excerpt === '>' ? '> ' : excerpt}…${attribution}`
}

export function clippingMarkdown(meta, limit = Infinity, platformId) {
  if (Number.isFinite(limit) && meta.note?.trim()) {
    const note = meta.note.trim()
    const measure = platformId === 'x'
      ? (value) => parseTweet(value).weightedLength
      : (value) => Array.from(graphemes.segment(value)).length
    const withoutNote = { ...meta, note: null }
    const addNote = (base) => {
      const attributionAt = base.lastIndexOf('\n\n— ')
      if (attributionAt < 0) return null
      const beforeCredit = base.slice(0, attributionAt)
      const credit = base.slice(attributionAt)
      const withNote = (value) => `${beforeCredit}\n\n${value}${credit}`
      const room = limit - measure(base) - measure('\n\n')
      if (room <= 0) return null
      if (measure(note) <= room) {
        const candidate = withNote(note)
        return measure(candidate) <= limit ? candidate : null
      }
      const excerpt = platformId === 'x'
        ? xPrefix(note, room - measure('…'))
        : Array.from(graphemes.segment(note), ({ segment }) => segment).slice(0, room - 1).join('')
      if (!excerpt) return null
      const candidate = withNote(`${excerpt.trimEnd()}…`)
      return measure(candidate) <= limit ? candidate : null
    }
    const base = clippingMarkdown(withoutNote, limit, platformId)
    const included = addNote(base)
    if (included) return included
    // Only shorten the passage when the full-limit draft has no room for a
    // visible note excerpt. Keep the credit and reserve a short note preview.
    const noteRoom = Math.min(measure(note), 24)
    const shortened = clippingMarkdown(withoutNote, Math.max(0, limit - noteRoom - measure('\n\n')), platformId)
    return addNote(shortened) ?? base
  }
  const quote = meta.quote.trim().split(/\r\n?|\n/).map((line) => line ? `> ${line}` : '>').join('\n')
  const attribution = `\n\n— ${byline(meta).replace(/\s+/g, ' ')}`
  const note = meta.note?.trim() ? `\n\n${meta.note.trim()}` : ''
  if (platformId === 'x') return clippingMarkdownForX(quote, attribution, limit)
  const full = quote + note + attribution
  if (full.length <= limit) return full

  const parts = Array.from(graphemes.segment(quote), ({ segment }) => segment)
  const credit = Array.from(graphemes.segment(attribution), ({ segment }) => segment)
  if (parts.length + credit.length <= limit) return full
  if (credit.length > limit - 3) return `> …${credit.slice(0, limit - 4).join('').trimEnd()}…`
  const excerpt = parts.slice(0, limit - credit.length - 1).join('').replace(/\n> ?$/, '').trimEnd()
  return `${excerpt === '>' ? '> ' : excerpt}…${attribution}`
}

export const canShareMarkdown = (text) =>
  Boolean(window.CrossPointShare?.shareText || (navigator.share && (navigator.canShare?.({ text }) ?? true)))

export async function shareMarkdown(text, title) {
  if (window.CrossPointShare?.shareText) return window.CrossPointShare.shareText(text, title)
  await navigator.share({ text })
}

const file = (blob) => new File([blob], 'clipping.png', { type: 'image/png' })

/** A native share sheet exists: Android's bridge, or Web Share with files (iOS, some desktops). */
export const canShareNatively = (blob) => Boolean(window.CrossPointShare || navigator.canShare?.({ files: [file(blob)] }))

export async function shareNatively(blob, meta, { imageOnly = false } = {}) {
  const text = imageOnly ? '' : shareText(meta)
  if (window.CrossPointShare) return window.CrossPointShare.share(text, await toBase64(blob), meta.title)
  await navigator.share({ files: [file(blob)], ...(text ? { text } : {}) })
}

/** Put the card on the clipboard (with the quote as text where supported). Returns false if unsupported. */
export async function copyImage(blob, meta, { imageOnly = false } = {}) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') return false
  const image = { 'image/png': blob }
  const formats = imageOnly ? [image] : [
    { ...image, 'text/plain': new Blob([shareText(meta)], { type: 'text/plain' }) },
    image,
  ]
  for (const parts of formats) {
    try {
      await navigator.clipboard.write([new ClipboardItem(parts)])
      return true
    } catch {
      // some platforms refuse mixed items; try image only
    }
  }
  return false
}

/** Save the card: Downloads in the app, a file download in a browser. */
export function saveImage(blob, meta) {
  return saveFile(blob, meta.fileName ?? t('shareCard.clippingFile', { title: meta.title }))
}

// Save a generated file on this device; resolves to { where, photos }.
// Android: MediaStore (images land in the gallery). iOS: images go to Photos,
// other files to the app's Documents (shown in Files). Desktop app: Downloads.
// Browser: a normal download.
export async function saveFile(blob, name) {
  const image = (blob.type || '').startsWith('image/')
  if (window.CrossPointFiles) {
    const result = window.CrossPointFiles.save(await ipcBytes(blob), name, blob.type || 'application/octet-stream')
    if (result.startsWith('error:')) throw new Error(result.slice(6))
    if (result !== 'unsupported') return { where: result, photos: image }
  }
  if (isApp) {
    const where = await invoke('save_file', await ipcBytes(blob), { headers: { 'x-name': encodeURIComponent(name) } })
    return { where, photos: where === 'Photos' }
  }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  return { where: name, photos: false }
}

// The iOS app, where saved files land in Files (On My iPhone → CrossPoint).
export const isIos = () => /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
export const isIosApp = () => isApp && isIos()

// Where saveFile put a document, for a status line.
export function savedMessage({ where }) {
  const filename = where.split('/').pop()
  return isIosApp()
    ? t('shareCard.savedInFiles', { filename })
    : isApp ? t(where.startsWith('Download/CrossPoint Sync/') ? 'shareCard.savedInSyncFolder' : 'shareCard.savedInDownloads', { filename }) : t('shareCard.downloaded', { filename })
}

// Compose pages that accept prefilled text. Images can't ride along in a URL, so
// the card goes on the clipboard first and the user pastes it into the post.
export const PLATFORMS = [
  { id: 'x', name: 'X', limit: 280, url: (t) => `https://x.com/intent/post?text=${encodeURIComponent(t)}` },
  { id: 'bluesky', name: 'Bluesky', limit: 300, url: (t) => `https://bsky.app/intent/compose?text=${encodeURIComponent(t)}` },
  { id: 'threads', name: 'Threads', limit: 500, url: (t) => `https://www.threads.net/intent/post?text=${encodeURIComponent(t)}` },
  { id: 'linkedin', name: 'LinkedIn', limit: 3000, url: (t) => `https://www.linkedin.com/feed/?shareActive=true&text=${encodeURIComponent(t)}` },
  {
    id: 'reddit',
    name: 'Reddit',
    limit: 10000,
    url: (text, meta) => `https://www.reddit.com/submit?type=TEXT&title=${encodeURIComponent(meta.postTitle ?? t('shareCard.from', { book: byline(meta) }))}&text=${encodeURIComponent(text)}`,
  },
]

export const CLIPPING_PLATFORMS = [
  { id: 'mastodon', name: 'Mastodon', limit: 500, url: (text) => `https://share.joinmastodon.org/#text=${encodeURIComponent(text)}` },
  { id: 'microblog', name: 'Micro.blog', url: (text) => `https://micro.blog/post?bookmarklet=true&text=${encodeURIComponent(text)}` },
]

function openPost(url) {
  if (isApp) return openUrl(url)
  window.open(url, '_blank', 'noopener')
}

export async function postMarkdown(platform, meta, copy) {
  const url = platform.url(clippingMarkdown(meta, platform.limit, platform.id), meta)
  if (!copy) return openPost(url)

  const copying = copy()
  if (isApp) {
    const copied = await copying
    await openPost(url)
    return copied ? 'copied' : 'opened'
  }

  // Reserve the tab during the click, while clipboard access is still pending.
  const destination = window.open('', '_blank')
  if (destination) destination.opener = null
  const copied = await copying
  if (!destination || destination.closed) return 'blocked'
  destination.location.replace(url)
  return copied ? 'copied' : 'opened'
}

export function postMicroblogInApp(text) {
  return invoke('open_microblog', { text })
}

export async function postTo(platform, blob, meta) {
  const copied = await copyImage(blob, meta)
  await openPost(platform.url(shareText(meta, platform.limit), meta))
  return copied
}

export async function copyImageAltText(meta) {
  try {
    if (!navigator.clipboard?.writeText) return false
    await navigator.clipboard.writeText(shareText(meta))
    return true
  } catch {
    return false
  }
}

// An empty card: paper with a faint grain.
function paperCanvas() {
  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = C.paper
  ctx.fillRect(0, 0, W, H)
  ctx.fillStyle = 'rgba(0,0,0,0.035)'
  for (let i = 0; i < 9000; i++) ctx.fillRect(Math.random() * W, Math.random() * H, 1.5, 1.5)
  return { canvas, ctx }
}

// Reading stats card: headline numbers, recently finished covers, and a 12-week
// pages chart. `tiles` are [label, value] pairs (value already formatted).
// Shared by the stats cards: paper background, "My reading" eyebrow, heading, headline numbers.
async function statsBase(heading, tiles, cols = 2, tilesTop = 400, eyebrow = t('shareCard.myReading')) {
  await Promise.all(['600 48px Lora', '500 34px "Inter Variable"', '500 40px Caveat', '400 24px "Geist Mono"'].map((f) => document.fonts.load(f)))
  const { canvas, ctx } = paperCanvas()

  ctx.fillStyle = C.brand
  ctx.font = '500 44px Caveat'
  ctx.save()
  ctx.translate(PAD, 150)
  ctx.rotate(-0.02)
  ctx.fillText(eyebrow, 0, 0)
  ctx.restore()
  ctx.fillStyle = C.ink
  shrinkFont(ctx, heading, 84, W - PAD * 2)
  ctx.fillText(heading, PAD, 250)

  // Headline numbers, `cols` per row.
  const colW = (W - PAD * 2) / cols
  tiles.slice(0, 4).forEach(([label, value], i) => {
    const x = PAD + (i % cols) * colW
    const y = tilesTop + Math.floor(i / cols) * 170
    ctx.fillStyle = C.ink
    shrinkFont(ctx, String(value), 76, colW - 24)
    ctx.fillText(String(value), x, y)
    ctx.fillStyle = C.soft
    ctx.font = '500 30px "Inter Variable"'
    ctx.fillText(fit(ctx, label, colW - 24), x, y + 48)
  })
  return { canvas, ctx, bottom: tilesTop + 48 + (Math.ceil(Math.min(tiles.length, 4) / cols) - 1) * 170 }
}

// "CrossPoint Sync" signature with the app logo, bottom right.
function signature(ctx, logo) {
  ctx.fillStyle = C.faint
  ctx.font = '500 26px "Inter Variable"'
  ctx.textAlign = 'right'
  ctx.fillText('CrossPoint Sync', W - PAD, H - 58)
  ctx.textAlign = 'left'
  if (logo) {
    const lw = ctx.measureText('CrossPoint Sync').width
    ctx.save()
    ctx.beginPath()
    ctx.roundRect(W - PAD - lw - 50, H - 90, 38, 38, 9)
    ctx.clip()
    ctx.drawImage(logo, W - PAD - lw - 50, H - 90, 38, 38)
    ctx.restore()
  }
}

// "MOODS  Adventurous · Dark · Tense" under the headline numbers. Returns the height used.
function moodLine(ctx, y, moods) {
  if (!moods?.length) return 0
  ctx.fillStyle = C.faint
  ctx.font = '400 22px "Geist Mono"'
  ctx.fillText(t('shareCard.moods'), PAD, y)
  ctx.fillStyle = C.brand
  ctx.font = '600 36px Lora'
  ctx.fillText(fit(ctx, moods.slice(0, 3).join(' · '), W - PAD * 2), PAD, y + 46)
  return 90
}

export async function renderStatsCard({ heading, tiles, covers, chart, moods = [] }) {
  const [logo, ...images] = await Promise.all([loadImage(`${import.meta.env.BASE_URL}logo.png`, false), ...covers.slice(0, 5).map((u) => loadImage(u, isApp))])
  const { canvas, ctx } = await statsBase(heading, tiles)

  // Recently finished covers, under the moods line when there is one.
  const shown = images.filter(Boolean)
  const tilesEnd = 400 + Math.ceil(Math.min(tiles.length, 4) / 2) * 170 + 10
  const coverTop = tilesEnd + moodLine(ctx, tilesEnd - 10, moods)
  // Covers kept compact so the pages chart below gets real height.
  const cw = 130
  const chh = 195
  if (shown.length) {
    const gap = (W - PAD * 2 - cw * 5) / 4
    shown.forEach((img, i) => {
      const x = PAD + i * (cw + gap)
      ctx.save()
      ctx.shadowColor = 'rgba(0,0,0,0.2)'
      ctx.shadowBlur = 18
      ctx.shadowOffsetY = 8
      ctx.beginPath()
      ctx.roundRect(x, coverTop, cw, chh, 8)
      ctx.fillStyle = '#fff'
      ctx.fill()
      ctx.restore()
      ctx.save()
      ctx.beginPath()
      ctx.roundRect(x, coverTop, cw, chh, 8)
      ctx.clip()
      const s = Math.max(cw / img.width, chh / img.height)
      ctx.drawImage(img, x + (cw - img.width * s) / 2, coverTop + (chh - img.height * s) / 2, img.width * s, img.height * s)
      ctx.restore()
    })
  }

  // Pages per day/week/month, oldest to newest; the current one in full green.
  const { label, bars } = chart
  const chartTop = shown.length ? coverTop + chh + 70 : coverTop + 40
  // Down to just above the signature (its logo starts at H - 90).
  const chartH = H - 125 - chartTop
  if (chartH > 60 && bars.some((b) => b.pages)) {
    ctx.fillStyle = C.faint
    ctx.font = '400 22px "Geist Mono"'
    ctx.fillText(label, PAD, chartTop)
    const max = Math.max(...bars.map((b) => b.pages), 1)
    const bw = (W - PAD * 2) / bars.length
    const gap = Math.min(12, bw * 0.3)
    bars.forEach((b, i) => {
      const h = Math.max(b.pages ? 4 : 0, ((chartH - 40) * b.pages) / max)
      ctx.fillStyle = b.current ? C.brand : C.brandRule
      ctx.beginPath()
      ctx.roundRect(PAD + i * bw + gap / 2, chartTop + chartH - h, bw - gap, h, Math.min(5, (bw - gap) / 2))
      ctx.fill()
    })
    ctx.fillStyle = C.rule
    ctx.fillRect(PAD, chartTop + chartH + 2, W - PAD * 2, 2)
  }

  signature(ctx, logo)
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
}

// Reading-days calendar card. `blocks` are stacked calendars, each with `grid`
// rows of shade levels (0-4, 'unknown' = read with no amount, null = outside
// the period) and optional `top`
// (column), `left` (row) and `bottom` (column) labels.
const DAY_SHADES = ['#e7e5df', '#b3cfc2', '#8fb9a6', '#69917d', '#4a7a62']
export async function renderCalendarCard({ eyebrow, heading, subtitle, tiles, blocks, moods = [] }) {
  const logo = await loadImage(`${import.meta.env.BASE_URL}logo.png`, false)
  const { canvas, ctx, bottom: tilesBottom } = await statsBase(heading, tiles, tiles.length === 4 ? 2 : tiles.length, 440, eyebrow)
  ctx.fillStyle = C.soft
  ctx.font = '400 28px "Geist Mono"'
  ctx.fillText(subtitle, PAD, 310)

  const has = (k) => blocks.some((b) => (b[k] ?? []).some(Boolean))
  const labelW = has('left') ? 72 : 0
  const topH = has('top') ? 46 : 0
  const bottomH = has('bottom') ? 46 : 0
  const blockGap = 40
  const cols = Math.max(...blocks.map((b) => b.grid[0]?.length ?? 0))
  const rows = blocks.reduce((n, b) => n + b.grid.length, 0)
  const areaTop = tilesBottom + 90 + moodLine(ctx, tilesBottom + 80, moods)
  const areaW = W - PAD * 2 - labelW
  const areaH = H - 140 - areaTop - blocks.length * (topH + bottomH) - (blocks.length - 1) * blockGap
  const gapRatio = 0.14
  const step = Math.min(areaW / (cols - gapRatio), areaH / (rows - blocks.length * gapRatio))
  const size = step * (1 - gapRatio)
  const radius = Math.max(3, size * 0.16)
  const x0 = PAD + labelW + (areaW - (step * cols - step * gapRatio)) / 2

  let y = areaTop
  for (const { grid, top = [], left = [], bottom = [] } of blocks) {
    const y0 = y + topH
    const gridH = step * grid.length - step * gapRatio
    ctx.fillStyle = C.faint
    ctx.font = '400 24px "Geist Mono"'
    ctx.textAlign = 'center'
    top.forEach((t, c) => t && ctx.fillText(t, x0 + c * step + size / 2, y0 - 18))
    ctx.textAlign = 'left'
    bottom.forEach((t, c) => t && ctx.fillText(t, x0 + c * step, y0 + gridH + 36))
    ctx.textAlign = 'right'
    left.forEach((t, r) => t && ctx.fillText(t, x0 - 18, y0 + r * step + size / 2 + 8))
    ctx.textAlign = 'left'
    grid.forEach((row, r) =>
      row.forEach((lv, c) => {
        if (lv == null) return
        const unknown = lv === 'unknown'
        ctx.fillStyle = DAY_SHADES[unknown ? 0 : lv]
        ctx.beginPath()
        ctx.roundRect(x0 + c * step, y0 + r * step, size, size, radius)
        ctx.fill()
        if (unknown) {
          ctx.strokeStyle = DAY_SHADES[3]
          ctx.lineWidth = Math.max(2, size * 0.08)
          ctx.stroke()
        }
      })
    )
    y = y0 + gridH + bottomH + blockGap
  }
  signature(ctx, logo)
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
}

// A cover in a rounded rect with a soft drop shadow, cover-fit cropped.
function drawCover(ctx, img, x, y, w, h, r) {
  ctx.save()
  ctx.shadowColor = 'rgba(0,0,0,0.24)'
  ctx.shadowBlur = 36
  ctx.shadowOffsetY = 16
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, r)
  ctx.fillStyle = '#fff'
  ctx.fill()
  ctx.restore()
  ctx.save()
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, r)
  ctx.clip()
  const s = Math.max(w / img.width, h / img.height)
  ctx.drawImage(img, x + (w - img.width * s) / 2, y + (h - img.height * s) / 2, img.width * s, img.height * s)
  ctx.restore()
}

// `text` cut to fit `width` at the current font, ending in an ellipsis.
function fit(ctx, text, width) {
  if (ctx.measureText(text).width <= width) return text
  let t = text
  while (t.length > 1 && ctx.measureText(`${t}…`).width > width) t = t.slice(0, -1)
  return `${t.trimEnd()}…`
}

// Sets the largest font up to `size` at which `text` fits `width`.
function shrinkFont(ctx, text, size, width) {
  do ctx.font = `600 ${size}px Lora`
  while (ctx.measureText(text).width > width && (size -= 2) >= 24)
}

// Year in books card, centred like a poster: the year, its covers fanned out as on the page,
// up to three numbers and the most-read author. `books` are up to five { title, cover_url }.
export async function renderYearCard({ year, tiles, books, author }) {
  await Promise.all(['400 48px Lora', '600 48px Lora', 'italic 400 48px Lora', '500 34px "Inter Variable"', '500 40px Caveat'].map((f) => document.fonts.load(f)))
  const [logo, ...images] = await Promise.all([
    loadImage(`${import.meta.env.BASE_URL}logo.png`, false),
    ...books.map((b) => (b.cover_url ? loadImage(b.cover_url, isApp) : null)),
  ])
  const { canvas, ctx } = paperCanvas()

  ctx.textAlign = 'center'
  ctx.fillStyle = C.ink
  ctx.font = '400 230px Lora'
  ctx.fillText(String(year), W / 2, 285)
  ctx.fillStyle = C.brand
  ctx.font = '500 68px Caveat'
  ctx.save()
  ctx.translate(W / 2, 374)
  ctx.rotate(-0.02)
  ctx.fillText(t('shareCard.myYear'), 0, 0)
  ctx.restore()

  // Outer covers first, so the middle one ends up on top.
  ctx.textAlign = 'left'
  const w = 244
  const h = 366
  const mid = (books.length - 1) / 2
  books
    .map((book, i) => ({ book, img: images[i], d: i - mid }))
    .sort((a, b) => Math.abs(b.d) - Math.abs(a.d))
    .forEach(({ book, img, d }) => {
      ctx.save()
      ctx.translate(W / 2 + d * 147, 646 + d * d * 13)
      ctx.rotate((d * 6 * Math.PI) / 180)
      if (img) drawCover(ctx, img, -w / 2, -h / 2, w, h, 14)
      else {
        coverPlaceholder(ctx, -w / 2, -h / 2, w, h, book.title, 14)
        // An outline, so overlapping title cards stay apart.
        ctx.strokeStyle = C.rule
        ctx.lineWidth = 2
        ctx.stroke()
      }
      ctx.restore()
    })

  ctx.textAlign = 'center'
  const colW = 290
  tiles.forEach(([label, value], i) => {
    const x = W / 2 + (i - (tiles.length - 1) / 2) * colW
    ctx.fillStyle = C.ink
    ctx.font = '400 72px Lora'
    ctx.fillText(String(value), x, 1068)
    ctx.fillStyle = C.soft
    ctx.font = '500 28px "Inter Variable"'
    ctx.fillText(fit(ctx, label, colW - 24), x, 1114)
  })
  if (author) {
    ctx.fillStyle = C.brand
    ctx.font = 'italic 400 38px Lora'
    ctx.fillText(fit(ctx, t('shareCard.mostRead', { author }), W - PAD * 2), W / 2, 1204)
  }
  signature(ctx, logo)
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
}

// Currently-reading card: the cover beside title, author and series; a big percent over a
// progress bar with pages and time left; then up to four headline numbers.
// `progress` is 0-1, `pages` e.g. "Page 128 of 304", `left` e.g. "3h 20m left",
// `tiles` [label, value] pairs like the stats card's.
export async function renderProgressCard({ title, author, series, coverUrl, progress, pages, left, tiles = [], moods = [], label = t('shareCard.currentlyReading'), caption = t('shareCard.wayThrough') }) {
  await Promise.all(['600 48px Lora', '500 34px "Inter Variable"', '500 40px Caveat', '400 24px "Geist Mono"'].map((f) => document.fonts.load(f)))
  const [cover, logo] = await Promise.all([coverUrl ? loadImage(coverUrl, isApp) : null, loadImage(`${import.meta.env.BASE_URL}logo.png`, false)])
  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = C.paper
  ctx.fillRect(0, 0, W, H)
  ctx.fillStyle = 'rgba(0,0,0,0.035)'
  for (let i = 0; i < 9000; i++) ctx.fillRect(Math.random() * W, Math.random() * H, 1.5, 1.5)

  ctx.fillStyle = C.brand
  ctx.font = '500 44px Caveat'
  ctx.save()
  ctx.translate(PAD, 150)
  ctx.rotate(-0.02)
  ctx.fillText(label, 0, 0)
  ctx.restore()

  // Cover, with the book's details beside it.
  const cx = PAD
  const cy = 220
  const cw = 316
  const ch = 474
  if (cover) drawCover(ctx, cover, cx, cy, cw, ch, 14)
  else {
    coverPlaceholder(ctx, cx, cy, cw, ch, '')
    ctx.fillStyle = C.ink
    ctx.font = '600 38px Lora'
    wrap(ctx, title, cw - 56).slice(0, 6).forEach((l, i) => ctx.fillText(l, cx + 28, cy + 72 + i * 48))
  }

  const tx = cx + cw + 60
  const tw = W - tx - PAD
  // Largest title size (60 down to 40) that wraps to four lines that fit; past that, the fourth is
  // cut. A word too long for the column shrinks the title first, and is split only at the smallest size.
  let size = 60
  let lines
  for (; ; size -= 4) {
    ctx.font = `600 ${size}px Lora`
    lines = wrap(ctx, title, tw)
    if ((lines.length <= 4 && title.split(/\s+/).every((word) => ctx.measureText(word).width <= tw)) || size <= 40) break
  }
  if (lines.length > 4) lines = [...lines.slice(0, 3), `${lines[3]} ${lines[4]}`]
  lines = lines.map((l) => fit(ctx, l, tw))
  const lh = Math.round(size * 1.18)
  let y = cy + 58
  ctx.fillStyle = C.ink
  lines.forEach((l, i) => ctx.fillText(l, tx, y + i * lh))
  y += (lines.length - 1) * lh + 58
  if (author) {
    ctx.fillStyle = C.soft
    ctx.font = '500 34px "Inter Variable"'
    ctx.fillText(fit(ctx, author, tw), tx, y)
    y += 52
  }
  if (series) {
    ctx.fillStyle = C.faint
    ctx.font = '400 24px "Geist Mono"'
    ctx.fillText(fit(ctx, series.toUpperCase(), tw), tx, y)
    y += 44
  }
  // Moods along the bottom of the cover, when there's room.
  if (moods.length && y < cy + ch - 90) {
    ctx.fillStyle = C.faint
    ctx.font = '400 22px "Geist Mono"'
    ctx.fillText(t('shareCard.moods'), tx, cy + ch - 52)
    ctx.fillStyle = C.brand
    ctx.font = '600 32px Lora'
    ctx.fillText(fit(ctx, moods.slice(0, 3).join(' · '), tw), tx, cy + ch - 8)
  }

  // A big percent, the bar, then pages and time left beneath it.
  const p = Math.max(0, Math.min(1, progress ?? 0))
  const py = cy + ch + 190
  const big = String(Math.round(p * 100))
  ctx.fillStyle = C.ink
  ctx.font = '600 156px Lora'
  ctx.fillText(big, PAD, py)
  const bigW = ctx.measureText(big).width
  ctx.fillStyle = C.brand
  ctx.font = '600 72px Lora'
  ctx.fillText('%', PAD + bigW + 8, py)
  ctx.fillStyle = C.soft
  ctx.font = '500 34px "Inter Variable"'
  ctx.textAlign = 'right'
  ctx.fillText(fit(ctx, caption, W - PAD * 2 - bigW - 120), W - PAD, py - 8)
  ctx.textAlign = 'left'

  const barY = py + 44
  const barH = 22
  const barW = W - PAD * 2
  ctx.fillStyle = '#e7e5df'
  ctx.beginPath()
  ctx.roundRect(PAD, barY, barW, barH, barH / 2)
  ctx.fill()
  if (p > 0) {
    ctx.fillStyle = C.brand
    ctx.beginPath()
    ctx.roundRect(PAD, barY, Math.max(barH, barW * p), barH, barH / 2)
    ctx.fill()
  }
  ctx.fillStyle = C.soft
  ctx.font = '400 24px "Geist Mono"'
  if (pages) ctx.fillText(pages.toUpperCase(), PAD, barY + barH + 46)
  if (left) {
    ctx.textAlign = 'right'
    ctx.fillText(left.toUpperCase(), W - PAD, barY + barH + 46)
    ctx.textAlign = 'left'
  }

  // Headline numbers in one row, under a rule like the clipping card's.
  const shown = tiles.slice(0, 4)
  if (shown.length) {
    const ty = barY + barH + 176
    ctx.fillStyle = C.rule
    ctx.fillRect(PAD, ty - 96, barW, 2)
    const colW = barW / shown.length
    shown.forEach(([label, value], i) => {
      const x = PAD + i * colW
      ctx.fillStyle = C.ink
      shrinkFont(ctx, String(value), shown.length > 3 ? 50 : 62, colW - 36)
      ctx.fillText(fit(ctx, String(value), colW - 36), x, ty)
      ctx.fillStyle = C.soft
      ctx.font = '500 26px "Inter Variable"'
      ctx.fillText(fit(ctx, label, colW - 24), x, ty + 42)
    })
  }

  signature(ctx, logo)
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
}
