import { useEffect, useId, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { invoke } from '@tauri-apps/api/core'
import inter from '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url'
import interExt from '@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2?url'
import { coverBlob } from './coverCache.js'

// iPhone and iPad with iOS 26: initializeNavigation sets this class. Read here so the
// many tests that mock tabbar.js need no change.
export const nativeSheets = () => document.documentElement.classList.contains('native-sheets')

const open = new Map() // sheet id -> { handlers, gone }
// NativeSheet.swift names the handler to call: { id, on, row, value }.
window.addEventListener('crosspoint-sheet', ({ detail: { id, on, row, value } }) => {
  const entry = open.get(id)
  if (!entry || entry.gone) return
  if (on === 'onDismiss') entry.gone = true
  // At once, so a Save right after the last letter sees that letter.
  // A handler that answers false still needs its sheet: the next change opens it again.
  flushSync(() => { if (entry.handlers.current[on]?.(row, value) === false) entry.gone = false })
})

// The web sheet's look, read from the design tokens when presented, so both follow index.css.
const pen = document.createElement('canvas').getContext?.('2d', { willReadFrequently: true })
export function hex(token, element = document.documentElement) {
  const color = getComputedStyle(element).getPropertyValue(`--color-${token}`).trim()
  if (!pen || !color) return undefined
  // Drawn, because the tokens are not all written as hex.
  pen.clearRect(0, 0, 1, 1)
  pen.fillStyle = color
  pen.fillRect(0, 0, 1, 1)
  return `#${[...pen.getImageData(0, 0, 1, 1).data].slice(0, 3).map((n) => n.toString(16).padStart(2, '0')).join('')}`
}
const look = () => {
  // In dark mode a sheet is lighter than the black page, as iOS does it, or its edge would not show.
  const dark = document.documentElement.dataset.theme === 'dark'
  const [background, box, border] = dark ? ['surface', 'stone-100', 'stone-300'] : ['stone-50', 'surface', 'stone-200']
  return {
    dark, tint: hex('brand-500'), found: hex('brand-700'), background: hex(background), box: hex(box), border: hex(border), text: hex('stone-900'),
    secondary: hex('stone-500'), destructive: hex('red-600'), rating: hex('amber-500'),
  }
}

export const blobUrl = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(reader.result)
  reader.onerror = reject
  reader.readAsDataURL(blob)
})

// The app's text font goes along with the first sheet; NativeSheet.swift keeps it.
let fontsSent = false
async function present(sheet, wanted) {
  const fonts = fontsSent ? undefined
    : await Promise.all([inter, interExt].map(async (url) => blobUrl(await (await fetch(url)).blob()))).catch(() => undefined)
  if (!wanted()) return
  // Swift reads no half emoji, such as at the end of a text that was cut off. A backslash in a text is written as two.
  await invoke('present_sheet', { sheet: JSON.stringify({ look: look(), fonts, ...sheet }).replace(/(\\\\)|\\ud[89a-f][\da-f]{2}/g, (_, backslash) => backslash ?? '\\ufffd') })
  fontsSent ||= !!fonts
}

// One call at a time: the first one waits for the font, and a sheet shown after its dismiss would stay open.
let queue = Promise.resolve()
const inOrder = (call) => { queue = queue.then(call).catch(() => {}) }

/**
 * Shows `sheet` ({ title, rows, back, dismissible, full }) as a native iOS sheet
 * while it is set and the component is mounted; each change updates it in place.
 * With `anchor` (a button's DOMRect) its rows open as a system menu at that button instead.
 * handlers: onRow(rowId), onField(rowId, value), onSubmit(rowId), onBack(), onDismiss().
 * The fields of a row are listed in NativeSheet.swift.
 * Returns true when native, so the caller renders its web sheet only otherwise.
 */
export function useNativeSheet(id, sheet, handlers = {}) {
  const native = nativeSheets()
  const show = native && !!sheet
  const ref = useRef(handlers)
  ref.current = handlers
  const key = show ? JSON.stringify(sheet) : ''
  useEffect(() => {
    if (!show) return
    const entry = { handlers: ref, gone: false }
    open.set(id, entry)
    return () => {
      if (open.get(id) === entry) open.delete(id)
      if (!entry.gone) inOrder(() => invoke('dismiss_sheet', { id }))
    }
  }, [show, id])
  useEffect(() => {
    if (!show) return
    const entry = open.get(id)
    // Checked when its turn comes: the user may have closed the sheet meanwhile.
    const wanted = () => open.get(id) === entry && !entry.gone
    const update = () => inOrder(() => wanted() && present({ id, ...JSON.parse(key) }, wanted))
    update()
    // An open sheet follows a switch between light and dark.
    const theme = new MutationObserver(update)
    theme.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    return () => theme.disconnect()
  }, [show, id, key])
  return native
}

/** The entries of a MenuList as a system menu at `anchor` (a DOMRect, or the same fields) while that is set. */
export const useNativeMenu = (anchor, entries, close) => useNativeSheet(useId(), anchor && {
  anchor,
  rows: entries.map(({ id, title, sfSymbol, destructive }) => ({ id, label: title, sfSymbol, destructive })),
}, { onRow: (id) => { close(); entries.find((e) => e.id === id)?.run() }, onDismiss: close })

// Plain text of JSX made of strings and spans; null if it holds anything else, such as a control.
export function plainText(node) {
  const text = textOf(node)
  return text === null ? null : text.replace(/\n{3,}/g, '\n\n').trim()
}
function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) {
    const parts = node.map(textOf)
    return parts.includes(null) ? null : parts.join('')
  }
  if (node.type !== 'span') return null
  const text = textOf(node.props.children)
  // A block span is its own paragraph.
  return text !== null && /\bblock\b/.test(node.props.className ?? '') ? `\n\n${text}\n\n` : text
}

// The native sheet takes only data: URLs. Shared, so a cover is fetched once.
const images = new Map() // url -> Promise<data: URL>
const dataUrl = (url) => {
  if (!images.has(url)) {
    images.set(url, coverBlob(url).then(blobUrl).catch((e) => { images.delete(url); throw e }))
  }
  return images.get(url)
}

// Images by URL as data: URLs, filled in as they load. Only on native sheets.
export function useDataUrls(urls) {
  const [loaded, setLoaded] = useState({})
  const key = nativeSheets() ? urls.join('\n') : ''
  useEffect(() => {
    let ready = {}
    let timer
    let live = true
    // A few at a time: every change sends the whole sheet again.
    // React may run the updater later, so it gets a batch that no longer changes.
    const show = () => { const batch = ready; ready = {}; timer = null; setLoaded((m) => ({ ...m, ...batch })) }
    for (const url of key ? key.split('\n') : []) {
      dataUrl(url).then((data) => { if (live) { ready[url] = data; timer ??= setTimeout(show, 200) } }, () => {})
    }
    return () => { live = false; clearTimeout(timer) }
  }, [key])
  return loaded
}
