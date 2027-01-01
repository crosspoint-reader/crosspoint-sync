import { useEffect, useRef, useState } from 'react'
import { ChevronRight, Loader2, Plus, SunMoon, TextAlignCenter, TextAlignEnd, TextAlignJustify, TextAlignStart } from 'lucide-react'
import { Card, Toggle } from '../ui.jsx'
import { hasWeights, savedStyle, saveFontFiles } from '../fonts/google.js'
import { forgetFont, isPrebuilt, readFont, savedFonts, saves } from '../fonts/saved.js'
import { hex } from '../nativeSheet.js'
import { isIos } from '../shareCard.js'
import { papers } from '../theme.js'
import { android, orientations } from './platform.js'
import { t } from '../i18n.js'

const iPhone = () => /iPhone/.test(navigator.userAgent)
const app = () => '__TAURI_INTERNALS__' in window
const macApp = () => app() && /Macintosh/.test(navigator.userAgent) && !(navigator.maxTouchPoints > 1)
// Only phones and tablets can lock the orientation.
const desktop = () => macApp() || /Windows|X11/.test(navigator.userAgent)
export const twoPageSupported = (duo = false) => duo || macApp() || /iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
// [key, default, choices]. Three numbers as choices mean [min, max, step].
const settings = [
  ['family', 'Noto Serif', ['Noto Serif', 'Noto Sans', 'OpenDyslexic', 'Lora', 'Inter Variable']],
  ['size', 20, [12, 40, 2]],
  ['paper', papers[0], papers],
  ['line', 20, [0, 10, 20, 30, 45, 60, 75]],
  ['word', 100, [50, 200, 25]],
  ['letter', 0, [-2, 2, 1]],
  ['margin', 20, [5, 40, 5]],
  ['align', 'Justify', ['Justify', 'Left', 'Center', 'Right']],
  ['gap', true],
  ['indent', 2, [0, 5, 1]],
  ['bold', false],
  ['hyphens', true],
  ['focus', false],
  ['publisher', 'Ignore body font', ['Off', 'Ignore body font', 'All text']],
  ['continuous', false],
  ['spread', true],
  ['orientation', 'Device', orientations],
  ['touch', true],
  ['keys', 'Next / Previous', ['Previous / Next', 'Next / Previous', 'Disabled', 'Next / Next', 'Previous / Previous']],
]

export const preferenceKey = 'crosspoint-reading-preferences'
// Changing one of these in a book also replaces the publisher's own spacing there. Other books keep theirs.
const spacing = ['letter', 'gap', 'indent']
const stored = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback } catch { return fallback } }
// book: its storage key. own: the spacing that replaces the publisher's in it.
export function preferences(book) {
  const result = { ...Object.fromEntries(settings), ...stored(preferenceKey, {}), own: stored(book + ':spacing', []) }
  if (desktop() || (iPhone() && result.orientation === 'Inverted portrait')) result.orientation = 'Device'
  return result
}

export function savePreferences(before, next, book) {
  const { own, ...shared } = next
  localStorage.setItem(preferenceKey, JSON.stringify(shared))
  const changed = spacing.filter(key => next[key] !== before[key] && !own.includes(key))
  if (!changed.length) return next
  localStorage.setItem(book + ':spacing', JSON.stringify([...own, ...changed]))
  return { ...next, own: [...own, ...changed] }
}

// Books in a deleted font use the standard one, which the Appearance sheet then shows as chosen.
export async function deleteSavedFont(family) {
  await forgetFont(family)
  const { family: chosen, ...others } = stored(preferenceKey, {})
  if (chosen === family && !families([]).includes(family)) localStorage.setItem(preferenceKey, JSON.stringify(others))
}

