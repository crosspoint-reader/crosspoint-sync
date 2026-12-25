import { metrics, pageBox, pieces, textRect } from './layout.js'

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

// When the selection reaches the end of the page at scroll position `place` and the text goes on:
// the last place on that page, whether the selection runs past it, and the next page's first word.
// `lines`: anywhere in the last two lines counts as the end.
export function pageEnd(chapter, view, place, lines) {
  const selection = window.getSelection()
  if (!chapter?.readable || !metrics(view).paged || selection.isCollapsed) return null
  const { entries, offsets } = indexed(chapter)
  const right = view.getBoundingClientRect().right + place - view.scrollLeft
  // Hidden text, such as a page number of the printed book, has no box.
  const box = at => { const rect = textRect(entries[at].node, offsets[at]); return rect.width || rect.height ? rect : null }
  let last = -1, next = 0, limit = entries.length // the last letter of this page, the first of the next one
  while (next < limit) {
    const mid = (next + limit) >> 1
    let at = mid
    while (at < limit && !box(at)) at++
    if (at < limit && box(at).left < right - 1) { last = at; next = at + 1 }
    else limit = mid
  }
  while (next < entries.length && !box(next)) next++
  if (last < 0 || next === entries.length) return null
  const range = selection.getRangeAt(0)
  // A finger rarely stops exactly behind the last letter, so the few before it count too.
  let near = last
  while (last - near < 3 && entries[near - 1] === entries[last] && offsets[near - 1] === offsets[near] - 1) near--
  if (lines) for (const { top, height } = box(last); near && (!box(near - 1) || Math.abs(box(near - 1).top - top) < height * 2);) near--
  if (range.comparePoint(...point(entries[near], offsets[near], 1))) return null
  const word = entries[next].node.data.slice(offsets[next]).search(/\s|$/)
  return {
    end: point(entries[last], offsets[last], 1),
    past: !range.comparePoint(...point(entries[next], offsets[next])),
    next: [...point(entries[next], offsets[next]), ...point(entries[next], offsets[next] + Math.min(word, 12) - 1, 1)],
  }
}

// The text between a clipping's saved places.
function placeRange(chapter, { start_offset: start, end_offset: end }) {
  if (!(end > start)) return null
  const at = visible => {
    const entry = chapter.readable.findLast(entry => entry.visible <= visible)
    const offset = entry && Array.from(entry.node.data).slice(0, visible - entry.visible).join('').length
    return entry && offset < entry.node.length ? [entry, offset] : null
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

// The selection from where it really began, when it was carried over from the page before.
export function wholeSelection(carried) {
  const range = window.getSelection().getRangeAt(0).cloneRange()
  const start = [range.startContainer, range.startOffset]
  const top = carried?.first.slice(0, 2)
  if (carried && !outside(start, top) && !outside(top, start)) range.setStart(...carried.start)
  return range
}

// A finger above the first line selects text of the page before, which is hidden. What to select then:
// at least the first word of this page. When the finger comes back down, iOS starts behind that word.
export function onPage({ first }) {
  const { startContainer, startOffset, endContainer, endOffset } = window.getSelection().getRangeAt(0)
  const top = first.slice(0, 2), word = first.slice(2), start = [startContainer, startOffset]
  if (!outside(top, [endContainer, endOffset])) return first
  const behind = outside(top, start) && !outside(word, start) && !outside(start, word)
  return behind || outside(start, top) ? [...top, endContainer, endOffset] : null
}

// The saved clipping the selection is in; spaces and punctuation around it do not matter.
export function selectedClip(painted, carried) {
  if (window.getSelection().isCollapsed) return null
  const range = wholeSelection(carried)
  return painted.find(([, saved]) => range.compareBoundaryPoints(Range.START_TO_END, saved) > 0 && range.compareBoundaryPoints(Range.END_TO_START, saved) < 0
    && !outside([range.startContainer, range.startOffset], [saved.startContainer, saved.startOffset])
    && !outside([saved.endContainer, saved.endOffset], [range.endContainer, range.endOffset]))?.[0]
}

// The part of a passage on this page, as a box on the screen.
export function passageBox(range, view) {
  const page = pageBox(view)
  const rects = [...range.getClientRects()].filter(r => r.width && r.right > page.left && r.left < page.right && r.bottom > page.top && r.top < page.bottom)
  if (!rects.length) return null
  const x = Math.min(...rects.map(r => r.left)), y = Math.min(...rects.map(r => r.top))
  return { x, y, width: Math.max(...rects.map(r => r.right)) - x, height: Math.max(...rects.map(r => r.bottom)) - y }
}

export const covers = (range, x, y) => [...range.getClientRects()].some(r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)

// Drawn by the browser over the text, so the page itself stays unchanged. Older ones show none.
export function paint(clips) {
  if (!window.CSS?.highlights) return
  const ranges = noted => clips.filter(([clip]) => !!clip.note === noted).map(([, range]) => range)
  CSS.highlights.set('clippings', new Highlight(...ranges(false)))
  CSS.highlights.set('clipping-notes', new Highlight(...ranges(true)))
}
