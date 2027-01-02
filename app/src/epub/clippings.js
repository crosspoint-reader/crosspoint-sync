import { locate } from './read.js'
import { drawnBox, metrics, pageBox, pieces, textRect } from './layout.js'

// Not part of a clipping's text, as on the e-reader.
const furigana = ({ node }) => node.parentElement?.closest('rt')
const points = text => Array.from(text).length
const place = (entry, offset) => entry.visible + points(entry.node.data.slice(0, offset))

const point = ({ node }, offset, after = 0) => {
  const [start, piece] = pieces(node).findLast(([start]) => start <= offset)
  return [piece, offset - start + after]
}

// The selected text and where it is in the chapter, counted in characters as the e-reader counts them.
export function selectedPassage(chapter) {
  const selection = window.getSelection()
  const text = selection.toString().replace(/\u00AD/g, '').replace(/\n{2,}/g, '\n').trim()
  if (!text || !chapter?.readable) return null
  const range = selection.getRangeAt(0)
  let start, end
  for (const entry of chapter.readable) {
    for (const [at, piece] of pieces(entry.node)) {
      if (!range.intersectsNode(piece)) continue
      const from = at + (piece === range.startContainer ? range.startOffset : 0)
      const to = at + (piece === range.endContainer ? range.endOffset : piece.length)
      if (from === to) continue
      start ??= place(entry, from)
      end = place(entry, to)
    }
  }
  return end > start ? { text, start_offset: start, end_offset: end } : null
}

// Letters only: spaces, line breaks and capitals differ between readers.
function letters(text, add) {
  for (let i = 0; i < text.length; i++) {
    if (/[\s\u00AD]/.test(text[i])) continue
    const lower = text[i].toLowerCase()
    add(lower.length === 1 ? lower : text[i], i)
  }
}

const indexes = new WeakMap()
function indexed(chapter) {
  if (!indexes.has(chapter)) {
    const text = [], entries = [], offsets = []
    for (const entry of chapter.readable.filter(entry => !furigana(entry))) {
      letters(entry.node.data, (letter, offset) => { text.push(letter); entries.push(entry); offsets.push(offset) })
    }
    indexes.set(chapter, { text: text.join(''), entries, offsets })
  }
  return indexes.get(chapter)
}

// When the selection reaches the end of the page at scroll position `place` and the text goes on (`back`: its start,
// with text before it): the last place on that page, whether the selection runs past it, and the nearest word of the
// other page. `lines`: anywhere in the last two lines counts as the end (`back`: the first two).
export function pageEdge(chapter, view, place, back, lines) {
  const selection = window.getSelection()
  if (!chapter?.readable || !metrics(view).paged || selection.isCollapsed) return null
  const { entries, offsets } = indexed(chapter)
  const edge = pageBox(view)[back ? 'left' : 'right'] + place - view.scrollLeft
  // Hidden text, such as a page number of the printed book, has no box.
  const box = at => drawnBox(textRect(entries[at].node, offsets[at]))
  let last = -1, next = 0, limit = entries.length // the last letter before the edge, the first after it
  while (next < limit) {
    const mid = (next + limit) >> 1
    let at = mid
    while (at < limit && !box(at)) at++
    if (at < limit && box(at).left < edge - 1) { last = at; next = at + 1 }
    else limit = mid
  }
  while (next < entries.length && !box(next)) next++
  if (last < 0 || next === entries.length) return null
  const range = selection.getRangeAt(0)
  const [here, there, step] = back ? [next, last, 1] : [last, next, -1]
  // A finger rarely stops exactly at the last letter, so the few before it count too.
  let near = here
  while (Math.abs(here - near) < 3 && entries[near + step] === entries[here] && offsets[near + step] === offsets[near] + step) near += step
  if (lines) for (const { top, height } = box(here); entries[near + step] && (!box(near + step) || Math.abs(box(near + step).top - top) < height * 2);) near += step
  if (range.comparePoint(...point(entries[near], offsets[near], back ? 0 : 1))) return null
  const { data } = entries[there].node, at = offsets[there]
  const from = back ? Math.max(data.slice(0, at + 1).search(/\S+$/), at - 11) : at
  const to = back ? at : at + Math.min(data.slice(at).search(/\s|$/), 12) - 1
  return {
    end: point(entries[here], offsets[here], back ? 0 : 1),
    past: !range.comparePoint(...point(entries[there], at, back ? 1 : 0)),
    word: [...point(entries[there], from), ...point(entries[there], to, 1)],
  }
}

