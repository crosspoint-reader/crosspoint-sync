// @vitest-environment jsdom
import { expect, it } from 'vitest'
import JSZip from 'jszip'
import { openEpub, percentageAt, sameChapter, spine } from './read.js'

const page = (text, html = '', body = '') => `<html xmlns="http://www.w3.org/1999/xhtml" ${html}><body ${body}><p>${text}</p></body></html>`
const zipped = (texts, ...attributes) => {
  const zip = new JSZip()
  zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>')
  zip.file('book.opf', `<package><manifest>${texts.map((_, i) => `<item id="c${i}" href="${i}.xhtml"/>`).join('')}</manifest><spine>${texts.map((_, i) => `<itemref idref="c${i}"/>`).join('')}</spine></package>`)
  texts.forEach((text, i) => zip.file(`${i}.xhtml`, page(text, ...attributes)))
  return zip
}
const opened = async zip => openEpub(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }))
const book = (...args) => opened(zipped(...args))

it('knows every setting that changes a chapter', async () => {
  const reads = run => {
    const keys = new Set()
    return Promise.resolve(run(new Proxy({ own: [] }, { get: (prefs, key) => { keys.add(key); return prefs[key] } }))).then(() => [...keys])
  }
  const zip = await book(['a</p><p style="margin-top: 1em; text-indent: 1em; letter-spacing: 1px">b'])
  const used = await reads(prefs => zip.chapter(0, prefs)), compared = await reads(prefs => sameChapter(prefs, prefs))
  expect(used).toEqual(['own', 'gap', 'continuous'])
  expect(compared).toEqual(expect.arrayContaining(used))
})

it('gives a place the percentage CrossPoint does: by chapter size, not chapter count', async () => {
  // Four short pages before the text: by count, the text would start at 40%.
  const texts = ['Cover', 'Title', 'Rights', 'Contents', ...Array(6).fill('x'.repeat(20000))]
  const { ends } = await book(texts)
  const sizes = texts.map((text) => page(text).length)
  const total = sizes.reduce((a, b) => a + b)
  const before = sizes.slice(0, 4).reduce((a, b) => a + b)
  expect(percentageAt(ends, 4, 0)).toBeCloseTo(before / total)
  expect(percentageAt(ends, 4, 0)).toBeLessThan(0.01)
  expect(percentageAt(ends, 4, 0.5)).toBeCloseTo((before + sizes[4] / 2) / total)
  expect(percentageAt(ends, 9, 1)).toBe(1)
  // And back: a percentage alone finds the same chapter.
  expect(spine({ percentage: percentageAt(ends, 4, 0.5) }, ends)).toBe(4)
  expect(spine({ percentage: 0 }, ends)).toBe(0)
  expect(spine({ percentage: 1 }, ends)).toBe(9)
  // The chapter named in the place wins over its percentage.
  expect(spine({ progress: '/body/DocFragment[6]/body/p[1]/text()[1].0', percentage: 0 }, ends)).toBe(5)
})

it('keeps the language of a chapter and of passages in it', async () => {
  const text = 'One <i xml:lang="fr">deux</i> <span lang="de">drei</span> <em xml:lang="es" lang="en">cuatro</em> <b lang="">five</b></p><p lang="it">sei'
    + '<img lang="pt" alt="sete" src="7.png"/><svg xmlns="http://www.w3.org/2000/svg"><text xml:lang="ja">hachi</text></svg>'
    + '<u lang=" nl ">negen</u> <s xml:lang="und" lang=" ">ten</s>'
  const languages = async (...attributes) => [...(await (await book([text], ...attributes)).chapter(0)).content.querySelectorAll('*')].map(el => el.getAttribute('lang'))
  expect(await languages()).toEqual([null, null, 'fr', 'de', 'es', null, 'it', 'pt', null, 'ja', 'nl', null])
  expect((await languages('lang="ja"'))[0]).toBe('ja')
  expect((await languages('xml:lang="ja"', 'lang="zh-Hant"'))[0]).toBe('zh-Hant')
})

