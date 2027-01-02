// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { Preferences, preferenceKey, preferenceRows, preferences, savePreferences, typography, useFonts } from './preferences.jsx'
import { hasWeights } from '../fonts/google.js'
import { addFont, savedFonts } from '../fonts/saved.js'
vi.mock('../fonts/google.js', async original => ({ ...await original(), hasWeights: vi.fn(() => false) }))
vi.mock('../fonts/saved.js', () => ({
  isPrebuilt: () => false,
  saves: {},
  phoneName: name => name,
  findFont: (fonts, family) => fonts.find(f => f.family === family),
  savedFonts: vi.fn(async () => [{ family: 'My Font', files: ['Regular.ttf', 'Missing.ttf', 'Broken.ttf', 'Bold.ttf'] }]),
  addFont: vi.fn(async family => ({ family })),
  readFont: async ({ files }) => files.map(name => {
    if (name === 'Missing.ttf') throw Error('Missing file')
    return { name, data: name }
  }),
}))

afterEach(() => { cleanup(); localStorage.clear(); delete navigator.maxTouchPoints; delete navigator.platform; vi.restoreAllMocks(); vi.unstubAllGlobals() })

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)'
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 26_0 like Mac OS X)'
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X)'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
const LINUX = 'Mozilla/5.0 (X11; Linux x86_64)'
const ANDROID = 'Mozilla/5.0 (Linux; Android 16; Pixel 8)'
// tauri: the native app rather than a browser.
function device(userAgent, tauri = false) {
  if (tauri) vi.stubGlobal('__TAURI_INTERNALS__', {})
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent)
}
const show = (props = {}) => render(<Preferences more prefs={preferences()} fonts={[]} change={() => {}} {...props} />)
const orientations = () => [...screen.getByLabelText('Orientation').options].map(option => option.value)

it('hides inverted portrait on iPhone and ignores a previously saved choice', () => {
  device(IPHONE)
  localStorage.setItem(preferenceKey, JSON.stringify({ orientation: 'Inverted portrait' }))
  expect(preferences().orientation).toBe('Device')
  show()
  expect(orientations()).not.toContain('Inverted portrait')
})

it('keeps inverted portrait available on iPad', () => {
  device(IPAD)
  show()
  expect(orientations()).toContain('Inverted portrait')
})

it.each([['macOS', MAC], ['Windows', WINDOWS], ['Linux', LINUX]])('locks the %s app to Device and hides Orientation', (_, userAgent) => {
  device(userAgent, true)
  localStorage.setItem(preferenceKey, JSON.stringify({ orientation: 'Landscape' }))
  expect(preferences().orientation).toBe('Device')
  show()
  expect(screen.queryByLabelText('Orientation')).toBeNull()
})

it('keeps Orientation on Android', () => {
  device(ANDROID, true)
  show()
  expect(screen.getByLabelText('Orientation')).toBeTruthy()
})

it('keeps Orientation on an iPad with a desktop-style user agent', () => {
  device(MAC, true)
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 })
  show()
  expect(screen.getByLabelText('Orientation')).toBeTruthy()
})

// On by default where offered; null where it is not.
it.each([
  ['iPad', IPAD, false, false, 'true'],
  ['the native Mac app', MAC, true, false, 'true'],
  ['a closed Duo', 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)', false, true, 'true'],
  ['iPhone', IPHONE, false, false, null],
])('two-page landscape switch on %s', (_, userAgent, tauri, duo, checked) => {
  device(userAgent, tauri)
  show({ duo })
  expect(screen.queryByRole('switch', { name: 'Two pages in landscape' })?.getAttribute('aria-checked') ?? null).toBe(checked)
})

