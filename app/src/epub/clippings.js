import { pieces } from './layout.js'

const points = text => Array.from(text).length
const place = (entry, offset) => entry.visible + points(entry.node.data.slice(0, offset))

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
    for (const entry of chapter.readable) {
      letters(entry.node.data, (letter, offset) => { text.push(letter); entries.push(entry); offsets.push(offset) })
    }
    indexes.set(chapter, { text: text.join(''), entries, offsets })
  }
  return indexes.get(chapter)
}

// Where a clipping is on the page. Found by its text, since not every reader sends a place;
// the place picks one when the same words appear more than once.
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
  if (found < 0) return null
  const range = document.createRange()
  const point = (at, after) => {
    const [start, piece] = pieces(entries[at].node).findLast(([start]) => start <= offsets[at])
    return [piece, offsets[at] - start + after]
  }
  range.setStart(...point(found, 0))
  range.setEnd(...point(found + passage.length - 1, 1))
  return range
}

// The saved clipping the selection is in; spaces and punctuation around it do not matter.
export function selectedClip(painted) {
  const selection = window.getSelection()
  if (selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  const outside = (from, to) => {
    const rest = document.createRange()
    rest.setStart(...from)
    rest.setEnd(...to)
    return /[\p{L}\p{N}]/u.test(rest.toString())
  }
  return painted.find(([, saved]) => range.compareBoundaryPoints(Range.START_TO_END, saved) > 0 && range.compareBoundaryPoints(Range.END_TO_START, saved) < 0
    && !outside([range.startContainer, range.startOffset], [saved.startContainer, saved.startOffset])
    && !outside([saved.endContainer, saved.endOffset], [range.endContainer, range.endOffset]))?.[0]
}

// The part of a passage on this page, as a box on the screen.
export function passageBox(range, view) {
  const page = view.getBoundingClientRect()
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