it("makes a book's fixed text sizes follow the font size setting", async () => {
  const text = '<span style="font-size: 12pt">a</span><span style="font-size: 24px">b</span><span style="font-size: 1rem">c</span><span style="font-size: small">d</span><span style="font-size: 1.2em">e</span><span style="font-size: 6mm">f</span>'
  const { content } = await (await book([text])).chapter(0)
  expect([...content.querySelectorAll('span')].map((el) => el.style.fontSize)).toEqual([
    'calc(var(--size) * 1)', 'calc(var(--size) * 1.5)', 'calc(var(--size) * 1)', 'calc(var(--size) * 0.8125)', '1.2em', 'calc(var(--size) * 1.4173)',
  ])
})

it("lets spacing changed in this book replace the publisher's", async () => {
  const zip = await book(['</p><p style="margin-top: 1em; margin-bottom: 1em; margin-left: 2em; text-indent: 3em; letter-spacing: 1px">a'])
  const styles = async (own, gap) => {
    const { style } = (await zip.chapter(0, { own, gap })).content.querySelectorAll('p')[1]
    return [style.marginTop, style.marginBottom, style.marginLeft, style.textIndent, style.letterSpacing]
  }
  expect(await styles([], false)).toEqual(['1em', '1em', '2em', '3em', '1px'])
  expect(await styles(['gap'], true)).toEqual(['1em', '', '2em', '3em', '1px'])
  expect(await styles(['gap', 'indent', 'letter'], false)).toEqual(['', '', '2em', '', ''])
  const logical = await book(['</p><p style="margin-block-start: 1em; margin-block-end: 1em">a'])
  const { content } = await logical.chapter(0, { own: ['gap'], gap: false })
  expect(content.querySelectorAll('p')[1].style.cssText).toBe('')
})

it('makes a chapter again only for the settings that change it', () => {
  const prefs = { publisher: 'Off', own: ['gap'], gap: true, continuous: false, size: 20 }
  expect(sameChapter(prefs, { ...prefs, own: ['gap'], size: 22 })).toBe(true)
  for (const change of [{ publisher: 'All text' }, { own: ['gap', 'indent'] }, { gap: false }, { continuous: true }]) {
    expect(sameChapter(prefs, { ...prefs, ...change })).toBe(false)
  }
})

const svg = (parts) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 9 9">${parts}</svg>`

it('rebuilds a drawing without anything that runs or loads', async () => {
  const text = svg(`<script>alert(1)</script><animate attributeName="href" to="javascript:alert(1)"/>
    <path id="tab" class="fixed" onclick="alert(1)" d="M0 0h9" fill="url(https://a.example/f.svg#a)" stroke="url('#imageInk')" style="mask: url(https://a.example/m.svg)"/>
    <linearGradient id="imageInk"/><use href="https://a.example/u.svg#a"/><use xlink:href="#tab"/><image href="https://a.example/i.png"/>
    <a href="javascript:alert(1)"><text>Out</text></a><a xlink:href="1.xhtml"><text>In</text></a>`)
  const { content, links } = await (await book([text, 'Next'])).chapter(0)
  const drawing = content.querySelector('svg')
  expect(drawing.outerHTML).not.toMatch(/a\.example|alert|<script|<animate|onclick|class=/)
  const path = drawing.querySelector('path')
  expect(path.id).toMatch(/^epub-\d+-tab$/)
  expect(path.getAttribute('stroke')).toBe(`url(#${drawing.querySelector('linearGradient').id})`)
  expect([...drawing.querySelectorAll('use')].map((el) => el.getAttribute('href'))).toEqual([null, `#${path.id}`])
  expect([...drawing.querySelectorAll('a')].map((el) => el.textContent)).toEqual(['In'])
  expect(links).toMatchObject([{ index: 1 }])
})

