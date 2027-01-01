// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('./api.js', () => ({ isApp: true, http: vi.fn(), ipcBytes: async (blob) => new Uint8Array(await blob.arrayBuffer()) }))
vi.mock('./ui.jsx', async (original) => ({ ...(await original()), notify: vi.fn() }))
import { invoke } from '@tauri-apps/api/core'
import { http } from './api.js'
import { notify } from './ui.jsx'
import ManageFonts from './ManageFonts.jsx'
import ReaderFonts from './ReaderFonts.jsx'
import { preferenceKey, preferences } from './epub/preferences.jsx'
import { emptyCpfont } from './fonts/cpfont.testing.js'
import { saveFontFiles } from './fonts/google.js'
import { forgetFont, saveFont } from './fonts/saved.js'

let shared, saved, system, full, staged
afterEach(cleanup)
beforeEach(() => {
  shared = []
  saved = { __proto__: null }
  system = {}
  full = false // or the number of the file that doesn't fit
  vi.stubGlobal('FontFace', class {
    constructor(_family, data) { this.data = data }
    async load() { if (!new Uint8Array(this.data)[0]) throw new Error('not a font') }
  })
  invoke.mockImplementation(async (command, args, options) => {
    if (command === 'list_imports') return shared.map(([id, name]) => ({ id, name }))
    if (command === 'read_import') return shared.find(([id]) => id === args.id)[2]
    if (command === 'remove_import') shared = shared.filter(([id]) => id !== args.id)
    if (command === 'list_system_fonts') return Object.keys(system)
    if (command === 'read_system_font') return system[args.name] // a list of numbers, as Android can send it
    if (command === 'list_saved_fonts') return Object.entries(saved).map(([family, files]) => ({ family, files: Object.keys(files) }))
    if (command === 'read_font_file') return saved[args.family][args.name]
    if (command === 'delete_saved_font') {
      if (args.name) delete saved[args.family][args.name]
      else delete saved[args.family]
    }
    if (command === 'save_font_file') {
      const { 'x-family': family, 'x-name': name, 'x-file': file } = options.headers
      const [number, count] = file.split('/').map(Number)
      if (full === true || full === number) throw 'Storage full' // the app's commands fail with text
      const clean = decodeURIComponent(name).replace(':', '')
      if (number === 1) staged = {}
      staged[clean] = [...args]
      if (number === count) Object.assign(saved[decodeURIComponent(family)] ??= {}, staged)
      return clean
    }
  })
})

it('saves shared fonts on this phone without a reader, and adds styles shared later', async () => {
  shared = [['r', 'Bookerly-Regular.ttf', [1]], ['i', 'Bookerly-RegularItalic.ttf', [2]]]
  render(<ReaderFonts />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Save' }))[0])
  await waitFor(() => expect(shared).toEqual([]))
  expect(saved).toEqual({ Bookerly: { 'Bookerly-Regular.ttf': [1], 'Bookerly-Italic.ttf': [2] } })

  shared = [['b', 'Bookerly-Bold.ttf', [3]]]
  window.dispatchEvent(new Event('crosspoint-imports-changed'))
  full = true
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
  await waitFor(() => expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ error: true })))
  expect(shared).toHaveLength(1)
  full = 2
  await expect(saveFont('Bookerly', ['Regular', 'Bold'].map(style => ({ name: `Bookerly-${style}.ttf`, data: new Uint8Array([9]) })))).rejects.toBe('Storage full')
  expect(saved).toEqual({ Bookerly: { 'Bookerly-Regular.ttf': [1], 'Bookerly-Italic.ttf': [2] } })
  full = false
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
  await waitFor(() => expect(shared).toEqual([]))
  expect(saved.Bookerly).toEqual({ 'Bookerly-Regular.ttf': [1], 'Bookerly-Italic.ttf': [2], 'Bookerly-Bold.ttf': [3] })
})

const cpfont = (...rest) => [...emptyCpfont, ...rest]
async function share(...files) {
  shared = files
  window.dispatchEvent(new Event('crosspoint-imports-changed'))
  notify.mockClear()
  await screen.findByText(files[0][1])
  fireEvent.click(await waitFor(() => {
    const [button] = screen.getAllByRole('button', { name: 'Save' })
    expect(button.disabled).toBe(false)
    return button
  }))
  await waitFor(() => expect(notify).toHaveBeenCalled())
}

