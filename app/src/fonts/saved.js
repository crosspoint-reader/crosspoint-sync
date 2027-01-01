import { invoke } from '@tauri-apps/api/core'
import { http, ipcBytes } from '../api.js'
import { t } from '../i18n.js'

// Fonts saved in the app's data folder, waiting to be sent: <family>/<file>.
// Google and picked fonts keep their TTF/OTF files (sent as TrueType or converted at send time);
// CrossPoint's prebuilt fonts are already .cpfont files.
export const savedFonts = () => invoke('list_saved_fonts') // [{ family, files: [name] }]
export const isPrebuilt = (font) => font.files.some((n) => /\.cpfont$/i.test(n))
export const fontDetails = (font) => {
  const count = font.files.length
  return isPrebuilt(font) ? `${t('fonts.readersOnly')} · ${t('fonts.sizes', { count })}` : t('fonts.styles', { count })
}

export const familyName = (family) => family.replace(/[^A-Za-z0-9_-]+/g, '')
// On this phone a family with other letters keeps its own name, or the next one would replace it.
// 60 of them, with a style after it, always fit in the 255 bytes of a file name.
export const phoneName = (family) =>
  (/^[\x20-\x7e]*$/.test(family) && familyName(family)) || [...family.normalize().replace(/[\\/:*?"<>|\p{Cc}]/gu, '')].slice(0, 60).join('').replace(/^[. ]+|[. ]+$/g, '') || 'CustomFont'
export const cpfontName = (file) => file.replace(/(_\d+)?\.cpfont$/i, '')

const stem = (name) => name.replace(/\.[^.]+$/, '').toLowerCase()
// "lora" belongs to a saved "Lora".
export const findFont = (fonts, family) => fonts.find((f) => f.family === family) ?? fonts.find((f) => f.family.toLowerCase() === family.toLowerCase())
const saved = async (family) => findFont(await savedFonts(), family)
export const savedName = async (family) => (await saved(family))?.family ?? family

// A family is TrueType or .cpfont, and never replaced by one of the other kind: a book cannot use a .cpfont.
export async function checkKind(name, prebuilt) {
  const font = await saved(name)
  if (font && isPrebuilt(font) !== prebuilt)
    throw new Error(t('fonts.otherFormat', { name: font.family, format: prebuilt ? 'TrueType' : '.cpfont' }))
}

// How often each family was saved, for what is drawn from its files.
export const saves = { __proto__: null }
// One save or removal at a time: two of the same family would delete each other's files.
let queue = Promise.resolve()
function queued(job) {
  const done = queue.then(job)
  queue = done.catch(() => {})
  return done
}
// name: only that file, or the whole family without it.
const remove = (family, name) => invoke('delete_saved_font', { family, name })
export const forgetFont = (family) => queued(() => remove(family))
// add: keep the family's other styles or sizes. Otherwise an older copy is replaced, once the new one is safe.
// Resolves to { family, files } with the names these files have now.
export const saveFont = (name, files, add = false) => queued(() => write(name, files, add))
async function write(name, files, add) {
  await checkKind(name, isPrebuilt({ files: files.map((f) => f.name) }))
  const family = await savedName(name)
  const names = []
  // They replace older ones together, with the last of them.
  for (const [i, { name, data }] of files.entries()) {
    const headers = { 'x-family': encodeURIComponent(family), 'x-name': encodeURIComponent(name), 'x-file': `${i + 1}/${files.length}` }
    names.push(await invoke('save_font_file', await ipcBytes(new Blob([data])), { headers }))
  }
  saves[family] = (saves[family] ?? 0) + 1
  const all = (await saved(family))?.files ?? []
  // A Mac or Windows PC writes a_12.cpfont into an existing a_12.CPFONT, so that is the new file unless both are there.
  const same = (a, b) => a === b || (a.toLowerCase() === b.toLowerCase() && !all.includes(a))
  for (const name of all) {
    if (names.some((n) => same(n, name))) continue
    if (!add || names.some((n) => stem(n) === stem(name))) await remove(family, name)
  }
  return { family, files: names }
}

// Your own files join the styles or sizes already saved under that name.
// Every font without any name is a CustomFont, so those don't belong together.
export const addFont = (family, files) => saveFont(family, files, family !== 'CustomFont')

export async function readFont({ family, files }) {
  return Promise.all(files.map(async (name) => ({ name, data: new Uint8Array(await invoke('read_font_file', { family, name })) })))
}

// The catalog the reader's own Settings › Manage Fonts uses (manifest v1, .cpfont v4).
const MANIFEST = 'https://github.com/crosspoint-reader/crosspoint-fonts/releases/download/sd-fonts-m1-b4/fonts.json'
let manifest
export function crossPointFonts() {
  manifest ??= http(MANIFEST)
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error(t('fonts.crossPointListFailed', { status: res.status })))))
    .catch((e) => {
      manifest = null
      throw e
    })
  return manifest // { baseUrl, families: [{ name, description, files: [{ name, size }] }] }
}

export async function downloadPrebuilt(baseUrl, font, progress = () => {}) {
  const files = []
  for (const [i, file] of font.files.entries()) {
    progress(t('fonts.downloadingOf', { number: i + 1, total: font.files.length }))
    const res = await http(baseUrl + file.name)
    const data = res.ok && new Uint8Array(await res.arrayBuffer())
    if (!data || data.byteLength !== file.size) throw new Error(t('fonts.downloadFailed', { name: file.name }))
    files.push({ name: file.name, data })
  }
  return files
}

// Whether nothing is cut off. Laid out as in vendor/build.js; only the reader knows other versions than 4.
function isWhole(data) {
  if (String.fromCharCode(...data.slice(0, 6)) !== 'CPFONT' || data.length < 32) return false
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  if (view.getUint16(8, true) !== 4) return true
  const styles = data[12]
  try {
    for (let toc = 32; toc < 32 + styles * 32; toc += 32) {
      const glyphs = view.getUint32(toc + 24, true) + view.getUint32(toc + 4, true) * 12, count = view.getUint32(toc + 8, true)
      const pictures = glyphs + count * 16 + (view.getUint16(toc + 17, true) + view.getUint16(toc + 19, true)) * 3 + data[toc + 21] * data[toc + 22] + data[toc + 23] * 8
      if (pictures > data.length) return false
      for (let glyph = glyphs; glyph < glyphs + count * 16; glyph += 16)
        if (pictures + view.getUint32(glyph + 12, true) + view.getUint16(glyph + 8, true) > data.length) return false
    }
  } catch { return false } // a table outside of the file
  return styles > 0
}

// Picked .cpfont files, grouped by the family they are saved as: "Literata_12.cpfont" -> Literata.
export async function cpfontFamilies(files) {
  const families = { __proto__: null }
  for (const file of files) {
    const data = new Uint8Array(await file.arrayBuffer())
    if (!isWhole(data)) throw new Error(t('fonts.incomplete', { name: file.name }))
    const family = phoneName(cpfontName(file.name))
    ;(families[Object.keys(families).find((f) => f.toLowerCase() === family.toLowerCase()) ?? family] ??= []).push({ name: file.name.replace(/cpfont$/i, 'cpfont'), data })
  }
  return families
}