// The families of your own fonts, and a function that saves more from files and returns the first one's family.
// loaded: called with a function that puts an imported family's faces in use, all at once, so the page can be placed again around it.
export function useFonts(family, warn, loaded = show => show()) {
  const [files, setFiles] = useState([])
  const onLoaded = useRef(loaded)
  onLoaded.current = loaded
  const reload = () => savedFonts().then(list => setFiles(list.filter(f => !isPrebuilt(f))))
  useEffect(() => { reload().catch(() => {}) }, [])
  const font = files.find(f => f.family === family)
  // Other fonts can come and go without taking this one out of the page.
  const version = font && [saves[family], ...font.files].join('/')
  useEffect(() => {
    if (!font) return
    let live = true
    let faces = []
    // Each on its own, so one that cannot be read leaves the others in use.
    Promise.allSettled(font.files.map(async name => {
      const [{ data }] = await readFont({ family, files: [name] })
      const style = savedStyle(name)
      // A variable font draws its own bold.
      const face = new FontFace(family, data, { weight: style.startsWith('bold') ? '700' : hasWeights(data) ? '100 900' : '400', style: style.endsWith('italic') ? 'italic' : 'normal' })
      await face.load()
      return face
    })).then(loads => {
      if (!live) return
      faces = loads.flatMap(load => load.value ?? [])
      if (faces.length) onLoaded.current(() => faces.forEach(face => document.fonts.add(face)))
      if (faces.length < font.files.length) warn(t('reading.settings.fontFailed'))
    })
    return () => { live = false; faces.forEach(f => document.fonts.delete(f)) }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- font is a new object after each reload
  }, [family, version])
  const add = async picked => {
    try { return (await saveFontFiles(picked))[0].family } finally { await reload() }
  }
  return [files.map(f => f.family), add]
}

// WebKit only knows Apple's New York by the name for the system's serif.
const cssFont = (family, fallback = 'serif') => `${family === 'New York' ? 'ui-serif' : `"${family}"`}, ${fallback}`

// Browsers hyphenate the rest of a word with a bold start as if it were a word of its own, in the wrong places.
const hyphenates = p => p.hyphens && !p.focus

// Focus Reading marks the start of each word in bold, which would not show in bold text.
export const boldText = p => p.bold && !p.focus

export function typography(p) {
  return {
    fontFamily: cssFont(p.family), fontSize: p.size, '--size': p.size + 'px', lineHeight: 1.15 + p.line / 100,
    wordSpacing: ((p.word - 100) / 400) + 'em', letterSpacing: p.letter,
    textAlign: p.align.toLowerCase(),
    hyphens: hyphenates(p) ? 'auto' : 'manual', WebkitHyphens: hyphenates(p) ? 'auto' : 'manual',
    '--gap': p.gap ? '0.7em' : '0', '--indent': (p.indent / 2) + 'em',
  }
}

// Drawn like the icon set: lines closer or further apart.
const svg = children => <svg aria-hidden="true" className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">{children}</svg>
const LinesIcon = ({ gap }) => svg([-1, 0, 1].map(i => <path key={i} d={`M6 ${12 + i * gap}h12`} />))
// How a menu shows each value.
const names = {
  Off: t('common.off'), 'Ignore body font': t('reading.settings.headingsOnly'), 'All text': t('reading.settings.allText'),
  Device: t('reading.settings.device'), Portrait: t('reading.settings.portrait'), Landscape: t('reading.settings.landscape'), 'Inverted portrait': t('reading.settings.invertedPortrait'), 'Reversed landscape': t('reading.settings.reversedLandscape'),
  'Previous / Next': t('reading.settings.previousNext'), 'Next / Previous': t('reading.settings.nextPrevious'), Disabled: t('reading.settings.disabled'), 'Next / Next': t('reading.settings.nextNext'), 'Previous / Previous': t('reading.settings.previousPrevious'),
  Automatic: t('reading.settings.automatic'), White: t('reading.settings.white'), Cream: t('reading.settings.cream'), Sand: t('reading.settings.sand'), Slate: t('reading.settings.slate'), Black: t('reading.settings.black'),
}
const named = v => names[v] ?? String(v)
const formats = { margin: v => v + ' px', word: v => t('reading.percent', { value: v }), letter: v => (v > 0 ? '+' : '') + v }
const lineGaps = [[10, t('reading.settings.tight'), 3], [20, t('reading.settings.normal'), 5], [45, t('reading.settings.relaxed'), 6.5]]
// The same icon as a 3x bitmap, for the native sheet.
function linesImage(gap) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 60
  const context = canvas.getContext('2d')
  if (!context) return undefined
  context.scale(2.5, 2.5)
  context.lineWidth = 1.75
  context.lineCap = 'round'
  context.beginPath()
  for (const i of [-1, 0, 1]) { context.moveTo(6, 12 + i * gap); context.lineTo(18, 12 + i * gap) }
  context.stroke()
  return canvas.toDataURL()
}
const icon = Icon => <Icon className="size-5" />
// Each choice: [stored value, name read out, icon]. A saved value between choices marks the nearest one.
const tiles = {
  align: [['Justify', t('reading.settings.justify'), icon(TextAlignJustify)], ['Left', t('reading.settings.left'), icon(TextAlignStart)], ['Center', t('reading.settings.center'), icon(TextAlignCenter)], ['Right', t('reading.settings.right'), icon(TextAlignEnd)]],
  line: lineGaps.map(([value, name, gap]) => [value, name, <LinesIcon key={value} gap={gap} />]),
}
const nearest = (options, value) => typeof value !== 'number' ? value
  : options.reduce((best, [option]) => Math.abs(option - value) < Math.abs(best - value) ? option : best, options[0][0])
