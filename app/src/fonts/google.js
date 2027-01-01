import { invoke } from '@tauri-apps/api/core'
import { http } from '../api.js'
import { t, translateError } from '../i18n.js'
import { addFont, cpfontName, findFont, phoneName, savedFonts } from './saved.js'

// Google Fonts catalog via Fontsource's keyless API; the TTFs come from Google's CSS2 API,
// which serves full (unsubsetted) TrueType files to clients without a browser user agent.
let catalog
export function googleFonts() {
  catalog ??= http('https://api.fontsource.org/v1/fonts?type=google')
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error(t('fonts.googleListFailed', { status: res.status })))))
    .catch((e) => {
      catalog = null
      throw e
    })
  return catalog
}

// The four styles the reader uses, as [ital, weight] pairs this font actually has.
export function pickFaces({ weights, styles }) {
  const near = (w) => weights.reduce((a, b) => (Math.abs(b - w) < Math.abs(a - w) ? b : a))
  const reg = near(400)
  const bold = near(700) > reg ? near(700) : null
  const italic = styles.includes('italic')
  return Object.fromEntries(
    [
      ['regular', [0, reg]],
      ['bold', bold && [0, bold]],
      ['italic', italic && [1, reg]],
      ['bolditalic', italic && bold && [1, bold]],
    ].filter(([, v]) => v)
  )
}

async function css(family, faces) {
  const tuples = [...new Set(Object.values(faces).map((f) => f.join(',')))].sort()
  const res = await http(`https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:ital,wght@${tuples.join(';')}`)
  return res.ok ? res.text() : null
}

// { regular: Uint8Array, bold?, italic?, bolditalic? }
export async function downloadFamily(font) {
  let faces = pickFaces(font)
  let text = await css(font.family, faces)
  if (!text) {
    // Some families list italics that don't exist at every weight: fall back to upright only.
    faces = Object.fromEntries(Object.entries(faces).filter(([, [ital]]) => !ital))
    text = await css(font.family, faces)
  }
  if (!text) throw new Error(t('fonts.notOnGoogle', { name: font.family }))
  const urls = {}
  for (const block of text.split('@font-face').slice(1)) {
    const ital = /font-style:\s*italic/.test(block) ? 1 : 0
    const weight = Number(/font-weight:\s*(\d+)/.exec(block)?.[1])
    const url = /url\(([^)]+\.ttf)\)/.exec(block)?.[1]
    if (url) urls[`${ital},${weight}`] = url
  }
  const out = {}
  for (const [style, face] of Object.entries(faces)) {
    const url = urls[face.join(',')]
    if (!url) continue
    const res = await http(url)
    if (!res.ok) throw new Error(t('fonts.downloadFailed', { name: `${font.family} ${style}` }))
    out[style] = new Uint8Array(await res.arrayBuffer())
  }
  if (!out.regular) throw new Error(t('fonts.noTrueType', { name: font.family }))
  return out
}

// Rasterize to .cpfont in a worker (FreeType wasm). Resolves to [{ name, data }].
export function convert(family, styles) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }) => {
      worker.terminate()
      data.error ? reject(new Error(translateError(data.error))) : resolve(data.files)
    }
    worker.onerror = (e) => {
      worker.terminate()
      reject(new Error(e.message || t('fonts.conversionFailed')))
    }
    worker.postMessage({ family, styles })
  })
}