it('replaces the same style in the other file format, after the new one is saved', async () => {
  saved = { Lora: { 'Lora-Regular.ttf': [1], 'Lora-Bold.ttf': [2] } }
  render(<ReaderFonts />)
  full = true
  await share(['r', 'Lora-Regular.otf', [79, 84, 84, 79]])
  expect(saved.Lora).toEqual({ 'Lora-Regular.ttf': [1], 'Lora-Bold.ttf': [2] })
  full = false
  await share(['r', 'Lora-Regular.otf', [79, 84, 84, 79]])
  expect(saved.Lora).toEqual({ 'Lora-Regular.otf': [79, 84, 84, 79], 'Lora-Bold.ttf': [2] })
})

it('adds sizes to a .cpfont family, and mixes it with a TrueType one in neither direction', async () => {
  saved = { Lora: { 'Lora-Regular.ttf': [1] } }
  render(<ReaderFonts />)
  await share(['a', 'Literata_12.cpfont', cpfont(1)])
  await share(['b', 'Literata_14.CPFONT', cpfont(2)])
  expect(Object.keys(saved.Literata)).toEqual(['Literata_12.cpfont', 'Literata_14.cpfont'])
  for (const file of [['c', 'Lora_12.cpfont', cpfont(3)], ['d', 'Literata-Regular.ttf', [4]]]) {
    await share(file)
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ error: true, detail: expect.stringContaining('Remove it there first') }))
    expect(shared).toHaveLength(1)
  }
  expect(saved.Lora).toEqual({ 'Lora-Regular.ttf': [1] })
  expect(Object.keys(saved.Literata)).toEqual(['Literata_12.cpfont', 'Literata_14.cpfont'])
})

it.each([false, true])('replaces a size saved with another spelling of its name (names ignore case: %s)', async (ignoresCase) => {
  saved = { Literata: { 'Literata_12.CPFONT': cpfont(1), 'Literata_14.cpfont': cpfont(2) } }
  const mocked = invoke.getMockImplementation()
  invoke.mockImplementation(async (command, args, options) => {
    if (!ignoresCase || command !== 'save_font_file') return mocked(command, args, options)
    const { 'x-family': family, 'x-name': name } = options.headers
    const there = Object.keys(saved[family]).find(n => n.toLowerCase() === name.toLowerCase())
    saved[family][there ?? name] = [...args]
    return name
  })
  render(<ReaderFonts />)
  await share(['a', 'Literata_12.CPFONT', cpfont(3)])
  expect(saved.Literata).toEqual({ [ignoresCase ? 'Literata_12.CPFONT' : 'Literata_12.cpfont']: cpfont(3), 'Literata_14.cpfont': cpfont(2) })
})

it('puts files of one family together, however its name is spelled', async () => {
  saved = { Lora: { 'Lora-Regular.ttf': [1] } }
  render(<ReaderFonts />)
  await share(['a', 'lora-Bold.ttf', [2]])
  await share(['b', 'Literata_12.cpfont', cpfont(1)], ['c', 'literata_14.cpfont', cpfont(2)])
  await share(['d', 'literata_12.cpfont', cpfont(3)])
  expect(saved).toEqual({
    Lora: { 'Lora-Regular.ttf': [1], 'Lora-Bold.ttf': [2] },
    Literata: { 'literata_14.cpfont': cpfont(2), 'literata_12.cpfont': cpfont(3) },
  })
})

it('does not put fonts without a usable name together', async () => {
  saved = { CustomFont: { 'CustomFont-Bold.ttf': [1] } }
  render(<ReaderFonts />)
  await share(['a', '....ttf', [2]])
  expect(saved.CustomFont).toEqual({ 'CustomFont-Regular.ttf': [2] })
})

