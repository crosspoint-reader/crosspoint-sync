import { decodeHistory, hasReadingTime, localDay, longestReadingStreak, readingStreak } from './readingHistory.js'
import { invoke } from '@tauri-apps/api/core'
import { cached, isApp } from './api.js'
import { t } from './i18n.js'
import { coverBlob } from './coverCache.js'
import { includeCrossPaperInFinishedBooks, includeInFinishedBooks } from './crossPaperCounts.js'

// Feeds the home screen widget: Android through MainActivity's CrossPointWidget
// bridge, iOS through the Rust update_widget command (App Group container).
let last = ''
let version = 0

async function publish(data, cover, imagesOnly = false) {
  try {
    if (window.CrossPointWidget) window.CrossPointWidget.update(JSON.stringify(data), cover, imagesOnly)
    else if (isApp) await invoke('update_widget', { json: JSON.stringify(data), cover, imagesOnly })
    return true
  } catch {
    return false
  }
}

export function clearWidget() {
  version++
  last = ''
  return publish({ label: 'CROSSPOINT SYNC', title: t('app.widget.signIn'), author: '', percent: -1, stats: '' }, '')
}

async function coverBase64(url, width = 168, height = 252) {
  let timeout
  try {
    return await Promise.race([
      (async () => {
        const img = await createImageBitmap(await coverBlob(url))
        // Widget-sized PNG: bitmaps cross IPC to the launcher and must stay small.
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')
        const s = Math.max(width / img.width, height / img.height)
        ctx.drawImage(img, (width - img.width * s) / 2, (height - img.height * s) / 2, img.width * s, img.height * s)
        const cover = canvas.toDataURL('image/png').split(',')[1]
        img.close()
        return cover
      })(),
      new Promise(resolve => { timeout = setTimeout(() => resolve(''), 10_000) }),
    ])
  } catch {
    return ''
  } finally {
    clearTimeout(timeout)
  }
}

// The session goes along so the widget can refresh from the server on its own
// (CrossPointWidget.swift, ReadingWidget.kt); signing out clears it.
export async function updateWidget({ session, books, summary, activity, goals }) {
  if (!books || !(window.CrossPointWidget || isApp)) return
  const current = books.find((b) => b.status === 'reading')
  const year = new Date().getFullYear()
  const shown = new Set(books.map((b) => b.document))
  const countable = new Set(books.filter((b) => includeInFinishedBooks(b, includeCrossPaperInFinishedBooks(session))).map((b) => b.document))
  const finished = (activity?.books ?? []).filter((b) => countable.has(b.document) && b.finished_at && new Date(b.finished_at * 1000).getFullYear() === year).length
  const pages = (activity?.books ?? []).filter((b) => shown.has(b.document)).reduce((n, b) => n + (b.pages_read ?? 0), 0)
  const stats = hasReadingTime(summary)
    ? t('app.widget.streak', { count: readingStreak(summary, activity), hours: Math.round(summary.seconds / 3600) })
    : t('app.widget.pages', { count: pages, finished })
  const data = current
    ? { label: t('app.widget.continueReading'), title: current.title || current.filename || t('common.untitledBook'), author: current.author ?? '', percent: Math.round(current.percentage * 100), stats }
    : { label: 'CROSSPOINT SYNC', title: t('app.widget.nothing'), author: '', percent: -1, stats }
  const today = localDay(new Date())
  const dates = new Set(activity?.reading_days ?? [])
  if (summary?.anchor_day > 0 && summary.history_b64) {
    const { read, anchor, length } = decodeHistory(summary.history_b64, summary.anchor_day)
    for (let n = 0; n < length; n++) if (read(n)) dates.add(new Date(anchor.getTime() - n * 86400000).toISOString().slice(0, 10))
  }
  data.history_days = [...dates].filter(d => d <= today).sort()
  data.history_known = Array.isArray(activity?.reading_days) || (summary?.anchor_day > 0 && !!summary.history_b64) || Number.isFinite(summary?.current_streak)
  data.current_streak = readingStreak(summary, activity)
  data.longest_streak = Math.max(summary?.streak ?? 0, longestReadingStreak(summary, activity))
  data.goal = goals?.goals?.find(g => g.year === year) ?? null
  data.goals = goals?.goals ?? []
  data.recent_finished = data.goal ? goals?.recent_finished ?? [] : []
  data.recent_finished_year = goals?.year ?? null
  const byDocument = new Map(books.map(b => [b.document, b]))
  const goalBooks = data.goal && goals?.year === year
    ? data.recent_finished.map(({ document }) => {
        const book = byDocument.get(document)
        return book && { document, cover_url: book.cover_url ?? (session ? cached.cover(session, document) : null) }
      }).filter(b => b?.cover_url).slice(0, 3)
    : []
  data.goal_covers = goalBooks.map(({ document, cover_url }) => ({ document, cover_url, image: '' }))
  data.goal_supported = goals ? true : null
  data.book_document = current?.document ?? null
  data.pages_read = pages
  data.finished_this_year = finished
  // Stable through duplicate app renders; native providers use it for freshness.
  data.snapshot_day = today
  if (session) data.session = { server: session.server, username: session.username, key: session.key }
  data.cover_url = current?.cover_url ?? (session && current ? cached.cover(session, current.document) : null) ?? null
  const key = JSON.stringify(data)
  if (key === last) return
  last = key
  const currentVersion = ++version
  // Publish counts and identities before optional image requests. Native storage
  // retains images for matching account, document and URL during this update.
  if (!await publish(data, '')) {
    if (currentVersion === version) last = ''
    return
  }
  if (currentVersion !== version) return
  const [cover, goalImages] = await Promise.all([
    data.cover_url ? coverBase64(data.cover_url) : '',
    Promise.all(goalBooks.map(async b => ({ document: b.document, cover_url: b.cover_url, image: await coverBase64(b.cover_url, 112, 168) }))),
  ])
  if (currentVersion === version) {
    const published = (cover || goalImages.some(b => b.image))
      ? await publish({ ...data, goal_covers: goalImages }, cover, true) : true
    // A failed download must be retried even when reading data hasn't changed.
    if (currentVersion === version && (!published || (data.cover_url && !cover) || goalImages.some(b => !b.image))) last = ''
  }
}