it('sets size, font and page layout, with the rest under More options', () => {
  const change = vi.fn()
  const prefs = { ...preferences(), line: 30, margin: 20 }
  function Typography() {
    const [more, setMore] = useState(false)
    return <Preferences prefs={prefs} fonts={['My Font']} change={change} more={more} setMore={setMore} />
  }
  render(<Typography />)
  fireEvent.click(screen.getByRole('radio', { name: 'Lora' }))
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ family: 'Lora' }))
  // Your own font comes first, or it would be off the screen.
  expect(screen.getAllByRole('radio').map(button => button.textContent)).toEqual(['My Font', 'Serif', 'Sans', 'Dyslexic', 'Lora', 'Inter'])
  expect(preferenceRows(prefs, ['My Font'])[0].options[0]).toMatchObject({ value: 'My Font' })
  fireEvent.click(screen.getByRole('button', { name: /^Larger text/ }))
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ size: prefs.size + 2 }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Font size' }), { target: { value: '30' } })
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ size: 30 }))
  fireEvent.click(within(screen.getByRole('group', { name: 'Alignment' })).getByRole('button', { name: 'Left' }))
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ align: 'Left' }))
  fireEvent.click(within(screen.getByRole('group', { name: 'Paper' })).getByRole('button', { name: 'Cream' }))
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ paper: 'Cream' }))
  expect(screen.queryByRole('group', { name: 'Line spacing' })).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: /^More options/ }))
  expect(screen.getByRole('heading', { name: 'Spacing' })).toBeTruthy()
  // A saved value between steps marks the nearest one: 30% is closer to Normal (20) than Relaxed (45).
  const lines = within(screen.getByRole('group', { name: 'Line spacing' }))
  expect(lines.getByRole('button', { name: 'Normal' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(lines.getByRole('button', { name: 'Relaxed' }))
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ line: 45 }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Margins' }), { target: { value: '30' } })
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ margin: 30 }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Word spacing' }), { target: { value: '125' } })
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ word: 125 }))
  fireEvent.click(screen.getByRole('switch', { name: 'Focus Reading' }))
  expect(change).toHaveBeenLastCalledWith({ ...prefs, focus: true })
  expect(screen.getByRole('combobox', { name: 'Publisher fonts' }).selectedOptions[0].textContent).toBe('Headings only')
  expect(screen.getByRole('heading', { name: 'Page' })).toBeTruthy()
  expect(screen.getByRole('switch', { name: 'Continuous scroll' })).toBeTruthy()
})

it('offers the fonts that come with iOS, only on iOS and only those that are there', () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    measureText() { return { width: /monospace$/.test(this.font) && !/Georgia|ui-serif/.test(this.font) ? 100 : 80 } },
  })
  const offered = () => {
    cleanup()
    show({ more: false })
    return screen.getAllByRole('radio').map(button => button.textContent).slice(5)
  }
  device(IPHONE)
  expect(offered()).toEqual(['Georgia', 'New York'])
  expect(typography({ ...preferences(), family: 'New York' }).fontFamily).toBe('ui-serif, serif')
  device(ANDROID)
  expect(offered()).toEqual([])
  // An iPad that asks for desktop websites, and a Mac.
  device(MAC)
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' })
  expect(offered()).toEqual([])
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 })
  expect(offered()).toEqual(['Georgia', 'New York'])
})

it('turns hyphenation and bold text off while Focus Reading splits words, and keeps the choice', () => {
  const prefs = { ...preferences(), bold: true, focus: true }
  expect(typography(prefs).hyphens).toBe('manual')
  show({ prefs })
  for (const [id, name] of [['hyphens', 'Hyphenation'], ['bold', 'Bold text']]) {
    const web = screen.getByRole('switch', { name })
    expect([web.getAttribute('aria-checked'), web.disabled]).toEqual(['false', true])
    expect(preferenceRows(prefs, []).find(row => row.id === id)).toMatchObject({ on: false, disabled: true })
  }
  expect(preferenceRows({ ...prefs, focus: false }, []).find(row => row.id === 'bold')).toMatchObject({ on: true, disabled: false })
  expect(typography({ ...prefs, focus: false }).hyphens).toBe('auto')
})