// Marks the words a search went to, or nothing.
export function markFound(chapter, found) {
  const [start, end] = found ? [found.from, found.to].map(progress => locate(chapter, progress)) : []
  const ranges = []
  if (start && end) {
    const range = document.createRange()
    range.setStart(...point(start, start.offset))
    range.setEnd(...point(end, end.offset, String.fromCodePoint(end.node.data.codePointAt(end.offset)).length))
    ranges.push(range)
  }
  markDrawings('reader-found', ranges.map(range => [range]))
  if (window.CSS?.highlights) CSS.highlights.set('found', new Highlight(...ranges))
}

// The text between a clipping's saved places.
function placeRange(chapter, { start_offset: start, end_offset: end }) {
  if (!(end > start)) return null
  const at = visible => {
    const i = chapter.readable.findLastIndex(entry => entry.visible <= visible), entry = chapter.readable[i]
    const offset = entry && Array.from(entry.node.data).slice(0, visible - entry.visible).join('').length
    if (entry && offset < entry.node.length) return [entry, offset]
    // In the space before a text: the e-reader puts a list item's bullet there.
    return visible === start && chapter.readable[i + 1] ? [chapter.readable[i + 1], 0] : null
  }
  const first = at(start), last = at(end - 1)
  if (!first || !last) return null
  const range = document.createRange()
  range.setStart(...point(...first))
  range.setEnd(...point(...last, 1))
  return range
}

// Where a clipping is on the page. Found by its text, since not every reader sends a place;
// the place picks one when the same words appear more than once, and is used when the text differs,
// for example by a hidden page number in the middle.
export function passageRange(chapter, clip) {
  const wanted = []
  letters(clip.text, letter => wanted.push(letter))
  if (!wanted.length) return null
  const { text, entries, offsets } = indexed(chapter)
  const passage = wanted.join('')
  let found = -1, distance = Infinity
  for (let at = text.indexOf(passage); at >= 0; at = text.indexOf(passage, at + 1)) {
    const away = clip.start_offset == null ? at : Math.abs(place(entries[at], offsets[at]) - clip.start_offset)
    if (away < distance) { found = at; distance = away }
  }
  if (found < 0) return placeRange(chapter, clip)
  const range = document.createRange()
  const last = found + passage.length - 1
  range.setStart(...point(entries[found], offsets[found]))
  range.setEnd(...point(entries[last], offsets[last], 1))
  return range
}

const outside = (from, to) => {
  const rest = document.createRange()
  rest.setStart(...from)
  rest.setEnd(...to)
  return /[\p{L}\p{N}]/u.test(rest.toString())
}

const same = (a, b) => !outside(a, b) && !outside(b, a)

// The selection with its part on another page, when it was carried over from there.
export function wholeSelection(carried) {
  const range = window.getSelection().getRangeAt(0).cloneRange()
  if (carried?.back) { if (same([range.endContainer, range.endOffset], carried.word.slice(2))) range.setEnd(...carried.rest) }
  else if (carried && same([range.startContainer, range.startOffset], carried.word.slice(0, 2))) range.setStart(...carried.rest)
  return range
}

// A finger beyond the first line (`back`: the last) selects text of the other page, which is hidden. What to select then:
// at least the word at that edge of this page. When the finger comes back, iOS starts behind that word.
export function onPage({ word, back }) {
  const { startContainer, startOffset, endContainer, endOffset } = window.getSelection().getRangeAt(0)
  const start = [startContainer, startOffset], end = [endContainer, endOffset], first = word.slice(0, 2), last = word.slice(2)
  if (back) {
    if (!outside(start, last)) return word
    return outside(last, end) || same(end, first) ? [...start, ...last] : null
  }
  if (!outside(first, end)) return word
  return outside(start, first) || same(start, last) ? [...first, ...end] : null
}

// The saved clipping the selection is in; spaces and punctuation around it do not matter.
export function selectedClip(painted, carried) {
  if (window.getSelection().isCollapsed) return null
  const range = wholeSelection(carried)
  return painted.find(([, saved]) => range.compareBoundaryPoints(Range.START_TO_END, saved) > 0 && range.compareBoundaryPoints(Range.END_TO_START, saved) < 0
    && !outside([range.startContainer, range.startOffset], [saved.startContainer, saved.startOffset])
    && !outside([saved.endContainer, saved.endOffset], [range.endContainer, range.endOffset]))?.[0]
}

