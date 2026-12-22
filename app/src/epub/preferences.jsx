import { useEffect, useState } from 'react'
import { ChevronRight, TextAlignCenter, TextAlignEnd, TextAlignJustify, TextAlignStart } from 'lucide-react'
import { Card, Toggle } from '../ui.jsx'
import { isPrebuilt, readFont, savedFonts } from '../fonts/saved.js'
import { android } from './platform.js'

const iPhone = () => /iPhone/.test(navigator.userAgent)
const macApp = () => '__TAURI_INTERNALS__' in window && /Macintosh/.test(navigator.userAgent) && !(navigator.maxTouchPoints > 1)
export const twoPageSupported = (duo = false) => duo || macApp() || /iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
const groups = {
  Typography: [
    ['family', 'Font', 'Noto Serif', ['Noto Serif', 'Noto Sans', 'OpenDyslexic', 'Lora', 'Inter Variable']],
    ['size', 'Font size', 20, [12, 40, 2]],
    ['line', 'Line spacing (%)', 20, [0, 10, 20, 30, 45, 60, 75]],
    ['word', 'Word spacing (%)', 100, [50, 200, 25]],
    ['letter', 'Letter spacing', 0, [-2, 2, 1]],
    ['margin', 'Margins', 20, [5, 40, 5]],
    ['align', 'Alignment', 'Justify', ['Justify', 'Left', 'Center', 'Right', 'Book style']],
    ['gap', 'Extra paragraph spacing', true],
    ['indent', 'Paragraph indent', 2, [0, 5, 1]],
    ['hyphens', 'Hyphenation', true],
    ['publisher', 'Publisher fonts', 'Ignore body font', ['Off', 'Ignore body font', 'All text']],
  ],
  Display: [
    ['continuous', 'Continuous scroll', false],
    ['spread', 'Two pages in landscape', false],
    ['orientation', 'Orientation', 'Device', ['Device', 'Portrait', 'Landscape', 'Inverted portrait', 'Reversed landscape']],
  ],
  Controls: [
    ['touch', 'Touch page turns', true],
    ['keys', 'Side buttons', 'Next / Previous', ['Previous / Next', 'Next / Previous', 'Disabled', 'Next / Next', 'Previous / Previous']],
  ],
}

export const preferenceKey = 'crosspoint-reading-preferences'
export function preferences() {
  const result = Object.fromEntries(Object.values(groups).flat().map(([key,,value]) => [key, value]))
  try { Object.assign(result, JSON.parse(localStorage.getItem(preferenceKey))) } catch { /* Use defaults. */ }
  if (macApp() || (iPhone() && result.orientation === 'Inverted portrait')) result.orientation = 'Device'
  return result
}

export function useFonts(family, warn) {
  const [files, setFiles] = useState([])
  useEffect(() => { savedFonts().then(list => setFiles(list.filter(f => !isPrebuilt(f))), () => {}) }, [])
  useEffect(() => {
    const font = files.find(f => f.family === family)
    if (!font) return
    let live = true
    const faces = []
    readFont(font).then(async parts => {
      for (const { name, data } of parts) {
        const face = new FontFace(family, data, {
          weight: /bold/i.test(name) ? '700' : '400', style: /italic|oblique/i.test(name) ? 'italic' : 'normal',
        })
        await face.load()
        if (!live) return
        faces.push(face)
        document.fonts.add(face)
      }
    }).catch(() => warn('Could not load this font.'))
    return () => { live = false; faces.forEach(f => document.fonts.delete(f)) }
  }, [family, files])
  return files.map(f => f.family)
}

export function typography(p) {
  return {
    fontFamily: '"' + p.family + '", serif', fontSize: p.size, lineHeight: 1.15 + p.line / 100,
    wordSpacing: ((p.word - 100) / 400) + 'em', letterSpacing: p.letter,
    textAlign: p.align === 'Book style' ? 'start' : p.align.toLowerCase(),
    hyphens: p.hyphens ? 'auto' : 'manual', WebkitHyphens: p.hyphens ? 'auto' : 'manual',
    '--gap': p.gap ? '0.7em' : '0', '--indent': (p.indent / 2) + 'em',
  }
}

function Slider({ id, range: [min, max, step], value, set }) {
  return <input id={id} className="reader-range" type="range" min={min} max={max} step={step} value={value}
    style={{ '--fill': (value - min) / (max - min) * 100 + '%' }} onChange={e => set(+e.target.value)} />
}


