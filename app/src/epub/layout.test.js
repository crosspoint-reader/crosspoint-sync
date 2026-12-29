// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import JSZip from 'jszip'
import { bookmarkSummary } from './annotations.js'
import { boldWordStarts, restore, visiblePlace } from './layout.js'
import { openEpub } from './read.js'

afterEach(() => { document.body.replaceChildren(); delete Range.prototype.getBoundingClientRect })

async function chapter(body) {
  const zip = new JSZip()
  zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>')
  zip.file('book.opf', '<package><manifest><item id="c" href="c.xhtml"/></manifest><spine><itemref idref="c"/></spine></package>')
  zip.file('c.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml">${body}</html>`)
  return (await openEpub(await zip.generateAsync({ type: 'uint8array' }))).chapter(0)
}

// The chapter in a page box where every character is a cell, 7 to a page, whichever nodes hold the text.
const perPage = 7
async function open(body, focus, paged = true) {
  const chap = await chapter(body)
  const view = document.createElement('article')
  view.className = paged ? 'paged' : ''
  view.append(chap.content)
  document.body.append(view)
  chap.readable = chap.nodes
  if (focus) boldWordStarts(chap.readable)
  view.style.width = '70px'
  const extent = Math.ceil(view.textContent.length / perPage) * 70
  for (const [key, value] of Object.entries({ clientHeight: 70, scrollWidth: extent, scrollHeight: extent })) Object.defineProperty(view, key, { value })
  view.getBoundingClientRect = () => ({ left: 0, top: 0, right: 70, bottom: 70, width: 70, height: 70 })
  Range.prototype.getBoundingClientRect = function () {
    const before = document.createRange()
    before.setStart(this.startContainer.getRootNode().querySelector('article'), 0)
    const text = this.startContainer.data
    // As browsers do: a text node with only spaces has no box; other spaces take one next to a letter.
    if (!text.trim()) return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
    const letter = text.slice(0, this.startOffset + 1).trimEnd().length
    before.setEnd(this.startContainer, letter ? letter - 1 : text.search(/\S/))
    const at = before.toString().length * 10 - (paged ? view.scrollLeft : view.scrollTop)
    return paged ? { left: at, right: at + 10, top: 0, bottom: 10, width: 10, height: 10 }
      : { top: at, bottom: at + 10, left: 0, right: 10, width: 10, height: 10 }
  }
  return { chap, view, extent, side: paged ? 'scrollLeft' : 'scrollTop' }
}

const bold = view => [...view.querySelectorAll('b')].map(b => b.textContent)
const passage = `<body><h1>Chapter one</h1><p>“Don’t <i>understand</i> 🌊 it,” she said.</p>
  <p>Nai\u0308ve read\u00ADers <a href="c.xhtml">follow</a> 1984 to the end.</p><p><strong>Loud</strong> words, 𝒳 then quiet ones.</p>
  <p>
    I saw a <i>b</i> c d e in a row, and I left.</p></body>`

it('bolds the start of each word and leaves the text as it was', async () => {
  const plain = (await open(passage, false)).view.textContent
  document.body.replaceChildren()
  const { view } = await open('<body><p>A to the reader’s extraordinarilylongestestword, don’t! 1984</p><p>nai\u0308ve ai\u0308e read\u00ADers</p></body>', true)
  expect(bold(view)).toEqual(['A', 't', 't', 'rea', 'extraordi', 'do', 'na', 'a', 'rea'])
  document.body.replaceChildren()
  expect((await open(passage, true)).view.textContent).toBe(plain)
})

// Bolds the word starts of plain HTML, without a book around it.
function boldHtml(html) {
  const view = document.createElement('article')
  view.innerHTML = html
  document.body.append(view)
  const text = document.createTreeWalker(view, NodeFilter.SHOW_TEXT), entries = []
  while (text.nextNode()) entries.push({ node: text.currentNode })
  boldWordStarts(entries)
  return view
}

it('leaves bold text, joined scripts and the word under a drop cap in one piece', () => {
  // read.js gives a paragraph with a publisher's ::first-letter an epub- class.
  const view = boldHtml('<p style="font-weight:700">Heading</p><p>مرحبا हिन्दी 漢字</p><p class="epub-1">“Where <i>is</i> she?”</p><p style="font-weight:300">light</p>')
  expect(bold(view)).toEqual(['i', 's', 'li'])
  expect(view.querySelector('.epub-1').firstChild.data).toBe('“Where ')
})

it('keeps only the first word of a styled paragraph in one piece, also after another styled element', () => {
  expect(bold(boldHtml('<p class="epub-1">One <span class="epub-2">two three</span> four</p>'))).toEqual(['th', 'f'])
})

it('leaves a chapter as long as a whole book plain', () => {
  expect(bold(boldHtml(`<p>word ${'1'.repeat(499_995)}</p>`))).toEqual(['w'])
  document.body.replaceChildren()
  expect(bold(boldHtml(`<p>word ${'1'.repeat(499_996)}</p>`))).toEqual([])
})

it('opens a place on a blank line that preformatted text keeps', async () => {
  const { chap, view } = await open('<body><p style="white-space:pre-wrap">Alpha b\n\n\nBeta</p></body>', true)
  const measured = []
  Range.prototype.getBoundingClientRect = function () {
    measured.push(this.toString())
    return { left: 0, right: 10, top: 0, bottom: 10, width: 10, height: 10 }
  }
  restore(view, chap, 0, [1], { progress: '/body/DocFragment[1]/body/p[1]/text()[1].8', percentage: 0 })
  expect(measured).toEqual(['\n'])
})

// Bookmarks are found by their exact place, so these must never change.
it.each([true, false])('saves the first character on each page (paged: %s)', async paged => {
  const { chap, view, extent, side } = await open(passage, false, paged)
  const places = []
  for (let at = 0; at < extent; at += 70) {
    view[side] = at
    places.push(visiblePlace(view, chap, 0, [1]).progress.replace('/body/DocFragment[1]/body', ''))
  }
  expect(places).toEqual([
    '/h1[1]/text()[1].0', '/h1[1]/text()[1].8', '/p[1]/text()[1].3', '/p[1]/i[1]/text()[1].3', '/p[1]/text()[2].0', '/p[1]/text()[2].6',
    '/p[1]/text()[2].13', '/p[2]/text()[1].0', '/p[2]/text()[1].7', '/p[2]/text()[1].14', '/p[2]/a[1]/text()[1].5', '/p[2]/text()[2].6',
    '/p[2]/text()[2].13', '/p[3]/strong[1]/text()[1].3', '/p[3]/text()[1].6', '/p[3]/text()[1].12', '/p[3]/text()[1].19', '',
    '/p[4]/text()[1].0', '/p[4]/text()[1].11', '/p[4]/text()[2].5', '/p[4]/text()[2].12', '/p[4]/text()[2].18', '/p[4]/text()[2].25',
  ])
})

it.each([[false, 'place'], [false, 'percentage'], [true, 'place'], [true, 'percentage']])('opens a collapsed space at the letter after it (Focus Reading: %s, by %s)', async (focus, by) => {
  const { chap, view } = await open('<body><p>Alpha\n   Beta</p></body>', focus)
  const { getBoundingClientRect } = Range.prototype
  // As WebKit does: only the first of several spaces has a box.
  Range.prototype.getBoundingClientRect = function () {
    return /\s\s$/.test(this.startContainer.data.slice(0, this.endOffset)) ? { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 } : getBoundingClientRect.call(this)
  }
  // "Beta" starts the second page; the space is on the first.
  restore(view, chap, 0, [1], { progress: by === 'place' ? '/body/DocFragment[1]/body/p[1]/text()[1].6' : 'audiobookshelf:1', percentage: by === 'place' ? 0 : 6 / 13 })
  expect(view.scrollLeft).toBe(70)
})

it.each([true, false])('keeps every place, bookmark and page the same (paged: %s)', async paged => {
  const read = async focus => {
    document.body.replaceChildren()
    const { chap, view, extent, side } = await open(passage, focus, paged)
    const pages = []
    for (let at = 0; at < extent; at += 70) {
      view[side] = at
      const place = visiblePlace(view, chap, 0, [1])
      pages.push({ at, place, bookmark: bookmarkSummary(chap, place) })
    }
    return { chap, view, side, pages }
  }
  const off = await read(false)
  const places = off.pages.map(page => page.place.progress)
  expect(new Set(places).size).toBe(places.length)
  const on = await read(true)
  expect(on.pages).toEqual(off.pages)
  // A place saved with it off opens on the same page with it on.
  for (const { at, place } of off.pages) {
    on.view[on.side] = 0
    restore(on.view, on.chap, 0, [1], place)
    if (paged) expect(on.view[on.side]).toBe(at)
    expect(visiblePlace(on.view, on.chap, 0, [1])).toEqual(place)
  }
})