// The lines a passage covers in the text of a drawing, from SVG's own letter positions: iOS gives wrong heights for a range in it.
function drawnLines(text, range) {
  if (!range.intersectsNode(text)) return []
  // Letters are counted as drawn, without hidden parts and with spaces collapsed.
  const count = (node, offset) => {
    const before = document.createRange()
    before.setStart(text, 0)
    before.setEnd(node, offset)
    const drawn = before.cloneContents()
    drawn.querySelectorAll('[style*="display: none"], [display="none"]').forEach(part => part.remove())
    return drawn.textContent.replace(/\s+/g, ' ').trimStart().length
  }
  const start = text.contains(range.startContainer) ? count(range.startContainer, range.startOffset) : 0
  const end = Math.min(text.getNumberOfChars(), text.contains(range.endContainer) ? count(range.endContainer, range.endOffset) : Infinity)
  const lines = []
  for (let i = start; i < end; i++) {
    const { x, y, width, height } = text.getExtentOfChar(i), line = lines.at(-1)
    if (line && Math.abs(line.y - y) <= height / 2) {
      const right = Math.max(line.x + line.width, x + width)
      line.x = Math.min(line.x, x)
      line.width = right - line.x
    } else lines.push({ x, y, width, height })
  }
  return lines
}

// The boxes of a passage on the screen.
function boxes(range) {
  const at = range.commonAncestorContainer
  const el = at.closest ? at : at.parentElement
  const label = el.closest('svg text')
  const texts = (label ? [label] : [...el.querySelectorAll('svg text')]).filter(text => range.intersectsNode(text))
  const drawn = texts.flatMap(text => {
    const { left, top } = text.closest('svg').getBoundingClientRect()
    return drawnLines(text, range).map(({ x, y, width, height }) => {
      const corners = [[x, y], [x + width, y], [x + width, y + height], [x, y + height]]
      const { x: across, y: down, width: w, height: h } = new DOMQuad(...corners.map(corner => new DOMPoint(...corner).matrixTransform(text.getCTM()))).getBounds()
      return new DOMRect(left + across, top + down, w, h)
    })
  })
  // The passage around the drawn text, which has boxes of its own.
  const rest = range.cloneRange()
  for (const text of texts) {
    if (!text.contains(range.startContainer)) {
      const before = rest.cloneRange()
      before.setEndBefore(text)
      drawn.push(...before.getClientRects())
    }
    if (text.contains(range.endContainer)) return drawn
    rest.setStartAfter(text)
  }
  return [...drawn, ...rest.getClientRects()]
}

// The part of a passage on this page, as a box on the screen.
export function passageBox(range, view) {
  const page = pageBox(view)
  const rects = boxes(range).filter(r => r.width && r.right > page.left && r.left < page.right && r.bottom > page.top && r.top < page.bottom)
  if (!rects.length) return null
  const x = Math.min(...rects.map(r => r.left)), y = Math.min(...rects.map(r => r.top))
  return { x, y, width: Math.max(...rects.map(r => r.right)) - x, height: Math.max(...rects.map(r => r.bottom)) - y }
}

export const covers = (range, x, y) => boxes(range).some(r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)

// iOS paints no highlight on the text of a drawing, so the drawing gets a mark over it.
// marks: [range, another class].
function markDrawings(name, marks) {
  document.querySelectorAll('.' + name).forEach(mark => mark.remove())
  for (const text of document.querySelectorAll('.reader-text svg text')) {
    for (const [range, kind] of marks) {
      for (const line of drawnLines(text, range)) {
        const mark = document.createElementNS(text.namespaceURI, 'rect')
        mark.setAttribute('class', kind ? name + ' ' + kind : name)
        const { a, b, c, d, e, f } = text.parentElement.getCTM().inverse().multiply(text.getCTM())
        mark.setAttribute('transform', `matrix(${[a, b, c, d, e, f]})`)
        for (const [side, value] of Object.entries(line)) mark.setAttribute(side, value)
        text.after(mark)
      }
    }
  }
}

// Drawn by the browser over the text, so the page itself stays unchanged. Older ones show none.
export function paint(clips) {
  markDrawings('reader-mark', clips.map(([clip, range]) => [range, clip.note && 'reader-mark-note']))
  if (!window.CSS?.highlights) return
  const ranges = noted => clips.filter(([clip]) => !!clip.note === noted).map(([, range]) => range)
  CSS.highlights.set('clippings', new Highlight(...ranges(false)))
  CSS.highlights.set('clipping-notes', new Highlight(...ranges(true)))
}