// One group of settings, shown in its own sheet.
// Each sheet's settings in titled cards, in this order.
const sections = {
  Display: [['Page', ['orientation', 'continuous', 'spread']]],
  Controls: [['Page turns', ['touch', 'keys']]],
}

// more, setMore: whether Appearance shows its second page; the sheet draws the way back.
export function Preferences({ group, prefs, fonts, change, duo = false, more = false, setMore = () => {} }) {
  if (group === 'Typography') return <TypographyPanel prefs={prefs} fonts={fonts} change={change} duo={duo} more={more} setMore={setMore} />
  const settings = groups[group].filter(([key]) => (android || !['keys', 'touch'].includes(key)) && (key !== 'orientation' || !macApp()) && (key !== 'spread' || twoPageSupported(duo)))
  const row = ([key, label, value, choices]) => {
    const id = 'reader-option-' + key
    const set = next => change({ ...prefs, [key]: next })
    const slider = choices?.length === 3 && typeof value === 'number'
    if (slider) return <div key={key} className="pt-3 text-sm">
      <label className="block" htmlFor={id}>{label}</label>
      <div className="flex items-center gap-4">
        <Slider id={id} range={choices} value={prefs[key]} set={set} />
        <output className="w-9 text-right text-stone-500 tabular-nums">{prefs[key]}</output>
      </div>
    </div>
    return <div key={key} className="flex min-h-12 items-center gap-3 text-sm">
      <label className="flex-1" htmlFor={id}>{label}</label>
      {!choices ? <Toggle id={id} label={label} checked={prefs[key]} onChange={set} /> : <select id={id} value={prefs[key]} className="h-11 max-w-[55%] bg-transparent text-right" onChange={e => set(typeof value === 'number' ? +e.target.value : e.target.value)}>
          {[...new Set(key === 'family' ? choices.concat(fonts) : choices)]
            .filter(option => key !== 'orientation' || !iPhone() || option !== 'Inverted portrait')
            .map(option => <option key={option} value={option}>{option}</option>)}
        </select>}
    </div>
  }
  return sections[group].map(([title, keys]) => {
    const rows = keys.map(key => settings.find(setting => setting[0] === key)).filter(Boolean)
    return rows.length > 0 && <section key={title} className="mt-5 first:mt-0">
      <h3 className="mb-2 px-1 text-xs font-medium text-stone-500">{title}</h3>
      <Card className="divide-y divide-stone-100 px-4">{rows.map(row)}</Card>
    </section>
  })
}

// Drawn like the icon set: lines closer or further apart.
const svg = children => <svg aria-hidden="true" className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">{children}</svg>
const LinesIcon = ({ gap }) => svg([-1, 0, 1].map(i => <path key={i} d={`M6 ${12 + i * gap}h12`} />))
const icon = Icon => <Icon className="size-5" />
// Each choice: [stored value, name read out, icon]. A saved value between choices marks the nearest one.
const tiles = {
  align: [['Justify', 'Justify', icon(TextAlignJustify)], ['Left', 'Left', icon(TextAlignStart)], ['Center', 'Center', icon(TextAlignCenter)], ['Right', 'Right', icon(TextAlignEnd)]],
  line: [[10, 'Tight', <LinesIcon gap={3} />], [20, 'Normal', <LinesIcon gap={5} />], [45, 'Relaxed', <LinesIcon gap={6.5} />]],
}
const nearest = (options, value) => typeof value !== 'number' ? value
  : options.reduce((best, [option]) => Math.abs(option - value) < Math.abs(best - value) ? option : best, options[0][0])
const choice = on => `bg-surface ${on ? 'text-stone-900 ring-2 ring-brand-500' : 'text-stone-400 ring-1 ring-stone-950/10'}`

// Small icon buttons inside a list row; the name is read out, the icon shows it.
function Segments({ label, options, value, set }) {
  const on = nearest(options, value)
  return <div role="group" aria-label={label} className="flex gap-1">
    {options.map(([option, name, icon]) => <button key={option} type="button" aria-label={name} aria-pressed={option === on} onClick={() => set(option)}
      className={`grid size-10 place-items-center rounded-xl ${option === on ? 'bg-brand-50 text-brand-700 ring-1 ring-brand-500' : 'text-stone-400'}`}>{icon}</button>)}
  </div>
}

function Tiles({ label, options, value, set }) {
  const on = nearest(options, value)
  return <div role="group" aria-label={label} className="mt-7">
    <div className="flex gap-2">
      {options.map(([option, name, icon]) => <button key={option} type="button" aria-label={name} aria-pressed={option === on} onClick={() => set(option)}
        className={`grid h-11 flex-1 place-items-center rounded-2xl ${choice(option === on)}`}>{icon}</button>)}
    </div>
  </div>
}

