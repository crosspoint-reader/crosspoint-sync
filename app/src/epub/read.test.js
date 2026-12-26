// @vitest-environment jsdom
import { expect, it } from 'vitest'
import JSZip from 'jszip'
import { openEpub, percentageAt, spine } from './read.js'

const page = (text) => `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${text}</p></body></html>`
async function book(texts) {
  const zip = new JSZip()
  zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>')
  zip.file('book.opf', `<package><manifest>${texts.map((_, i) => `<item id="c${i}" href="${i}.xhtml"/>`).join('')}</manifest><spine>${texts.map((_, i) => `<itemref idref="c${i}"/>`).join('')}</spine></package>`)
  texts.forEach((text, i) => zip.file(`${i}.xhtml`, page(text)))
  return openEpub(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }))
}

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