it('keeps the words of a drawing as places in the book', async () => {
  const text = `Before${svg('<title>Chart</title><desc>Rain</desc><image id="scan" href="scan.png"/><g id="part"><path d="M0 0h9"/><text>High</text></g>')}After`
  const { content, nodes, illustrations, fragments } = await (await book([text])).chapter(0)
  expect(content.querySelector('svg').getAttribute('aria-label')).toBe('Chart')
  expect(fragments.get('part')).toBe(content.querySelector('g'))
  expect(fragments.get('scan')).toBe(content.querySelector('image'))
  expect([...illustrations.keys()]).toEqual(['/body/DocFragment[1]/body/p[1]/svg[1]'])
  expect(nodes.map((n) => [n.node.data, n.start, n.visible])).toEqual([['Before', 0, 0], ['High', 10, 10], ['After', 14, 14]])
})

it('keeps the direction of a label in a drawing', async () => {
  const { content } = await (await book([svg('<text direction="rtl" style="writing-mode: vertical-rl">Label</text>')])).chapter(0)
  const label = content.querySelector('text')
  expect([label.getAttribute('direction'), label.style.writingMode]).toEqual(['rtl', 'vertical-rl'])
})

it('gives a drawing sized in points a viewBox, so it shrinks with the page', async () => {
  const drawing = '<svg xmlns="http://www.w3.org/2000/svg" width="600pt" height="300pt"><path d="M0 0h9"/></svg>'
  const { content } = await (await book([drawing])).chapter(0)
  expect(content.querySelector('svg').getAttribute('viewBox')).toBe('0 0 800 400')
})

it('shows an SVG that only wraps a picture as that picture', async () => {
  const { content, illustrations } = await (await book([svg('<image xlink:href="cover.jpg"/>')])).chapter(0)
  expect(content.querySelector('svg')).toBeNull()
  expect(content.querySelectorAll('img')).toHaveLength(1)
  expect([...illustrations.keys()]).toEqual(['/body/DocFragment[1]/body/p[1]/svg[1]/image[1]'])
})

it('tells how deep each contents entry is', async () => {
  const contents = async (name, attributes, text) => {
    const zip = zipped(['One', 'Two', 'Three'])
    const opf = await zip.file('book.opf').async('string')
    zip.file('book.opf', opf.replace('<manifest>', `<manifest><item id="contents" href="${name}" ${attributes}/>`).replace('<spine>', '<spine toc="contents">'))
    zip.file(name, text)
    return (await opened(zip)).toc.map(({ index, label, level }) => [index, label, level])
  }
  const point = (label, index, inside = '') => `<navPoint><navLabel><text>${label}</text></navLabel><content src="${index}.xhtml"/>${inside}</navPoint>`
  expect(await contents('toc.ncx', '', `<ncx><navMap>${point('One', 0, point('Two', 1, point('Gone', 9, point('Two, part b', 1))))}${point('Three', 2)}</navMap></ncx>`))
    .toEqual([[0, 'One', 0], [1, 'Two', 1], [1, 'Two, part b', 2], [2, 'Three', 0]])
  const nav = list => contents('nav.xhtml', 'properties="nav"', `<html xmlns="http://www.w3.org/1999/xhtml"><body><nav>${list}</nav></body></html>`)
  // A part that is only a heading opens its first chapter.
  expect(await nav('<ol><li><span>Part one</span><ol><li><a href="9.xhtml">Gone</a></li><li><a href="1.xhtml"><span>Two</span></a><ol><li><a href="2.xhtml">Three</a></li></ol></li></ol></li><li><span>Empty</span></li></ol>'))
    .toEqual([[1, 'Part one', 0], [1, 'Two', 1], [2, 'Three', 2]])
  expect(await nav('<p><a href="0.xhtml">One</a> <a href="1.xhtml">Two</a></p>')).toEqual([[0, 'One', 0], [1, 'Two', 0]])
})
