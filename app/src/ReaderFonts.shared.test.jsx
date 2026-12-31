// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('./api.js', () => ({ isApp: true, http: vi.fn(), ipcBytes: async (blob) => new Uint8Array(await blob.arrayBuffer()) }))
vi.mock('./ui.jsx', async (original) => ({ ...(await original()), notify: vi.fn() }))
import { invoke } from '@tauri-apps/api/core'
import { http } from './api.js'
import { notify } from './ui.jsx'
import ReaderFonts from './ReaderFonts.jsx'

let shared, saved, full
afterEach(cleanup)
beforeEach(() => {
  shared = []
  saved = {}
  full = false
  invoke.mockImplementation(async (command, args, options) => {
    if (command === 'list_imports') return shared.map(([id, name]) => ({ id, name }))
    if (command === 'read_import') return shared.find(([id]) => id === args.id)[2]
    if (command === 'remove_import') shared = shared.filter(([id]) => id !== args.id)
    if (command === 'list_saved_fonts') return Object.entries(saved).map(([family, files]) => ({ family, files: Object.keys(files) }))
    if (command === 'read_font_file') return saved[args.family][args.name]
    if (command === 'delete_saved_font') {
      if (args.name) delete saved[args.family][args.name]
      else delete saved[args.family]
    }
    if (command === 'save_font_file') {
      if (full) throw new Error('Storage full')
      const { 'x-family': family, 'x-name': name } = options.headers
      ;(saved[family] ??= {})[name] = [...args]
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
  full = false
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
  await waitFor(() => expect(shared).toEqual([]))
  expect(saved.Bookerly).toEqual({ 'Bookerly-Regular.ttf': [1], 'Bookerly-Italic.ttf': [2], 'Bookerly-Bold.ttf': [3] })
})

const cpfont = (...rest) => [...new TextEncoder().encode('CPFONT'), ...rest]
async function share(...files) {
  shared = files
  window.dispatchEvent(new Event('crosspoint-imports-changed'))
  notify.mockClear()
  await screen.findByText(files[0][1])
  fireEvent.click(await waitFor(() => {
    const button = screen.getByRole('button', { name: 'Save' })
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

it('does not put fonts without a usable name together', async () => {
  saved = { CustomFont: { 'CustomFont-Bold.ttf': [1] } }
  render(<ReaderFonts />)
  await share(['a', '明朝.ttf', [2]])
  expect(saved.CustomFont).toEqual({ 'CustomFont-Regular.ttf': [2] })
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