it('keeps fonts without Latin letters in their name apart, also with a character the phone leaves out', async () => {
  render(<ReaderFonts />)
  await share(['a', '明:朝_12.cpfont', cpfont(1)], ['b', '黒体_12.cpfont', cpfont(2)])
  expect(shared.map(([id]) => id)).toEqual(['b'])
  notify.mockClear()
  fireEvent.change(document.querySelector('input[type=file]'), { target: { files: ['宋体 A_12.cpfont', '黒体 A_12.cpfont', '宋体-Bold.ttf', '黒体-Bold.ttf'].map(name => new File([new Uint8Array(cpfont(3))], name)) } })
  await waitFor(() => expect(notify).toHaveBeenCalledTimes(2))
  expect(saved).toEqual({ 明朝: { '明朝_12.cpfont': cpfont(1) }, '宋体 A': { '宋体 A_12.cpfont': cpfont(3) }, '黒体 A': { '黒体 A_12.cpfont': cpfont(3) }, 宋体: { '宋体-Bold.ttf': cpfont(3) }, 黒体: { '黒体-Bold.ttf': cpfont(3) } })
})

it('finds a font again whose long name does not fit in a file name', async () => {
  const family = '明'.repeat(83)
  render(<ReaderFonts />)
  await share(['a', family + '.ttf', [1]])
  const [[name, files]] = Object.entries(saved)
  expect(name).toBe('明'.repeat(60))
  expect(new TextEncoder().encode(Object.keys(files)[0]).length).toBeLessThan(255)
  await share(['b', family + '-Bold.ttf', [2]])
  expect(saved).toEqual({ [name]: { [name + '-Regular.ttf']: [1], [name + '-Bold.ttf']: [2] } })
})

it('keeps the style it has when a shared file is not a font, and says why', async () => {
  saved = { Lora: { 'Lora-Regular.ttf': [1] } }
  render(<ReaderFonts />)
  await share(['a', 'Lora-Regular.ttf', [0]])
  expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ error: true, detail: expect.stringContaining('Lora-Regular.ttf is not a font that a book can use.') }))
  expect(saved).toEqual({ Lora: { 'Lora-Regular.ttf': [1] } })
  expect(shared).toHaveLength(1)
})

it('holds back the other font buttons while shared files are saved', async () => {
  saved = { Lora: { 'Lora-Regular.ttf': [1] } }
  shared = [['b', 'Lora-Bold.ttf', [2]]]
  const mocked = invoke.getMockImplementation()
  let go
  invoke.mockImplementation(async (command, ...rest) => {
    if (command === 'save_font_file') await new Promise(resolve => { go = resolve })
    return mocked(command, ...rest)
  })
  render(<ReaderFonts />)
  const remove = await screen.findByRole('button', { name: 'Remove Lora from this phone' })
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
  await waitFor(() => expect(go).toBeTruthy())
  expect(remove.disabled).toBe(true)
  go()
  await waitFor(() => expect(remove.disabled).toBe(false))
})

const send = async device => {
  const uploads = []
  http.mockImplementation(async (url, options) => {
    if (options.body instanceof FormData) uploads.push([new URL(url).pathname, options.body.get('file').name])
    return { ok: true, json: async () => ({ families: [] }) }
  })
  render(<ReaderFonts base="http://reader" device={device} />)
  notify.mockClear()
  fireEvent.click(await screen.findByRole('button', { name: 'Send' }))
  await waitFor(() => expect(notify).toHaveBeenCalled())
  return uploads
}

it('sends TrueType fonts as they are, also without a regular style', async () => {
  saved = { Lora: { 'Lora-Bold.ttf': [1] } }
  expect(await send('M5PaperS3')).toEqual([['/upload', 'Lora-Bold.ttf']])
})

it('sends .cpfont files as they are to a reader that needs them', async () => {
  saved = { Lora: { 'Lora_12.CPFONT': cpfont(1) } }
  expect(await send('X4')).toEqual([['/api/fonts/upload', 'Lora_12.CPFONT']])
})

it('does not convert bold text to a regular style', async () => {
  saved = { Lora: { 'Lora-Bold.ttf': [1] } }
  expect(await send('X4')).toEqual([])
  expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ error: true, detail: expect.stringContaining('regular style') }))
})

