import { useEffect, useState } from 'react'
import { Toggle } from '../ui.jsx'
import { isPrebuilt, readFont, savedFonts } from '../fonts/saved.js'
import { android } from './platform.js'

const licenses = import.meta.glob('./fonts/*-OFL.txt', { query: '?raw', import: 'default', eager: true })
const gestures = ['Tap and swipe', 'Tap only', 'Swipe only', 'Inverted tap', 'Disabled']
const iPhone = () => /iPhone/.test(navigator.userAgent)
const macApp = () => '__TAURI_INTERNALS__' in window && /Macintosh/.test(navigator.userAgent) && !(navigator.maxTouchPoints > 1)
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
    ['hyphens', 'Hyphenation', false],
    ['embedded', 'Book’s embedded style', true],
    ['publisher', 'Publisher fonts', 'Ignore body font', ['Off', 'Ignore body font', 'All text']],
    ['images', 'Images', 'Display', ['Display', 'Placeholder', 'Hide']],
  ],
  Display: [
    ['continuous', 'Continuous scroll', false],
    ['night', 'Night mode', false],
    ['awake', 'Keep screen on', false],
    ['orientation', 'Orientation', 'Device', ['Device', 'Portrait', 'Landscape', 'Inverted portrait', 'Reversed landscape']],
    ['refresh', 'Page flash interval', 0, [0, 1, 5, 10, 15, 30]],
  ],
  Controls: [
    ['touch', 'Touch page turns', true],
    ['next', 'Next page', gestures[0], gestures],
    ['previous', 'Previous page', gestures[0], gestures],
    ['menu', 'Show menu', 'Tap center', ['Tap center', 'Swipe up']],
    ['keys', 'Side buttons', 'Next / Previous', ['Previous / Next', 'Next / Previous', 'Disabled', 'Next / Next', 'Previous / Previous']],
    ['auto', 'Auto turn (pages/min)', 0, [0, 1, 3, 6, 12]],
  ],
}

export const preferenceKey = 'crosspoint-reading-preferences'
export function preferences() {
  const result = Object.fromEntries(Object.values(groups).flat().map(([key,,value]) => [key, value]))
  try { Object.assign(result, JSON.parse(localStorage.getItem(preferenceKey))) } catch { /* Use defaults. */ }
  if (macApp() || (iPhone() && result.orientation === 'Inverted portrait')) result.orientation = 'Device'
  return { ...result, auto: 0 }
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

export const appearanceGroups = [...Object.keys(groups), 'Font licenses']

// One group of settings, shown in its own sheet.
export function Preferences({ group, prefs, fonts, change }) {
  if (group === 'Font licenses') return Object.entries(licenses).map(([name, text]) => <p key={name} className="mb-4 text-xs/5 whitespace-pre-wrap wrap-anywhere">{text}</p>)
  const settings = groups[group]
  return <div className="divide-y divide-stone-100">
      {settings.filter(([key]) => (android || !['keys', 'touch'].includes(key)) && (key !== 'orientation' || !macApp())).map(([key, label, value, choices]) => {
        const id = 'reader-option-' + key
        const set = next => change({ ...prefs, [key]: next })
        const slider = choices?.length === 3 && typeof value === 'number'
        return <div key={key} className={`flex min-h-12 items-center gap-3 text-sm ${slider ? 'flex-wrap pt-3' : ''}`}>
          <label className="flex-1" htmlFor={id}>{label}</label>
          {!choices ? <Toggle id={id} label={label} checked={prefs[key]} onChange={set} /> :
            slider ? <>
              <output className="text-stone-500 tabular-nums">{prefs[key]}</output>
              <Slider id={id} range={choices} value={prefs[key]} set={set} />
            </> : <select id={id} value={prefs[key]} className="h-11 max-w-[55%] bg-transparent text-right" onChange={e => set(typeof value === 'number' ? +e.target.value : e.target.value)}>
              {[...new Set(key === 'family' ? choices.concat(fonts) : choices)]
                .filter(option => key !== 'orientation' || !iPhone() || option !== 'Inverted portrait')
                .map(option => <option key={option} value={option}>{option === 0 && ['auto', 'refresh'].includes(key) ? 'Off' : option}</option>)}
            </select>}
        </div>
      })}
  </div>
}
