// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { crossPaperCredit } from './crossPaperAttribution.js'
import { clippingMarkdown, renderCard, shareText } from './shareCard.js'
import parseTweet from 'twitter-text/dist/parseTweet.js'

describe('CrossPaper clipping credit', () => {
  const article = { kind: 'article', title: 'Harbour watch', feed: 'Harbour Journal' }
  const kagi = { kind: 'kagi', title: 'Morning briefing', feed: 'Kagi News', category: 'Technology' }

  it('credits the article and its feed', () => {
    expect(crossPaperCredit(article)).toBe('Harbour watch — Harbour Journal · via CrossPaper')
  })

  it('credits Kagi News and its category', () => {
    expect(crossPaperCredit(kagi)).toBe('Morning briefing — Kagi News · Technology · via CrossPaper')
  })

  it('adds source to shared text while preserving ordinary book text exactly', () => {
    const meta = { quote: 'A passage', title: 'CrossPaper Dec 1 2026', author: 'CrossPoint' }
    expect(shareText({ ...meta, source: article })).toContain('Harbour watch — Harbour Journal · via CrossPaper')
    expect(shareText(meta)).toBe('“A passage”\n— CrossPaper Dec 1 2026, CrossPoint')
  })

  it('puts an included note before attribution in text and Markdown', () => {
    const meta = { quote: 'A passage', title: 'CrossPaper Dec 1 2026', author: 'CrossPoint', source: article, note: 'My note' }
    expect(shareText(meta)).toBe('“A passage”\n\nMy note\n— Harbour watch — Harbour Journal · via CrossPaper')
    expect(clippingMarkdown(meta)).toBe('> A passage\n\nMy note\n\n— Harbour watch — Harbour Journal · via CrossPaper')
  })

  it('keeps the passage in short platform drafts when a long optional note is included', () => {
    const meta = { quote: 'A passage', title: 'The Book', note: 'N'.repeat(400) }
    const bluesky = clippingMarkdown(meta, 300, 'bluesky')
    const x = clippingMarkdown(meta, 280, 'x')
    expect(bluesky).toContain('> A passage\n\n')
    expect(bluesky).toContain('\n\n— The Book')
    expect(x).toContain('> A passage\n\n')
    expect(x).toContain('\n\n— The Book')
    expect(Array.from(new Intl.Segmenter().segment(bluesky)).length).toBeLessThanOrEqual(300)
    expect(parseTweet(x).weightedLength).toBeLessThanOrEqual(280)
  })

  it('keeps an X draft within its weighted limit when almost no note room remains', () => {
    const draft = clippingMarkdown({ quote: 'Q'.repeat(269), title: 'B', note: 'abc' }, 280, 'x')
    expect(parseTweet(draft).weightedLength).toBeLessThanOrEqual(280)
  })

  it('keeps an included note in long-quote platform drafts', () => {
    const meta = { quote: 'Q'.repeat(500), title: 'The Book', note: 'Remember this' }
    const bluesky = clippingMarkdown(meta, 300, 'bluesky')
    const x = clippingMarkdown(meta, 280, 'x')
    for (const draft of [bluesky, x]) {
      expect(draft).toContain('> Q')
      expect(draft).toContain('\n\nRemember this\n\n— The Book')
    }
    expect(Array.from(new Intl.Segmenter().segment(bluesky)).length).toBeLessThanOrEqual(300)
    expect(parseTweet(x).weightedLength).toBeLessThanOrEqual(280)
  })

  it('keeps a short passage when long credit leaves room for a note excerpt', () => {
    const meta = { quote: 'A passage', title: 'T'.repeat(220), note: 'N'.repeat(400) }
    const bluesky = clippingMarkdown(meta, 300, 'bluesky')
    const x = clippingMarkdown(meta, 280, 'x')
    for (const draft of [bluesky, x]) {
      expect(draft).toContain('> A passage')
      expect(draft).toContain('\n\nN')
    }
    expect(Array.from(new Intl.Segmenter().segment(bluesky)).length).toBeLessThanOrEqual(300)
    expect(parseTweet(x).weightedLength).toBeLessThanOrEqual(280)
  })

  it('fits a single over-width note token inside a share image', async () => {
    const drawn = []
    const ctx = {
      fillRect() {}, save() {}, translate() {}, rotate() {}, restore() {}, beginPath() {},
      roundRect() {}, moveTo() {}, lineTo() {}, arcTo() {}, stroke() {}, setLineDash() {}, fill() {}, clip() {}, drawImage() {},
      fillText(text) { drawn.push(text) },
      measureText(text) { return { width: text.length * 12 } },
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(new Blob()))
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('No logo in test')))
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load: async () => [] } })
    try {
      await renderCard({ quote: 'A passage', title: 'The Book', note: 'W'.repeat(1000) })
      const note = drawn.filter((line) => line.startsWith('W'))
      expect(note).toHaveLength(4)
      for (const line of note) expect(ctx.measureText(line).width).toBeLessThanOrEqual(856)
      expect(note.at(-1)).toContain('…')
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    }
  })

  it('breaks a quote and title without spaces inside a share image', async () => {
    const drawn = []
    const ctx = new Proxy({}, { get: (_, key) => key === 'measureText' ? (text) => ({ width: text.length * 30 }) : (text) => { if (key === 'fillText') drawn.push(text) }, set: () => true })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(new Blob()))
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('No logo in test')))
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load: async () => [] } })
    try {
      const quote = '海辺の灯台に住んでいた人々'.repeat(6)
      await renderCard({ quote, title: 'a_file_name_'.repeat(8) })
      expect(drawn.filter((line) => /^[\u3000-\u9fff]+$/.test(line)).join('')).toBe(quote)
      for (const line of drawn) expect(line.length * 30).toBeLessThanOrEqual(844)
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    }
  })

  it('loads the fonts for every script on a share image, not only the note', async () => {
    const asked = new Set()
    const ctx = new Proxy({}, { get: (_, key) => key === 'measureText' ? () => ({ width: 10 }) : () => {}, set: () => true })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(new Blob()))
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('No logo in test')))
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load: async (_, text = '') => { asked.add(text) } } })
    try {
      await renderCard({ quote: 'Все счастливые семьи', title: 'Anna Karenina', author: 'Лев Толстой', chapter: '第一章', note: 'First line' })
      for (const text of asked) for (const part of ['Все счастливые семьи', 'Anna Karenina', 'Лев Толстой', '第一章', 'First line']) expect(text).toContain(part)
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    }
  })

  it('keeps long sourced share text within the post limit and retains the marker', () => {
    const long = { kind: 'article', title: 'T'.repeat(300), feed: 'F'.repeat(200) }
    const text = shareText({ quote: 'A passage '.repeat(50), title: 'CrossPaper Dec 1 2026', author: 'CrossPoint', source: long }, 280)
    expect(text.length).toBeLessThanOrEqual(280)
    expect(text).toContain('via CrossPaper')
    expect(text).toContain('“')
  })

  it('prints Kagi News on a sourced share card', async () => {
    const drawn = []
    const ctx = {
      fillRect() {}, save() {}, translate() {}, rotate() {}, restore() {}, beginPath() {},
      roundRect() {}, moveTo() {}, lineTo() {}, arcTo() {}, stroke() {}, setLineDash() {}, fill() {}, clip() {}, drawImage() {},
      fillText(text) { drawn.push(text) },
      measureText(text) { return { width: text.length * 12 } },
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(new Blob()))
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('No logo in test')))
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load: async () => [] } })
    try {
      await renderCard({ quote: 'A substantial Kagi summary passage', title: 'CrossPaper Dec 1 2026',
        author: 'CrossPoint', chapter: 'Morning briefing', source: kagi, note: 'My note' })
      expect(drawn).toContain('via CrossPaper · Kagi News · Technology')
      expect(drawn.indexOf('NOTE')).toBeLessThan(drawn.indexOf('via CrossPaper · Kagi News · Technology'))
      expect(drawn.indexOf('My note')).toBeLessThan(drawn.indexOf('via CrossPaper · Kagi News · Technology'))
      expect(drawn).not.toContain('CrossPoint')
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    }
  })
})