const fontNames = { 'Noto Serif': 'Serif', 'Noto Sans': 'Sans', OpenDyslexic: 'Dyslexic', 'Inter Variable': 'Inter' }

// Appearance: font, size and alignment here; every other setting under More options.
function TypographyPanel({ prefs, fonts, change, duo, more, setMore }) {
  const set = (key, next) => change({ ...prefs, [key]: next })
  const setting = key => groups.Typography.find(s => s[0] === key)
  const [min, max, step] = setting('size')[3]
  const families = [...new Set(setting('family')[3].concat(fonts))]
  if (more) {
    // One row per setting: the name on the left, its control on the right.
    const line = (name, control) => <div className="flex min-h-12 items-center gap-3 text-sm"><span className="flex-1">{name}</span>{control}</div>
    const toggle = (name, checked, onChange) => line(name, <Toggle label={name} checked={checked} onChange={onChange} />)
    const menu = (name, key, format = String) => {
      const [, , , choices] = setting(key)
      const values = typeof choices[0] === 'number' && choices.length === 3
        ? Array.from({ length: (choices[1] - choices[0]) / choices[2] + 1 }, (_, i) => choices[0] + i * choices[2]) : choices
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
      {group('Spacing', <>
        {line('Line spacing', <Segments label="Line spacing" options={tiles.line} value={prefs.line} set={v => set('line', v)} />)}
        {menu('Margins', 'margin', v => v + ' px')}
        {menu('Word spacing', 'word', v => v + '%')}
        {menu('Letter spacing', 'letter', v => (v > 0 ? '+' : '') + v)}
      </>)}
      {group('Paragraphs', <>
        {toggle('Extra paragraph spacing', prefs.gap, v => set('gap', v))}
        {menu('First-line indent', 'indent')}
      </>)}
      {group('Text', <>
        {toggle('Hyphenation', prefs.hyphens, v => set('hyphens', v))}
        {menu('Publisher fonts', 'publisher')}
      </>)}
      {/* Page layout, and on Android the page-turn controls. */}
      {['Display', 'Controls'].map(name => <Preferences key={name} group={name} prefs={prefs} fonts={fonts} change={change} duo={duo} />)}
    </>
  }
  const sizeButton = 'grid h-12 flex-1 place-items-center rounded-2xl bg-stone-200/70 font-semibold text-stone-800 active:bg-stone-300/70 disabled:opacity-40'
  return <>
    <div role="radiogroup" aria-label="Font" className="-mx-5 flex gap-2 overflow-x-auto px-5 py-1 [scrollbar-width:none]">
      {families.map(family => <button key={family} type="button" role="radio" aria-checked={prefs.family === family} onClick={() => set('family', family)}
        className={`h-11 shrink-0 rounded-2xl bg-surface px-4 text-base text-stone-800 ${prefs.family === family ? 'ring-2 ring-brand-500' : 'ring-1 ring-stone-950/10'}`} style={{ fontFamily: `"${family}", serif` }}>
        {fontNames[family] || family}
      </button>)}
    </div>
    <div className="mt-3 flex gap-2">
      <button type="button" aria-label={`Smaller text, now ${prefs.size}`} disabled={prefs.size <= min} onClick={() => set('size', Math.max(min, prefs.size - step))} className={`${sizeButton} text-sm`}>A</button>
      {/* The number opens the system picker, for a size several steps away. */}
      <select aria-label="Font size" value={prefs.size} onChange={e => set('size', +e.target.value)}
        className="h-12 w-20 shrink-0 appearance-none rounded-2xl bg-stone-200/70 text-center text-base font-semibold text-stone-800 tabular-nums [text-align-last:center]">
        {Array.from({ length: (max - min) / step + 1 }, (_, i) => min + i * step).map(size => <option key={size} value={size}>{size}</option>)}
      </select>
      <button type="button" aria-label={`Larger text, now ${prefs.size}`} disabled={prefs.size >= max} onClick={() => set('size', Math.min(max, prefs.size + step))} className={`${sizeButton} text-2xl`}>A</button>
    </div>
    <Tiles label="Alignment" options={tiles.align} value={prefs.align} set={v => set('align', v)} />
    <Card className="mt-7">
      <button type="button" onClick={() => setMore(true)} className="flex min-h-12 w-full items-center px-4 text-sm">
        <span className="flex-1 text-left">More options</span>
        <ChevronRight className="size-4 text-stone-400" />
      </button>
    </Card>
  </>
}
