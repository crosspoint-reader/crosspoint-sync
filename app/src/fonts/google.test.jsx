// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { groupFontEntries, localFamily, localFontIdentity, pickFaces, trueTypeFiles } from './google.js'
import { loadsTrueType } from '../ReaderFonts.jsx'
import { emptyCpfont } from './cpfont.testing.js'

const file = (name, bytes = [0, 1, 0, 0]) => ({ name, arrayBuffer: async () => new Uint8Array(bytes).buffer })

describe('fonts', () => {
  it('picks the four reader styles from available weights', () => {
    expect(pickFaces({ weights: [400, 500, 700], styles: ['italic', 'normal'] })).toEqual({ regular: [0, 400], bold: [0, 700], italic: [1, 400], bolditalic: [1, 700] })
    expect(pickFaces({ weights: [300], styles: ['normal'] })).toEqual({ regular: [0, 300] })
  })
  it('groups picked files into one family', async () => {
    const { family, styles } = await localFamily([file('Lora-BoldItalic.ttf'), file('Lora-Regular.ttf'), file('Lora-Bold.ttf')])
    expect(family).toBe('Lora')
    expect(Object.keys(styles).sort()).toEqual(['bold', 'bolditalic', 'regular'])
  })
  it.each([
    ['Lora-Italic-VariableFont_wght.ttf', 'Lora', 'italic'], ['Lora[wght].ttf', 'Lora', 'regular'],
    ['Inter-SemiBold.ttf', 'Inter-SemiBold', 'regular'], ['Inter-ExtraBoldItalic.otf', 'Inter-ExtraBold', 'italic'],
    ['Inter-LightItalic.ttf', 'Inter-Light', 'italic'], ['Avenir-Book.ttf', 'Avenir', 'regular'], ['Avenir-BookOblique.ttf', 'Avenir', 'italic'],
    ['Times New Roman.ttf', 'Times New Roman', 'regular'], ['Times New Roman Bold Italic.ttf', 'Times New Roman', 'bolditalic'], ['Palatino-Roman.ttf', 'Palatino', 'regular'],
    ['Century Schoolbook.ttf', 'Century Schoolbook', 'regular'], ['Inter-Bold.ttf', 'Inter', 'bold'], ['Inter-NormalItalic.ttf', 'Inter', 'italic'],
  ])('reads the family and style of %s', (name, family, style) => {
    expect(localFontIdentity(name)).toEqual({ family, style })
  })
  it('names TrueType uploads and keeps OpenType extensions', () => {
    const otto = new Uint8Array([79, 84, 84, 79])
    expect(trueTypeFiles('Lora', { regular: new Uint8Array(4), italic: otto }).map((f) => f.name)).toEqual(['Lora-Regular.ttf', 'Lora-Italic.otf'])
  })
  it('defaults to TrueType only on ESP32-S3 readers', () => {
    expect([loadsTrueType('X4'), loadsTrueType('X3'), loadsTrueType(undefined), loadsTrueType('M5PaperS3')]).toEqual([false, false, false, true])
  })
})

it('lets you get fonts before a reader connects', async () => {
  const { render, screen } = await import('@testing-library/react')
  const { default: ReaderFonts } = await import('../ReaderFonts.jsx')
  render(<ReaderFonts />)
  expect(screen.getByLabelText('Search fonts')).toBeTruthy()
  expect(screen.getByText(/get fonts now and send them later/)).toBeTruthy()
})

it('turns saved TrueType files back into styles for conversion', async () => {
  const { savedStyle, trueTypeFiles } = await import('./google.js')
  const styles = ['regular', 'bold', 'italic', 'bolditalic']
  // "Inter-Semi" is what older versions made of Inter-SemiBold.ttf.
  for (const family of ['Lora', 'Inter-Semi', 'Lora-SemiBold'])
    expect(trueTypeFiles(family, Object.fromEntries(styles.map((style) => [style, new Uint8Array(4)]))).map((f) => savedStyle(f.name))).toEqual(styles)
})

it('knows a variable font with all weights', async () => {
  const { hasWeights } = await import('./google.js')
  // A font whose only table lists these axes.
  const font = (...axes) => {
    const data = new Uint8Array(3 + 44 + axes.length * 20).subarray(3), view = new DataView(data.buffer, 3)
    const text = (at, tag) => data.set(new TextEncoder().encode(tag), at)
    view.setUint16(4, 1)
    text(12, 'fvar')
    view.setUint32(20, 28)
    ;[16, 0, axes.length, 20].forEach((n, i) => view.setUint16(32 + i * 2, n))
    axes.forEach((tag, i) => text(44 + i * 20, tag))
    return data
  }
  expect([font('opsz', 'wght'), font('opsz'), font(), new Uint8Array(12), new Uint8Array(3), new TextEncoder().encode('OTTO'.repeat(9))].map(hasWeights)).toEqual([true, false, false, false, false, false])
})

it('groups picked .cpfont files by family and rejects other files', async () => {
  const { cpfontFamilies } = await import('./saved.js')
  const cp = (name, bytes = emptyCpfont) => file(name, bytes)
  const families = await cpfontFamilies([cp('Literata_12.cpfont'), cp('Literata_14.cpfont'), cp('Bitter_12.cpfont'), cp('bitter_14.CPFONT')])
  expect(Object.fromEntries(Object.entries(families).map(([f, files]) => [f, files.map((x) => x.name)]))).toEqual({ Literata: ['Literata_12.cpfont', 'Literata_14.cpfont'], Bitter: ['Bitter_12.cpfont', 'bitter_14.cpfont'] })
  await expect(cpfontFamilies([file('Fake_12.cpfont')])).rejects.toThrow("isn't a complete .cpfont file")
  // Cut off after the first letters, and with a letter whose picture is missing.
  const cut = [...emptyCpfont, ...Array(16).fill(0)]
  cut[32 + 8] = 1
  cut[64 + 8] = 1
  await cpfontFamilies([cp('Whole_12.cpfont', [...cut, 0])])
  for (const bytes of [cut, emptyCpfont.slice(0, 40), emptyCpfont.slice(0, 6)]) await expect(cpfontFamilies([cp('Cut_12.cpfont', bytes)])).rejects.toThrow('complete')
})

it('groups available faces and sizes without consuming duplicate styles or other families',()=>{
 const entries=[{id:'r',name:'Reader-Regular.ttf'},{id:'b',name:'Reader-Bold.ttf'},{id:'dup',name:'Reader-Regular.ttf'},{id:'other',name:'Other-Regular.ttf'},{id:'cpf',name:'Reader_12.cpfont'}]
 expect(groupFontEntries(entries[0],entries).map(e=>e.id)).toEqual(['r','b'])
 expect(groupFontEntries(entries[2],entries).map(e=>e.id)).toEqual(['dup','b'])
 const kindle=[{id:'r',name:'Bookerly-Regular.ttf'},{id:'i',name:'Bookerly-RegularItalic.ttf'}]
 expect(groupFontEntries(kindle[1],kindle).map(e=>e.id)).toEqual(['i','r'])
})