it('puts all files of an imported font that can be read in use at once, when the reader is ready to place the page again', async () => {
  const added = [], warn = vi.fn()
  vi.stubGlobal('FontFace', class {
    constructor(family, data, { weight }) { Object.assign(this, { family, data, weight }) }
    async load() { if (this.data === 'Broken.ttf') throw Error('Broken file') }
  })
  Object.defineProperty(document, 'fonts', { configurable: true, value: { add: face => added.push(face), delete() {} } })
  const loaded = vi.fn()
  renderHook(() => useFonts('My Font', warn, loaded))
  await waitFor(() => expect(loaded).toHaveBeenCalledTimes(1))
  expect(added).toEqual([])
  loaded.mock.calls[0][0]()
  expect(added.map(face => [face.family, face.weight])).toEqual([['My Font', '400'], ['My Font', '700']])
  await waitFor(() => expect(warn).toHaveBeenCalledWith('Could not load this font.'))
})

it('uses the bold of a variable font', async () => {
  hasWeights.mockReturnValueOnce(true)
  const weights = []
  vi.stubGlobal('FontFace', class {
    constructor(_family, _data, { weight }) { weights.push(weight) }
    async load() {}
  })
  Object.defineProperty(document, 'fonts', { configurable: true, value: { add() {}, delete() {} } })
  renderHook(() => useFonts('My Font', vi.fn()))
  await waitFor(() => expect(weights.sort()).toContain('100 900'))
})

it('saves only files the page can read as fonts, and says when they cannot be used', async () => {
  vi.stubGlobal('FontFace', class {
    constructor(family, data) { this.data = data }
    async load() { if (new TextDecoder().decode(this.data) !== 'font') throw Error('Broken file') }
  })
  const { result } = renderHook(() => useFonts('Lora', vi.fn()))
  const add = (...files) => result.current[1](files.map(([name, text]) => new File([text], name)))
  await expect(add(['Good.ttf', 'font'], ['Bad.ttf', 'text'])).rejects.toThrow('Bad.ttf is not a font')
  expect(addFont).not.toHaveBeenCalled()
  await act(async () => expect(await add(['Good.ttf', 'font'], ['Other.ttf', 'font'])).toBe('Good'))
  expect(addFont.mock.calls.map(([family]) => family)).toEqual(['Good', 'Other'])
  savedFonts.mockRejectedValueOnce('No list')
  await expect(add(['Good.ttf', 'font'])).rejects.toBe('No list')
})

it('shows an error in the sheet, under the font row', () => {
  show({ more: false, error: 'Could not save this font.' })
  show({ error: 'Could not save this font.' }) // under More options
  expect(screen.getAllByRole('alert').map(alert => alert.textContent)).toEqual(['Could not save this font.', 'Could not save this font.'])
  const rows = preferenceRows(preferences(), [], false, {}, { error: 'Could not save this font.' }).map(row => row.id)
  expect(rows.slice(0, 2)).toEqual(['family', 'error'])
  expect(preferenceRows(preferences(), []).map(row => row.id)).not.toContain('error')
  // iOS shows no sheet at all if an image is not a text.
  expect(preferenceRows(preferences(), ['__proto__'])[0].options[0]).toEqual({ value: '__proto__', label: '__proto__' })
})

it("shares spacing changes with all books, but replaces the publisher's only in the book they were made in", () => {
  const before = preferences('one')
  const saved = savePreferences(before, { ...before, indent: 0, size: 30 }, 'one')
  expect(saved).toMatchObject({ size: 30, indent: 0, own: ['indent'] })
  expect(preferences('one')).toEqual(saved)
  expect(preferences('two')).toEqual({ ...saved, own: [] })
})

it('offers to add a font in the app only, as a browser cannot save it', () => {
  show({ more: false })
  expect(screen.queryByRole('button', { name: 'Add your own font' })).toBeNull()
  cleanup()
  device(IPHONE, true)
  show({ more: false })
  expect(screen.getByRole('button', { name: 'Add your own font' })).toBeTruthy()
})