it('converts a whole family and sends the result', async () => {
  saved = { Lora: { 'Lora-Regular.ttf': [1], 'Lora-Bold.ttf': [2] } }
  vi.stubGlobal('Worker', class {
    terminate() {}
    postMessage({ family, styles }) {
      expect([family, [...styles.regular], [...styles.bold]]).toEqual(['Lora', [1], [2]])
      queueMicrotask(() => this.onmessage({ data: { files: [{ name: 'Lora_12.cpfont', data: new Uint8Array(cpfont(1)) }] } }))
    }
  })
  expect(await send('X4')).toEqual([['/api/fonts/upload', 'Lora_12.cpfont']])
  vi.unstubAllGlobals()
})

it.each([['Literata', 'Literata-Regular.ttf', 'CrossPoint'], ['Lora', 'Lora_12.cpfont', 'Google']])('keeps a saved %s (%s) when the same name is picked from the %s fonts', async (family, name, list) => {
  saved = { [family]: { [name]: [1] } }
  const requests = []
  http.mockImplementation(async url => {
    requests.push(url)
    return { ok: true, json: async () => /fontsource/.test(url)
      ? [{ family: 'Lora', weights: [400], styles: ['normal'], category: 'serif' }]
      : { baseUrl: 'http://fonts/', families: [{ name: 'Literata', description: '', files: [{ name: 'Literata_12.cpfont', size: 7 }] }] } }
  })
  render(<ReaderFonts />)
  notify.mockClear()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: family } })
  const button = await screen.findByRole('button', { name: 'Get' })
  requests.length = 0
  fireEvent.click(button)
  await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ error: true, detail: expect.stringContaining('Remove it there first') })))
  expect(saved).toEqual({ [family]: { [name]: [1] } })
  expect(requests).toEqual([])
})

it.each([true, false])('saves and sends a shared font with one tap when a reader is connected (sent: %s)', async (sent) => {
  const uploads = []
  http.mockImplementation(async (url, options) => {
    if (options.body instanceof FormData) uploads.push(options.body.get('file').name)
    return { ok: sent || !options.body, json: async () => ({ families: [] }), text: async () => 'Reader storage full' }
  })
  shared = [['a', 'Lora-Regular.ttf', [1]], ['b', 'Lora-Bold.ttf', [2]]]
  render(<ReaderFonts base="http://reader" device="M5PaperS3" />)
  fireEvent.click((await screen.findAllByRole('button', { name: 'Send' }))[0])
  await waitFor(() => expect(notify).toHaveBeenLastCalledWith(expect.objectContaining(sent ? { title: 'Sent Lora' } : { error: true, title: "Couldn't send Lora" })))
  expect(uploads).toEqual(sent ? ['Lora-Regular.ttf', 'Lora-Bold.ttf'] : ['Lora-Regular.ttf'])
  expect(saved).toEqual({ Lora: { 'Lora-Regular.ttf': [1], 'Lora-Bold.ttf': [2] } })
  await waitFor(() => expect(shared).toEqual([]))
})

// installed: the families that the reader has, in these sizes (0: TrueType).
const shareToReader = async (installed, sizes, device, ...files) => {
  const uploads = []
  http.mockImplementation(async (url, options) => {
    if (options?.body instanceof FormData) uploads.push(options.body.get('file').name)
    return { ok: true, json: async () => /\/api\/fonts$/.test(url) ? { families: installed.map(name => ({ name, sizes, styles: [] })) } : [] }
  })
  shared = files
  render(<ReaderFonts base="http://reader" device={device} />)
  if (installed.length) await screen.findByText(/on your reader/)
  notify.mockClear()
  fireEvent.click((await screen.findAllByRole('button', { name: 'Send' }))[0])
  await waitFor(() => expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: expect.stringMatching(/^(Sent|Couldn)/) })))
  return uploads
}

it.each([[['Lora'], [0], ['Lora-Bold.ttf']], [['Lora'], [12], ['Lora-Regular.ttf', 'Lora-Bold.ttf']], [[], [], ['Lora-Regular.ttf', 'Lora-Bold.ttf']], [['lora'], [0], ['Lora-Bold.ttf']]])('sends the other styles only to a reader without the family in TrueType (on the reader: %s, sizes %s)', async (installed, sizes, sent) => {
  saved = { Lora: { 'Lora-Regular.ttf': [1] } }
  expect(await shareToReader(installed, sizes, 'M5PaperS3', ['b', 'Lora-Bold.ttf', [2]])).toEqual(sent)
  expect(Object.keys(saved.Lora)).toEqual(['Lora-Regular.ttf', 'Lora-Bold.ttf'])
})