const range = ([min, max, step]) => Array.from({ length: (max - min) / step + 1 }, (_, i) => min + i * step)

// Icon buttons for one setting; the name is read out, the icon shows it.
// row: small buttons inside a list row; otherwise full-width tiles.
function Choices({ label, options, value, set, row = false }) {
  const on = nearest(options, value)
  const look = selected => row
    ? `size-10 rounded-xl ${selected ? 'bg-brand-50 text-brand-700 ring-1 ring-brand-500' : 'text-stone-400'}`
    : `h-11 flex-1 rounded-2xl bg-surface ${selected ? 'text-stone-900 ring-2 ring-brand-500' : 'text-stone-400 ring-1 ring-stone-950/10'}`
  return <div role="group" aria-label={label} className={row ? 'flex gap-1' : 'mt-7 flex gap-2'}>
    {options.map(([option, name, icon]) => <button key={option} type="button" aria-label={name} aria-pressed={option === on} onClick={() => set(option)}
      className={`grid place-items-center ${look(option === on)}`}>{icon}</button>)}
  </div>
}

// Fonts that come with iOS. Only those this version has: a missing one would look like Serif.
let installed
function iosFonts() {
  if (!isIos()) return []
  if (installed) return installed
  const context = document.createElement('canvas').getContext('2d')
  if (!context) return []
  const width = font => { context.font = '48px ' + font; return context.measureText('Will this font show?').width }
  return installed = ['Athelas', 'Charter', 'Georgia', 'Iowan Old Style', 'New York', 'Palatino', 'Seravek'].filter(family => width(cssFont(family, 'monospace')) !== width('monospace'))
}

// Your own fonts first: at the end they are off the screen of a phone, and nothing shows that there is more.
const families = fonts => [...new Set(fonts.concat(settings.find(s => s[0] === 'family')[2], iosFonts()))]
const fontNames = { __proto__: null, 'Noto Serif': 'Serif', 'Noto Sans': 'Sans', OpenDyslexic: 'Dyslexic', 'Inter Variable': 'Inter' }

