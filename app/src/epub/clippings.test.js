// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { onPage, passageRange, selectedPassage, wholeSelection } from './clippings.js'
import { boldWordStarts } from './layout.js'

afterEach(() => { window.getSelection().removeAllRanges(); document.body.replaceChildren() })

function chapter(...texts) {
  let visible = 10
  const readable = texts.map(text => {
    const p = document.body.appendChild(document.createElement('p'))
    const node = p.appendChild(document.createTextNode(text))
    const entry = { node, visible }
    visible += Array.from(text).length + 1
    return entry
  })
  return { readable }
}
const select = (a, from, b, to) => window.getSelection().setBaseAndExtent(a, from, b, to)

it('counts a selection in characters from the start of the chapter, like the e-reader', () => {
  const book = chapter('Hello 🌊 world.', 'Next one.')
  select(book.readable[0].node, 9, book.readable[1].node, 4)
  expect(selectedPassage(book)).toMatchObject({ start_offset: 18, end_offset: 29 })
  window.getSelection().removeAllRanges()
  expect(selectedPassage(book)).toBeNull()
})

it('ignores a selection outside the book', () => {
  const book = chapter('Hello.')
  const other = document.body.appendChild(document.createElement('p')).appendChild(document.createTextNode('A button'))
  select(other, 0, other, 8)
  expect(selectedPassage(book)).toBeNull()
})

it('gives the same place with Focus Reading on, and finds it again', () => {
  const book = chapter('Reading words here.', 'Reading words here.')
  boldWordStarts(book.readable)
  const range = passageRange(book, { text: 'words here', start_offset: 38 })
  expect(range.toString()).toBe('words here')
  expect(document.querySelectorAll('p')[1].contains(range.startContainer)).toBe(true)
  window.getSelection().addRange(range)
  expect(selectedPassage(book)).toEqual({ text: 'words here', start_offset: 38, end_offset: 48 })
})

it('finds a clipping from another reader by its text, whatever its spaces and capitals', () => {
  const book = chapter('THE END', 'of a  long chapter.')
  expect(passageRange(book, { text: 'The end\nof a long', start_offset: null }).toString()).toContain('of a  long')
  expect(passageRange(book, { text: 'Not in this book' })).toBeNull()
})

it('leaves furigana out, as the e-reader does', () => {
  document.body.innerHTML = '<p><ruby>漢<rt>かん</rt>字<rt>じ</rt></ruby>を読む。</p>'
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), readable = []
  for (let visible = 0; walker.nextNode(); visible += walker.currentNode.length) readable.push({ node: walker.currentNode, visible })
  const range = passageRange({ readable }, { text: '漢字を読む', start_offset: 0 })
  expect(range.startContainer.data).toBe('漢')
  expect(range.endContainer.data).toBe('を読む。')
})

it('finds a clipping by its place when the text differs', () => {
  document.body.innerHTML = '<p>One two <span>Page 7</span>three four.</p>'
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), readable = []
  for (let visible = 0; walker.nextNode(); visible += walker.currentNode.length) readable.push({ node: walker.currentNode, visible })
  expect(passageRange({ readable }, { text: 'two three', start_offset: 4, end_offset: 19 }).toString()).toBe('two Page 7three')
  expect(passageRange({ readable }, { text: 'two three' })).toBeNull()
})

it('finds a clipping that starts at a list bullet, which only the e-reader adds', () => {
  const [first, second] = chapter('One item', 'Next item').readable
  second.visible += 3 // spaces between the two
  const clip = { text: '• Next item', start_offset: second.visible - 2, end_offset: second.visible + 9 }
  expect(passageRange({ readable: [first, second] }, clip).toString()).toBe('Next item')
  expect(passageRange({ readable: [first] }, clip)).toBeNull()
})

it('keeps a selection carried over from the page before on this page', () => {
  const { node } = chapter('One two three four.').readable[0]
  const carried = { rest: [node, 0], word: [node, 8, node, 13] } // the page starts at "three"
  const kept = (from, to) => { select(node, from, node, to); return onPage(carried) }
  expect(kept(8, 18)).toBeNull()
  expect(wholeSelection(carried).toString()).toBe('One two three four')
  expect(kept(4, 8)).toEqual(carried.word)
  expect(kept(4, 18)).toEqual([node, 8, node, 18])
  expect(kept(13, 18)).toEqual([node, 8, node, 18])
  expect(kept(14, 18)).toEqual([node, 8, node, 18])
  expect(kept(15, 18)).toBeNull()
  expect(wholeSelection(carried).toString()).toBe('our')
})

it('keeps a selection carried back from the next page on this page', () => {
  const { node } = chapter('One two three four.').readable[0]
  const carried = { rest: [node, 18], word: [node, 4, node, 7], back: true } // the page ends at "two"
  const kept = (from, to) => { select(node, from, node, to); return onPage(carried) }
  expect(kept(0, 7)).toBeNull()
  expect(wholeSelection(carried).toString()).toBe('One two three four')
  expect(kept(7, 13)).toEqual(carried.word)
  expect(kept(0, 13)).toEqual([node, 0, node, 7])
  expect(kept(0, 4)).toEqual([node, 0, node, 7])
  expect(kept(0, 2)).toBeNull()
  expect(wholeSelection(carried).toString()).toBe('On')
})
