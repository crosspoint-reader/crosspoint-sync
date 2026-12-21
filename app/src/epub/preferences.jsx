import { useEffect, useState } from 'react'
import { Toggle } from '../ui.jsx'
import { isPrebuilt, readFont, savedFonts } from '../fonts/saved.js'

const licenses = import.meta.glob('./fonts/*-OFL.txt', { query: '?raw', import: 'default', eager: true })
const gestures = ['Tap and swipe', 'Tap only', 'Swipe only', 'Inverted tap', 'Disabled']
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
    ['focus', 'Focus reading', false],
    ['embedded', 'Book’s embedded style', true],
    ['publisher', 'Publisher fonts', 'Ignore body font', ['Off', 'Ignore body font', 'All text']],
    ['smooth', 'Text anti-aliasing', true],
    ['hint', 'Font hinting', false],
    ['images', 'Images', 'Display', ['Display', 'Placeholder', 'Hide']],
  ],
  Display: [
    ['continuous', 'Continuous scroll', false],
    ['night', 'Night mode', false],
    ['awake', 'Keep screen on', false],
    ['orientation', 'Orientation', 'Device', ['Device', 'Portrait', 'Landscape', 'Inverted portrait', 'Reversed landscape']],
    ['refresh', 'Page flash interval', 0, [0, 1, 5, 10, 15, 30]],
  ],
  'Status bar': [
    ['status', 'Show status bar', true],
    ['title', 'Title', 'Chapter', ['Book', 'Chapter', 'Hide']],
    ['pages', 'Chapter pages', true],
    ['percent', 'Book progress', true],
    ['bar', 'Progress bar', 'Hide', ['Book', 'Chapter', 'Hide']],
    ['thickness', 'Bar thickness', 'Medium', ['Thin', 'Medium', 'Thick']],
    ['clock', 'Clock', 'Hide', ['Hide', 'Right', 'Left']],
    ['battery', 'Battery', true],
    ['hideBattery', 'Hide battery percentage', false],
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
    WebkitFontSmoothing: p.smooth ? 'antialiased' : 'none', textRendering: p.hint ? 'geometricPrecision' : 'auto',
  }
}

export function Preferences({ prefs, fonts, change }) {
  return <>{Object.entries(groups).map(([title, settings]) => <details key={title} open={title === 'Typography'}>
    <summary className="cursor-pointer py-3 font-display text-xl">{title}</summary>
    <div className="divide-y divide-stone-100">
      {settings.map(([key, label, value, choices]) => {
        const id = 'reader-option-' + key
        const set = next => change({ ...prefs, [key]: next })
        return <div key={key} className="flex min-h-12 items-center gap-3 text-sm">
          <label className="flex-1" htmlFor={id}>{label}</label>
          {!choices ? <Toggle id={id} label={label} checked={prefs[key]} onChange={set} /> :
            choices.length === 3 && typeof value === 'number' ? <>
              <input id={id} className="h-11 w-1/3 accent-brand-500" type="range" min={choices[0]} max={choices[1]} step={choices[2]} value={prefs[key]} onChange={e => set(+e.target.value)} />
              <output className="w-7 text-right tabular-nums">{prefs[key]}</output>
            </> : <select id={id} value={prefs[key]} className="h-11 max-w-[55%] bg-transparent text-right" onChange={e => set(typeof value === 'number' ? +e.target.value : e.target.value)}>
              {[...new Set(key === 'family' ? choices.concat(fonts) : choices)].map(option => <option key={option} value={option}>{option === 0 && ['auto', 'refresh'].includes(key) ? 'Off' : option}</option>)}
            </select>}
        </div>
      })}
    </div>
  </details>)}
  <details>
    <summary className="cursor-pointer py-3 font-display text-xl">Font licenses</summary>
    {Object.entries(licenses).map(([name, text]) => <p key={name} className="mb-4 text-xs/5 whitespace-pre-wrap wrap-anywhere">{text}</p>)}
  </details></>
}