// The Appearance sheet: font, size and alignment, then every other setting under More options.
// more, setMore: whether it shows that second page; the sheet draws the way back.
export function Preferences({ prefs, fonts, addFont, adding, error, change, duo = false, more = false, setMore = () => {} }) {
  const set = (key, next) => change({ ...prefs, [key]: next })
  const setting = key => settings.find(s => s[0] === key)
  const [min, max, step] = setting('size')[2]
  const alert = error && <p role="alert" className="text-center text-sm text-red-600">{error}</p>
  // The font in use can be past the end of its row.
  const row = useRef(null)
  useEffect(() => { row.current?.querySelector('[aria-checked=true]')?.scrollIntoView?.({ block: 'nearest', inline: 'center' }) }, [more, fonts.length])
  useEffect(() => { row.current?.querySelector('[aria-checked=true]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }) }, [prefs.family])
  if (more) {
    // One row per setting: the name on the left, its control on the right.
    const line = (name, control) => <div className="flex min-h-12 items-center gap-3 text-sm"><span className="flex-1">{name}</span>{control}</div>
    const toggle = (name, checked, onChange, disabled) => line(name, <Toggle label={name} checked={checked} onChange={onChange} disabled={disabled} />)
    const menu = (name, key, format = named, skip = []) => {
      const [, , choices] = setting(key)
      const values = (typeof choices[0] === 'number' && choices.length === 3
        ? range(choices) : choices).filter(v => !skip.includes(v))
      return line(name, <select aria-label={name} value={prefs[key]} onChange={e => set(key, typeof values[0] === 'number' ? +e.target.value : e.target.value)}
        className="h-11 max-w-[55%] bg-transparent text-right text-stone-500">
        {values.map(v => <option key={v} value={v}>{format(v)}</option>)}
      </select>)
    }
    const group = (title, rows) => <section className="mt-5 first:mt-2">
      <h3 className="mb-2 px-1 text-xs font-medium text-stone-500">{title}</h3>
      <Card className="divide-y divide-stone-100 px-4">{rows}</Card>
    </section>
    return <>
      {alert}
      {group(t('reading.settings.spacing'), <>
        {line(t('reading.settings.lineSpacing'), <Choices row label={t('reading.settings.lineSpacing')} options={tiles.line} value={prefs.line} set={v => set('line', v)} />)}
        {menu(t('reading.settings.margins'), 'margin', formats.margin)}
        {menu(t('reading.settings.wordSpacing'), 'word', formats.word)}
        {menu(t('reading.settings.letterSpacing'), 'letter', formats.letter)}
      </>)}
      {group(t('reading.settings.paragraphs'), <>
        {toggle(t('reading.settings.paragraphSpacing'), prefs.gap, v => set('gap', v))}
        {menu(t('reading.settings.indent'), 'indent')}
      </>)}
      {group(t('reading.settings.text'), <>
        {toggle(t('reading.settings.boldText'), boldText(prefs), v => set('bold', v), prefs.focus)}
        {toggle(t('reading.settings.hyphenation'), hyphenates(prefs), v => set('hyphens', v), prefs.focus)}
        {toggle(t('reading.settings.focusReading'), prefs.focus, v => set('focus', v))}
        {menu(t('reading.settings.publisherFonts'), 'publisher')}
      </>)}
      {group(t('reading.settings.page'), <>
        {!desktop() && menu(t('reading.settings.orientation'), 'orientation', named, iPhone() ? ['Inverted portrait'] : [])}
        {toggle(t('reading.settings.continuous'), prefs.continuous, v => set('continuous', v))}
        {twoPageSupported(duo) && toggle(t('reading.settings.twoPages'), prefs.spread, v => set('spread', v))}
      </>)}
      {android && group(t('reading.settings.pageTurns'), <>
        {toggle(t('reading.settings.touch'), prefs.touch, v => set('touch', v))}
        {menu(t('reading.settings.sideButtons'), 'keys')}
      </>)}
    </>
  }
  const sizeButton = 'grid h-12 flex-1 place-items-center rounded-2xl bg-stone-200/70 font-semibold text-stone-800 active:bg-stone-300/70 disabled:opacity-40'
  return <>
    <div ref={row} className="-mx-5 flex scroll-px-5 gap-2 overflow-x-auto px-5 py-1 [scrollbar-width:none]">
      <div role="radiogroup" aria-label={t('reading.settings.font')} className="contents">
        {families(fonts).map(family => <button key={family} type="button" role="radio" aria-checked={prefs.family === family} onClick={() => set('family', family)}
          className={`h-11 shrink-0 rounded-2xl bg-surface px-4 text-base text-stone-800 ${prefs.family === family ? 'ring-2 ring-brand-500' : 'ring-1 ring-stone-950/10'}`} style={{ fontFamily: cssFont(family) }}>
          {fontNames[family] || family}
        </button>)}
      </div>
      {/* A browser has nowhere to keep a font. */}
      {app() && <button type="button" aria-label={t('reading.settings.addFont')} aria-busy={adding} disabled={adding} onClick={addFont} className="grid h-11 shrink-0 place-items-center rounded-2xl bg-surface px-4 text-stone-800 ring-1 ring-stone-950/10">
        {adding ? <Loader2 className="size-5 motion-safe:animate-spin" /> : <Plus className="size-5" />}
      </button>}
    </div>
    <p role="status" className="sr-only">{adding && t('reading.settings.addingFont')}</p>
    {alert}
    <div className="mt-1 flex gap-2">
      <button type="button" aria-label={t('reading.settings.smaller', { size: prefs.size })} disabled={prefs.size <= min} onClick={() => set('size', Math.max(min, prefs.size - step))} className={`${sizeButton} text-sm`}>A</button>
      {/* The number opens the system picker, for a size several steps away. */}
      <select aria-label={t('reading.settings.fontSize')} value={prefs.size} onChange={e => set('size', +e.target.value)}
        className="h-12 w-20 shrink-0 appearance-none rounded-2xl bg-stone-200/70 text-center text-base font-semibold text-stone-800 tabular-nums [text-align-last:center]">
        {range([min, max, step]).map(size => <option key={size} value={size}>{size}</option>)}
      </select>
      <button type="button" aria-label={t('reading.settings.larger', { size: prefs.size })} disabled={prefs.size >= max} onClick={() => set('size', Math.min(max, prefs.size + step))} className={`${sizeButton} text-2xl`}>A</button>
    </div>
    <Choices label={t('reading.settings.alignment')} options={tiles.align} value={prefs.align} set={v => set('align', v)} />
    <div role="group" aria-label={t('reading.settings.paper')} className="mt-7 flex gap-2">
      {papers.map(name => <button key={name} type="button" data-paper={name} aria-label={named(name)} aria-pressed={prefs.paper === name} onClick={() => set('paper', name)}
        className={`grid h-11 flex-1 place-items-center rounded-2xl bg-stone-50 text-stone-900 ${prefs.paper === name ? 'ring-2 ring-brand-500' : 'ring-1 ring-stone-950/10'}`}>
        {name === papers[0] ? <SunMoon className="size-5" /> : 'Aa'}
      </button>)}
    </div>
    <Card className="mt-7">
      <button type="button" onClick={() => setMore(true)} className="flex min-h-12 w-full items-center px-4 text-sm">
        <span className="flex-1 text-left">{t('reading.settings.moreOptions')}</span>
        <ChevronRight className="size-4 text-stone-400" />
      </button>
    </Card>
  </>
}

// Each font's name drawn in that font at 3x, for the native sheet's font tiles. Drawn once, as an imported font is read for it.
// show: gets the labels so far, imported fonts last. Not after each one, as the whole sheet is sent with them. wanted: whether the sheet still needs them.
const drawn = { __proto__: null } // family -> { time, image }
export async function fontLabels(fonts, show, wanted = () => true) {
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')
  const labels = { __proto__: null }
  if (!context || !document.fonts) return
  const own = await savedFonts().catch(() => [])
  let shown = performance.now()
  for (const family of families(fonts).reverse()) {
    if (!wanted()) return
    const saved = own.find(f => f.family === family && !isPrebuilt(f))
    const time = saved ? saves[family] ?? 0 : -1
    labels[family] = drawn[family]?.time === time ? drawn[family].image : await draw(family, saved, time)
    if (performance.now() - shown < 200) continue
    shown = performance.now()
    if (wanted()) show({ __proto__: null, ...labels })
  }
  if (wanted()) show({ __proto__: null, ...labels })
  async function draw(family, saved, time) {
    // The page only loads the imported font it shows.
    const name = saved && (saved.files.find(file => /Regular\./.test(file)) ?? saved.files[0])
    const face = saved && await readFont({ family, files: [name] }).then(([{ data }]) => new FontFace('Label ' + family, data).load()).catch(() => {})
    if (face) document.fonts.add(face)
    const font = '48px ' + cssFont(face ? 'Label ' + family : family)
    await document.fonts.load(font).catch(() => {})
    const label = fontNames[family] || family
    context.font = font
    canvas.width = Math.ceil(context.measureText(label).width) + 2
    canvas.height = 66
    context.font = font
    context.textBaseline = 'middle'
    context.fillText(label, 1, 33)
    if (face) document.fonts.delete(face)
    const image = canvas.toDataURL()
    // An imported font that could not be read is tried again when the sheet opens next.
    if (face || !saved) drawn[family] = { time, image }
    return image
  }
}

// The papers with their page and text colors, for the native sheet.
let samples
const paperSamples = () => samples ??= papers.map(name => {
  if (name === papers[0]) return { value: name, label: named(name), sfSymbol: 'circle.lefthalf.filled' }
  const element = document.body.appendChild(document.createElement('i'))
  element.dataset.paper = name
  const colors = { page: hex('stone-50', element), ink: hex('stone-900', element) }
  element.remove()
  return { value: name, label: named(name), ...colors }
})

// The same settings as rows of the native iPhone sheet. labels: from fontLabels, once ready. adding: a font is being saved.
export function preferenceRows(prefs, fonts, duo, labels = { __proto__: null }, { adding, error } = {}) {
  const setting = key => settings.find(s => s[0] === key)
  const values = key => { const [, , c] = setting(key); return typeof c[0] === 'number' && c.length === 3 ? range(c) : c }
  const select = (id, label, format = named, skip = []) => ({ id, kind: 'select', label, value: String(prefs[id]),
    options: values(id).filter(v => !skip.includes(v)).map(v => ({ value: String(v), label: format(v) })) })
  const [min, max, step] = setting('size')[2]
  const toggle = (id, label) => ({ id, kind: 'toggle', label, on: !!prefs[id] })
  // Untitled groups: the native sheet shows each as its own card.
  const section = id => ({ id: 'section-' + id, kind: 'section' })
  const more = [
    section('Spacing'),
    { id: 'line', kind: 'segmented', label: t('reading.settings.lineSpacing'), value: String(nearest(tiles.line, prefs.line)),
      options: lineGaps.map(([v, name, gap]) => ({ value: String(v), label: name, image: linesImage(gap) })) },
    select('margin', t('reading.settings.margins'), formats.margin),
    select('word', t('reading.settings.wordSpacing'), formats.word),
    select('letter', t('reading.settings.letterSpacing'), formats.letter),
    section('Paragraphs'),
    toggle('gap', t('reading.settings.paragraphSpacing')),
    select('indent', t('reading.settings.indent')),
    section('Text'),
    { ...toggle('bold', t('reading.settings.boldText')), on: boldText(prefs), disabled: prefs.focus },
    { ...toggle('hyphens', t('reading.settings.hyphenation')), on: hyphenates(prefs), disabled: prefs.focus },
    toggle('focus', t('reading.settings.focusReading')),
    select('publisher', t('reading.settings.publisherFonts')),
    section('Page'),
    !desktop() && select('orientation', t('reading.settings.orientation'), named, iPhone() ? ['Inverted portrait'] : []),
    toggle('continuous', t('reading.settings.continuous')),
    twoPageSupported(duo) && toggle('spread', t('reading.settings.twoPages')),
  ].filter(Boolean)
  const symbols = { Justify: 'text.justify', Left: 'text.alignleft', Center: 'text.aligncenter', Right: 'text.alignright' }
  return [
    { id: 'family', kind: 'segmented', button: true, label: t('reading.settings.font'), value: prefs.family,
      options: [...families(fonts).map(f => ({ value: f, label: fontNames[f] || f, image: labels[f] })), { value: '/add-font', label: adding ? t('reading.settings.addingFont') : t('reading.settings.addFont'), sfSymbol: adding ? 'hourglass' : 'plus', action: true, disabled: !!adding }] },
    error && { id: 'error', kind: 'text', label: error, destructive: true },
    { id: 'size', kind: 'stepper', label: t('reading.settings.fontSize'), value: String(prefs.size), min, max, step, options: [{ value: '-', label: 'A' }, { value: '+', label: 'A' }] },
    { id: 'align', kind: 'segmented', button: true, label: t('reading.settings.alignment'), value: prefs.align, options: tiles.align.map(([v, name]) => ({ value: v, label: name, sfSymbol: symbols[v] })) },
    { id: 'paper', kind: 'segmented', button: true, label: t('reading.settings.paper'), value: prefs.paper, options: paperSamples() },
    // The sheet opens this tall; pulling it up shows the rest.
    { id: 'more', label: t('reading.settings.moreOptions'), fold: true },
    ...more,
  ].filter(Boolean)
}

// A native field's text as the setting's own type.
export function preferenceValue(key, text) {
  const fallback = settings.find(s => s[0] === key)?.[1]
  return typeof fallback === 'number' ? +text : typeof fallback === 'boolean' ? text === 'true' : text
}