it.each([
  [{ 'Lora-Regular.ttf': [1] }, 'X4', 'Lora_12.cpfont', cpfont(1)],
  [{ 'Lora_12.cpfont': cpfont(1) }, 'M5PaperS3', 'Lora-Regular.ttf', [1]],
])('sends a font without saving it when this phone has the family in the other format (%o)', async (files, device, name, data) => {
  saved = { Lora: { ...files } }
  expect(await shareToReader([], [], device, ['a', name, data])).toEqual([name])
  expect(saved).toEqual({ Lora: files })
  await waitFor(() => expect(shared).toEqual([]))
})

it('sends all sizes of a family, however each name is spelled', async () => {
  const files = [['a', 'Literata_12.cpfont', cpfont(1)], ['b', 'literata_14.cpfont', cpfont(2)]], sent = files.map(([, name]) => name)
  saved = { Literata: { 'Literata-Regular.ttf': [1] } }
  expect(await shareToReader([], [], 'X4', ...files)).toEqual(sent)
  cleanup()
  saved = { Literata: { 'Literata_10.cpfont': cpfont(3) } }
  expect(await shareToReader(['Literata'], [0, 12], 'X4', ...files)).toEqual(sent)
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Saved Literata' }))
  expect(Object.keys(saved.Literata)).toEqual(['Literata_10.cpfont', ...sent])
})