// Font files picked on this device, grouped as one family by filename: "Lora-BoldItalic.ttf" -> bolditalic.
const STYLE = [
  ['bolditalic', /[-_ ]?bold[-_ ]?(italic|oblique)$/i],
  ['bold', /[-_ ]?bold$/i],
  ['italic', /([-_ ]?(regular|normal)|[-_ ]book)?[-_ ]?(italic|oblique)$/i],
  // Not the end of a name, as in "Century Schoolbook" and "Times New Roman".
  ['regular', /([-_ ]?(regular|normal)|[-_ ]book|[-_]roman)$/i],
]
// A weight other than regular and bold is a family of its own, as in "Lora-SemiBold".
const WEIGHT = /[-_ ]?(thin|hairline|medium|black|heavy|(extra|ultra|semi|demi)?[-_ ]?light|(extra|ultra|semi|demi)[-_ ]?bold)$/i
// Without a variable font's axes: "Lora-Italic-VariableFont_wght.ttf", "Lora-Italic[wght].ttf".
const fontStem = (name) => name.replace(/\.(ttf|otf)$/i, '').replace(/([-_ ]VariableFont.*|\[.*\])$/i, '')
const fontWeight = (name) => WEIGHT.exec(fontStem(name).replace(STYLE[2][1], ''))?.[0]
export function localFontIdentity(name) {
  const stem = fontStem(name)
  const [style, re] = STYLE.find(([style, re]) => !(fontWeight(name) && style.startsWith('bold')) && re.test(stem)) ?? ['regular', /$^/]
  return { style, family: stem.replace(re, '') }
}
// The family a file belongs to, as saved on this phone.
export const fileFamily = (name) => phoneName(/\.cpfont$/i.test(name) ? cpfontName(name) : localFontIdentity(name).family)
// The shared files that belong to one family with the selected one, each style once.
export function groupFontEntries(selected, entries) {
  const identity = entry => /\.cpfont$/i.test(entry.name)
    ? { family: fileFamily(entry.name).toLowerCase(), style: entry.name.toLowerCase(), prebuilt: true }
    : { family: fileFamily(entry.name).toLowerCase(), style: localFontIdentity(entry.name).style, prebuilt: false }
  const target = identity(selected), styles = new Set()
  return [selected, ...entries.filter(e => e.id !== selected.id)].filter(entry => {
    const value = identity(entry)
    if (value.family !== target.family || value.prebuilt !== target.prebuilt || styles.has(value.style)) return false
    styles.add(value.style)
    return true
  })
}
// Before they are saved: a broken file would replace a style that works.
export async function checkFonts(files) {
  for (const file of files) {
    try { await new FontFace('Picked', await file.arrayBuffer()).load() } catch { throw new Error(t('fonts.unusable', { name: file.name })) }
  }
}
// Whether the file is a variable font that holds every weight, as its axes ("fvar") tell.
export function hasWeights(data) {
  const list = (at, count, size) => Array.from({ length: count }, (_, i) => at + i * size)
  const tag = (at) => String.fromCharCode(...data.subarray(at, at + 4))
  try {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    const table = list(12, view.getUint16(4), 16).find((at) => tag(at) === 'fvar')
    const axes = table && view.getUint32(table + 8)
    return !!axes && list(axes + view.getUint16(axes + 4), view.getUint16(axes + 8), view.getUint16(axes + 10)).some((at) => tag(at) === 'wght')
  } catch { return false } // not laid out as a font
}
export async function localFamily(files) {
  const styles = {}
  let family = ''
  for (const file of files) {
    const { style, family: name } = localFontIdentity(file.name)
    styles[style] ??= new Uint8Array(await file.arrayBuffer())
    if (style === 'regular' || !family) family = name
  }
  return { family, styles }
}

export const savedStyle = (name) => /(bolditalic|bold|italic)\.\w+$/i.exec(name)?.[1].toLowerCase() ?? 'regular' // of a file from trueTypeFiles
export const trueTypeFiles = (family, styles) =>
  Object.entries(styles).map(([style, data]) => ({ name: `${family}-${{ regular: 'Regular', bold: 'Bold', italic: 'Italic', bolditalic: 'BoldItalic' }[style]}.${String.fromCharCode(...data.slice(0, 4)) === 'OTTO' ? 'otf' : 'ttf'}`, data }))

// Font files by family, as [name, files]: fonts are the saved ones, which keep their name.
// Light, Medium and such are left out when the family's regular is there too, as a book only uses regular and bold.
function groupFamilies(files, fonts) {
  const families = { __proto__: null }
  const find = (name) => Object.keys(families).find((n) => n.toLowerCase() === name.toLowerCase())
  for (const file of files) {
    const family = fileFamily(file.name), name = findFont(fonts, family)?.family ?? family
    ;(families[find(name) ?? name] ??= []).push(file)
  }
  const regular = (name) => families[name].some((f) => localFontIdentity(f.name).style === 'regular')
  // Not "Archivo Black" or "Moonlight", which are no weights of Archivo and Moon.
  const weight = (name) => families[name].every((f) => /^[-_]/.test(fontWeight(f.name) ?? ''))
  const names = Object.keys(families).filter((name) => {
    const base = find(name.replace(WEIGHT, ''))
    // The same one when a long name was cut off before the weight.
    return !weight(name) || !base || base === name || !regular(base)
  })
  // The first one is shown in the book, so not one with only a bold.
  names.sort((a, b) => regular(b) - regular(a))
  return names.map((name) => [name, families[name]])
}

// Saves font files and returns { family, files } for each family they belong to. Styles added later join the ones already saved.
export async function saveFontFiles(files) {
  if (!files.every((file) => /\.(ttf|otf)$/i.test(file.name))) throw new Error(t('fonts.chooseTrueType'))
  await checkFonts(files)
  const added = []
  for (const [name, family] of groupFamilies(files, await savedFonts())) added.push(await addFont(name, trueTypeFiles(name, (await localFamily(family)).styles)))
  return added
}

// An Android phone's own fonts as { family, files: [name] }. None elsewhere.
export const systemFonts = async () => groupFamilies((await invoke('list_system_fonts')).map((name) => ({ name })), [])
  .map(([family, files]) => ({ family, files: files.map((f) => f.name) })).sort((a, b) => a.family.localeCompare(b.family))
// They are saved like your own files, so a book can use them and a reader can get them.
export const saveSystemFont = async ({ files }) => saveFontFiles(await Promise.all(files.map(async (name) => new File([new Uint8Array(await invoke('read_system_font', { name }))], name))))
