// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { passageRange, selectedPassage } from './clippings.js'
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