it.each([['has the family', { families: [{ name: 'Lora', sizes: [0], styles: [] }] }], ['cannot say', null]])("does not replace the reader's own styles when its list comes late and it %s", async (_, answer) => {
  saved = { Lora: { 'Lora-Regular.ttf': [1] } }
  shared = [['b', 'Lora-Bold.ttf', [2]]]
  const uploads = []
  let list, lists = 0
  http.mockImplementation(async (url, options) => {
    if (options?.body instanceof FormData) uploads.push(options.body.get('file').name)
    if (/\/api\/fonts$/.test(url) && ++lists < 3) await new Promise(resolve => { const before = list; list = () => { before?.(); resolve() } })
    return { ok: !/\/api\/fonts$/.test(url) || !!answer, json: async () => answer ?? [] }
  })
  render(<ReaderFonts base="http://reader" device="M5PaperS3" />)
  notify.mockClear()
  fireEvent.click((await screen.findAllByRole('button', { name: 'Send' }))[0])
  await waitFor(() => expect(lists).toBe(2))
  expect(uploads).toEqual([])
  list()
  await waitFor(() => expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Sent Lora' })))
  expect(uploads).toEqual(['Lora-Bold.ttf'])
})

it('keeps fonts without Latin letters apart on the reader too', async () => {
  const names = []
  for (const family of ['明朝', '黒体', 'Lora']) {
    saved = { [family]: { [family + '-Regular.ttf']: [1] } }
    names.push(...(await send('M5PaperS3')).map(([, name]) => name))
    cleanup()
  }
  expect(names[0]).toMatch(/^CustomFont-[0-9a-f]+-Regular\.ttf$/)
  expect(names[1]).toMatch(/^CustomFont-[0-9a-f]+-Regular\.ttf$/)
  expect(names[0]).not.toBe(names[1])
  expect(names[2]).toBe('Lora-Regular.ttf')
})

it('knows a saved Google font however its name is spelled', async () => {
  saved = { lora: { 'lora-Regular.ttf': [1] } }
  http.mockImplementation(async url => ({ ok: true, json: async () => /fontsource/.test(url) ? [{ family: 'Lora', weights: [400], styles: ['normal'], category: 'serif' }] : { families: [] } }))
  render(<ReaderFonts />)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Lora' } })
  expect(await screen.findByRole('button', { name: 'Saved' })).toBeTruthy()
})

it('keeps the last of two saves of a family that overlap', async () => {
  saved = { Lora: { 'Lora-Regular.ttf': [1] } }
  await Promise.all(['otf', 'ttf'].map((type, i) => saveFont('Lora', [{ name: 'Lora-Regular.' + type, data: new Uint8Array([i + 2]) }])))
  expect(saved).toEqual({ Lora: { 'Lora-Regular.ttf': [3] } })
})

it('removes a font after a save that is still going on, not halfway through it', async () => {
  const files = ['Regular', 'Bold'].map(style => ({ name: `Lora-${style}.ttf`, data: new Uint8Array([1]) }))
  await Promise.all([saveFont('Lora', files), forgetFont('Lora')])
  expect(saved).toEqual({})
})

const pick = async names => {
  render(<ReaderFonts />)
  notify.mockClear()
  fireEvent.change(document.querySelector('input[type=file]'), { target: { files: names.map((name, i) => new File([String(i)], name)) } })
  await waitFor(() => expect(notify).toHaveBeenCalled())
  return Object.fromEntries(Object.entries(saved).map(([family, files]) => [family, Object.entries(files).map(([name, [byte]]) => name + ' ' + (byte - 48))]))
}

it('keeps picked families apart, and picks regular and bold out of all the weights', async () => {
  expect(await pick(['Inter-Black.ttf', 'Inter-Bold.ttf', 'Lora-Regular.ttf', 'Inter-Light.ttf', 'Inter-Regular.ttf', 'Inter-SemiBold.ttf', 'Inter-LightItalic.ttf'])).toEqual({
    Inter: ['Inter-Bold.ttf 1', 'Inter-Regular.ttf 4'], Lora: ['Lora-Regular.ttf 2'],
  })
})

it('keeps picked styles together, however the family name is spelled', async () => {
  saved = { Lora: { 'Lora-Italic.ttf': [48] } }
  expect(await pick(['lora-Bold.ttf', 'LORA-Regular.ttf', 'inter-Regular.ttf', 'Inter-Light.ttf'])).toEqual({
    Lora: ['Lora-Italic.ttf 0', 'Lora-Bold.ttf 0', 'Lora-Regular.ttf 1'], inter: ['inter-Regular.ttf 2'],
  })
})

it('keeps a light weight when only the bold of its family is picked with it, and names it first', async () => {
  expect(Object.entries(await pick(['Inter-Bold.ttf', 'Inter-Light.ttf']))).toEqual([['Inter-Light', ['Inter-Light-Regular.ttf 1']], ['Inter', ['Inter-Bold.ttf 0']]])
})

it('keeps families whose name ends like a weight, and reads the list of saved fonts once for all files', async () => {
  const names = ['Archivo-Regular.ttf', 'ArchivoBlack-Regular.ttf', 'Jost-Regular.ttf', 'Jost Black.ttf', 'Moon.ttf', 'Moonlight.ttf']
  await pick(names)
  expect(Object.keys(saved)).toEqual(['Archivo', 'ArchivoBlack', 'Jost', 'JostBlack', 'Moon', 'Moonlight'])
  const lists = () => invoke.mock.calls.filter(([command]) => command === 'list_saved_fonts').length
  invoke.mockClear()
  await saveFontFiles([new File(['1'], 'Inter-Regular.ttf')])
  const one = lists()
  invoke.mockClear()
  await saveFontFiles(['Regular', 'Bold', 'Light', 'Medium', 'Italic'].map(style => new File(['1'], `Inter-${style}.ttf`)))
  expect(lists()).toBe(one)
})

it('keeps a light weight picked with a font called "undefined"', async () => {
  expect(Object.keys(await pick(['Inter-Light.ttf', 'undefined.ttf']))).toEqual(['Inter-Light', 'undefined'])
})

it('keeps a light weight whose name is too long to end with it', async () => {
  expect(await pick(['明'.repeat(60) + '-Light.ttf'])).toEqual({ ['明'.repeat(60)]: [`${'明'.repeat(60)}-Regular.ttf 0`] })
})

it('saves fonts with the names of JavaScript properties', async () => {
  expect(Object.keys(await pick(['constructor.ttf', 'toString-Bold.ttf']))).toEqual(['constructor', 'toString'])
})

it('keeps a weight picked with only the italic of its family', async () => {
  expect(Object.keys(await pick(['Inter-Italic.ttf', 'Inter-Light.ttf']))).toEqual(['Inter-Light', 'Inter'])
})

it('saves a single weight as a family of its own', async () => {
  saved = { Inter: { 'Inter-Regular.ttf': [48] } }
  expect(await pick(['Inter-Light.ttf'])).toEqual({ Inter: ['Inter-Regular.ttf 0'], 'Inter-Light': ['Inter-Light-Regular.ttf 0'] })
})

it('adds font files in the settings and deletes a family after asking', async () => {
  render(<ManageFonts />)
  await screen.findByText('No fonts yet')
  const pick = (...files) => fireEvent.change(screen.getByLabelText('Choose font files'), { target: { files: files.map(([name, ...data]) => new File([new Uint8Array(data)], name)) } })
  pick(['Lora-Regular.ttf', 1], ['Lora-Bold.ttf', 2], ['Inter-Regular.ttf', 3])
  expect(screen.getByRole('status').textContent).toBe('Adding…')
  await screen.findByText('Lora')
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe(''))
  expect(screen.getByText('TrueType · 2 styles')).toBeTruthy()
  // A file that is no font, and one that only e-readers can use, change nothing.
  for (const [name, detail] of [['Lora-Regular.ttf', 'Lora-Regular.ttf is not a font that a book can use.'], ['Lora_12.cpfont', 'Choose .ttf or .otf files.']]) {
    pick([name, 0])
    await waitFor(() => expect(notify).toHaveBeenLastCalledWith({ error: true, title: "Couldn't add those fonts", detail }))
    await screen.findByRole('button', { name: 'Add font files' })
  }
  expect(saved.Lora).toEqual({ 'Lora-Regular.ttf': [1], 'Lora-Bold.ttf': [2] })

  fireEvent.click(screen.getByRole('button', { name: 'Delete Lora' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
  expect(Object.keys(saved)).toEqual(['Lora', 'Inter'])
  fireEvent.click(screen.getByRole('button', { name: 'Delete Lora' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(screen.queryByText('Lora')).toBeNull())
  expect(saved).toEqual({ Inter: { 'Inter-Regular.ttf': [3] } })
})

it('says so in the settings when the fonts cannot be listed', async () => {
  invoke.mockRejectedValue('Storage is not available')
  render(<ManageFonts />)
  expect((await screen.findByRole('alert')).textContent).toContain('Storage is not available')
})

it("adds an Android phone's own fonts", async () => {
  system = { 'Roboto-Regular.ttf': [1], 'SourceSansPro-Bold.ttf': [2], 'SourceSansPro-Regular.ttf': [3], 'SourceSansPro-SemiBold.ttf': [4], 'SourceSansPro-SemiBoldItalic.ttf': [5] }
  saved = { roboto: { 'roboto-Regular.ttf': [9] } }
  render(<ManageFonts />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add SourceSansPro' }))
  expect((await screen.findByRole('button', { name: 'Added SourceSansPro' })).disabled).toBe(true)
  expect(saved.SourceSansPro).toEqual({ 'SourceSansPro-Regular.ttf': [3], 'SourceSansPro-Bold.ttf': [2] })
  expect(screen.getAllByRole('button', { name: /^Added? / }).map(button => button.getAttribute('aria-label'))).toEqual(['Added Roboto', 'Added SourceSansPro'])
  fireEvent.click(screen.getByRole('button', { name: 'Delete SourceSansPro' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
  await screen.findByRole('button', { name: 'Add SourceSansPro' })
})

it("doesn't show a font of the phone as added when only e-readers can use the saved one", async () => {
  system = { 'Roboto-Regular.ttf': [1] }
  saved = { Roboto: { 'Roboto_12.cpfont': cpfont() } }
  render(<ManageFonts />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add Roboto' }))
  await waitFor(() => expect(notify).toHaveBeenLastCalledWith({ error: true, title: "Couldn't add those fonts", detail: 'Roboto is already on this phone as .cpfont. Remove it there first.' }))
  expect(Object.keys(saved.Roboto)).toEqual(['Roboto_12.cpfont'])
})

// A font with only a table of names: [id, language, text].
const nameTable = (...names) => {
  const texts = names.map(([, , text]) => [...text].flatMap(c => [c.charCodeAt(0) >> 8, c.charCodeAt(0) & 255]))
  const two = n => [n >> 8, n & 255]
  let at = 0
  const records = names.flatMap(([id, language], i) => [3, 1, language, id, texts[i].length, (at += texts[i].length) - texts[i].length].flatMap(two))
  return [0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...[...'name'].map(c => c.charCodeAt(0)), 0, 0, 0, 0, 0, 0, 0, 28, 0, 0, 0, 0, 0, 0, ...two(names.length), ...two(6 + records.length), ...records, ...texts.flat()]
}
const namedFont = (file, ...names) => new File([new Uint8Array([1, ...nameTable(...names).slice(1)])], file)

it('saves fonts under the name they have inside', async () => {
  const en = 0x409
  await saveFontFiles([
    namedFont('a.ttf', [1, en, 'Inter'], [2, en, 'Regular']),
    namedFont('b.ttf', [1, en, 'Inter'], [2, en, 'Bold Italic']),
    namedFont('Inter Light.ttf', [1, en, 'Inter Light'], [2, en, 'Regular'], [16, en, 'Inter'], [17, en, 'Light']),
    namedFont('Archivo Black.ttf', [1, en, 'Archivo Black'], [2, en, 'Regular']),
    namedFont('UDDigiKyokashoN-R-01.ttf', [1, en, 'UD Digi Kyokasho N-R'], [1, 0x411, 'UD デジタル 教科書体 N-R'], [2, en, 'Regular'], [2, 0x411, '標準']),
    namedFont('UDDigiKyokashoN-B-01.ttf', [1, en, 'UD Digi Kyokasho N-B'], [1, 0x411, 'UD デジタル 教科書体 N-B'], [2, en, 'Bold']),
  ])
  expect(Object.fromEntries(Object.entries(saved).map(([family, files]) => [family, Object.keys(files)]))).toEqual({
    Inter: ['Inter-Regular.ttf', 'Inter-BoldItalic.ttf'],
    ArchivoBlack: ['ArchivoBlack-Regular.ttf'],
    'UD デジタル 教科書体 N': ['UD デジタル 教科書体 N-Regular.ttf', 'UD デジタル 教科書体 N-Bold.ttf'],
  })
})

it('goes by the file names when a family was saved under them, or when the names inside are of no use', async () => {
  const regular = [[1, 0x409, 'Real Name'], [2, 0x409, 'Regular']]
  saved = { Mine: { 'Mine-Regular.ttf': [1] } }
  await saveFontFiles([namedFont('Mine-Bold.ttf', ...regular)])
  expect(Object.keys(saved)).toEqual(['Mine'])
  expect(Object.keys(saved.Mine)).toEqual(['Mine-Regular.ttf', 'Mine-Bold.ttf'])
  await saveFontFiles([namedFont('Kit-Regular.ttf', ...regular), namedFont('Kit-Bold.ttf', ...regular)])
  expect(Object.keys(saved.Kit)).toEqual(['Kit-Regular.ttf', 'Kit-Bold.ttf'])
  // Only one of them has the Japanese name.
  await saveFontFiles([namedFont('Two-Regular.ttf', [1, 0x409, 'Two'], [1, 0x411, 'ツー'], [2, 0x409, 'Regular']), namedFont('Two-Bold.ttf', [1, 0x409, 'Two'], [2, 0x409, 'Bold'])])
  expect(Object.keys(saved.Two)).toEqual(['Two-Regular.ttf', 'Two-Bold.ttf'])
  await saveFontFiles([namedFont('Readable-Regular.ttf', [1, 0x409, '???'], [2, 0x409, 'Regular'])])
  expect(Object.keys(saved)).toEqual(['Mine', 'Kit', 'Two', 'Readable'])
})

it('sets books in a deleted font to the standard one, and leaves another choice alone', async () => {
  const remove = async family => {
    saved = { [family]: { [`${family}-Regular.ttf`]: [1] } }
    cleanup()
    render(<ManageFonts />)
    fireEvent.click(await screen.findByRole('button', { name: `Delete ${family}` }))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: `Delete ${family}` })).toBe(null))
  }
  localStorage.setItem(preferenceKey, JSON.stringify({ family: 'Bookerly', size: 24 }))
  await remove('Lora')
  expect(preferences()).toMatchObject({ family: 'Bookerly', size: 24 })
  await remove('Bookerly')
  expect(preferences()).toMatchObject({ family: 'Noto Serif', size: 24 })
  localStorage.removeItem(preferenceKey)
})
