import { anchor, holdsBlocks, locate, percentageAt } from './read.js'

// Columns follow the fractional width; whole-pixel clientWidth drifts a pixel every few pages.
const width = (view, style = getComputedStyle(view)) => parseFloat(style.width) || view.clientWidth

// On iOS the box also covers the pages before this one, hidden by reader.css.
const before = style => parseFloat(style.paddingLeft) || 0

// The part of the box that shows the page.
export function pageBox(view) {
  const { left, right, top, bottom, width: full } = view.getBoundingClientRect()
  const style = getComputedStyle(view), hidden = before(style)
  const start = hidden ? right - full * width(view, style) / (width(view, style) + hidden) : left
  return { left: start, right, top, bottom, width: right - start }
}

export function metrics(view) {
  const paged = view.classList.contains('paged')
  const style = paged && getComputedStyle(view)
  const gap = paged && parseFloat(style.columnGap) || 0
  const size = Math.max(1, paged ? width(view, style) + gap : view.clientHeight)
  const offset = paged ? view.scrollLeft : view.scrollTop
  const extent = paged ? view.scrollWidth + gap - before(style) : view.scrollHeight
  // An unfolded Duo can start one column on. The column before that is no page of its own.
  const whole = value => Math.round(value / size - (paged ? .25 : 0))
  const pages = Math.max(1, paged ? whole(extent) : Math.ceil(extent / size))
  const page = offset + size >= extent - 1 ? pages : Math.max(1, Math.min(pages, whole(offset) + 1))
  return { paged, offset, extent, size, page, pages }
}

// Spreads turn two columns at a time; an odd last column gets an empty partner so the end is a whole spread.
function evenColumns(view) {
  view.classList.remove('reader-odd')
  if (!view.classList.contains('paged') || getComputedStyle(view).columnCount !== '2') return
  const { extent, size } = metrics(view)
  if (Math.round(extent * 2 / size) % 2) view.classList.add('reader-odd')
}

// Focus Reading, as the CrossPoint firmware does it: the first 45% of each word is bold, 1 to 9 letters.
// Only scripts whose letters stand alone; splitting a word would break joined ones like Arabic.
const script = '[\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}\\p{Script=Armenian}\\p{Script=Georgian}\\p{Script=Hebrew}]'
const letter = script + '[\\p{M}\\u00AD]*' // with its accents and a soft hyphen
const letters = new RegExp(`${letter}|['’]`, 'gu')
const words = new RegExp(`${letter}(?:['’]?${letter})*`, 'gu')

// A split text node leaves the page but stays whole in chapter.nodes, so places and bookmarks still count
// in the book's own text. This finds the pieces drawn in its stead: [offset in the node, piece],
// and whether extra spaces collapse there.
const drawn = new WeakMap()
export const pieces = node => drawn.get(node)?.pieces ?? [[0, node]]

// The letters of a drawing have their places already, so they keep the weight they have without the reader's bold text.
export function keepDrawings(box) {
  const { className } = box
  box.classList.remove('reader-bold')
  const drawings = [...box.querySelectorAll('svg:not(svg *)')].map(svg => [svg, getComputedStyle(svg).fontWeight])
  box.className = className
  for (const [svg, weight] of drawings) svg.style.fontWeight = weight
}

// Every word adds a few nodes. A longer chapter, such as a whole book in one file, stays plain so it still opens.
const maxLength = 500_000

export function boldWordStarts(entries) {
  if (entries.reduce((sum, { node }) => sum + node.length, 0) > maxLength) return
  // Read every style before the first change, so the browser works them out once.
  const plain = entries.flatMap(({ node }) => {
    if (node.parentElement.closest('svg')) return []
    const { fontWeight, whiteSpace } = getComputedStyle(node.parentElement)
    return parseInt(fontWeight) >= 600 ? [] : [{ node, collapses: !/pre|break/.test(whiteSpace) }]
  })
  const seen = new Set()
  let opening, whole
  for (const { node, collapses } of plain) {
    // A publisher's ::first-letter can take the quote before the letter too: keep that first word in one piece.
    const styled = node.parentElement.closest('[class^="epub-"]')
    if (styled !== opening) whole = seen.has(styled) ? null : styled
    seen.add(styled)
    opening = styled
    const split = document.createDocumentFragment()
    const pieces = []
    let end = 0
    const add = (to, parent) => {
      if (to === end) return
      const piece = document.createTextNode(node.data.slice(end, to))
      pieces.push([end, piece])
      parent.append(piece)
      end = to
    }
    for (const { 0: word, index } of node.data.matchAll(words)) {
      if (whole) { whole = null; continue }
      const parts = word.match(letters)
      const count = Math.max(1, Math.min(9, Math.floor(parts.length * .45)))
      add(index, split)
      const bold = document.createElement('b')
      bold.className = 'word-start'
      add(index + parts.slice(0, count).join('').length, split.appendChild(bold))
    }
    if (!pieces.length) continue
    add(node.length, split)
    drawn.set(node, { pieces, collapses })
    node.replaceWith(split)
  }
}

export function textRect(node, offset) {
  const range = document.createRange()
  // WebKit reports an empty caret inside text styled with ::first-letter.
  let start = Math.min(offset, node.length - 1)
  const split = drawn.get(node)
  if (split) {
    // A piece with only a space has no box at a line end or before a paragraph: use the letter before it, or the first.
    if (split.collapses) {
      const text = node.data.slice(0, start + 1).trimEnd().length
      start = text ? text - 1 : node.data.search(/\S/)
    }
    const [at, piece] = split.pieces.findLast(([at]) => at <= start)
    start -= at
    node = piece
  }
  range.setStart(node, start)
  range.setEnd(node, start + 1)
  return range.getBoundingClientRect()
}

// Collapsed spaces in WebKit and hidden text have an empty box.
export const drawnBox = box => box?.width || box?.height ? box : null

// A link can lead to an anchor with nothing to show, often in a paragraph of its own before a heading. That can be pages before the
// heading, so the link goes to the text or picture after it, or to the end of the last one before it.
export function aimAnchors(view, { fragments }) {
  const walker = document.createTreeWalker(view, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
  const shown = part => part.getClientRects()[0]?.height > 0
  function find(anchor, step) {
    walker.currentNode = anchor
    for (let node; node = walker[step]();) {
      if (node.localName === 'img' && shown(node)) return node
      if (!node.data?.trim()) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      if (step === 'previousNode') range.setStart(node, node.data.trimEnd().length - 1)
      if (shown(range)) return range
    }
  }
  for (const [id, anchor] of fragments) {
    const target = !shown(anchor) && (find(anchor, 'nextNode') || find(anchor, 'previousNode'))
    if (target) fragments.set(id, target)
  }
}

// Find the first visible character without scanning every line of a long chapter.
export function visiblePlace(view, chapter, index, ends, right = false) {
  const { paged, offset: scroll, extent, size } = metrics(view)
  const box = pageBox(view)
  const left = right && paged ? box.left + box.width / 2 : box.left
  const before = rect => paged ? rect.left < left - 1 : rect.bottom <= box.top
  // The first of `length` texts or letters that is not before the page. In WebKit, collapsed spaces and text with
  // a font size of 0 have no box and seem to be in the corner of the window, so the next one with a box counts instead.
  function first(length, rectAt) {
    let start = 0, end = length, found = length
    while (start < end) {
      const mid = (start + end) >> 1
      let at = mid, rect
      while (at < end && !(rect = drawnBox(rectAt(at)))) at++
      if (rect && before(rect)) start = at + 1
      else {
        if (rect) found = at
        end = mid
      }
    }
    return found
  }
  const nodes = chapter.readable
  // The caret after a wrapped space can be missing or land in the next column.
  const entry = nodes[first(nodes.length, i => textRect(nodes[i].node, nodes[i].node.data.trimEnd().length - 1))]
  const opening = entry && textRect(entry.node, 0)
  if (!opening || (paged ? opening.left >= box.right : opening.top >= box.bottom)) {
    for (const [progress, image] of chapter.illustrations) {
      const rect = image.getBoundingClientRect()
      if (paged ? rect.right > left && rect.left < box.right : rect.bottom > box.top && rect.top < box.bottom) {
        return { progress, percentage: percentageAt(ends, index, scroll / extent) }
      }
    }
    if (right) return visiblePlace(view, chapter, index, ends) // the last page can be alone on the left
    return { progress: chapter.root, percentage: percentageAt(ends, index, scroll / Math.max(1, paged ? extent : extent - size)) }
  }
  let offset = first(entry.node.length, i => textRect(entry.node, i))
  if (offset && /[\uDC00-\uDFFF]/.test(entry.node.data[offset])) offset--
  return { progress: anchor(entry, offset), percentage: percentageAt(ends, index, (entry.start + offset) / chapter.count) }
}

// A screen reader enters the text at the top of the chapter and scrolls the page there. Hide the blocks before this page from it.
export function hideBefore(view) {
  for (const el of view.querySelectorAll('[aria-hidden]')) el.removeAttribute('aria-hidden')
  const { paged } = metrics(view)
  const { left, top } = view.getBoundingClientRect()
  let block = view
  // A paragraph that began on an earlier page stays whole.
  while (block && (block.parentNode === view || holdsBlocks(block))) {
    block = [...block.children].find(el => {
      const rect = el.getBoundingClientRect()
      if (!rect.width && !rect.height) return false
      if (paged ? rect.right > left + 1 : rect.bottom > top + 1) return true
      el.setAttribute('aria-hidden', 'true')
    })
  }
}

// The box of the text at a place. A place from another browser or a percentage can be at a collapsed space. That has no box in
// WebKit, and with Focus Reading textRect gives the letter before it, which can be a page back, so the next letter counts.
function placeRect(node, offset) {
  const own = drawn.get(node)?.collapses ? null : drawnBox(textRect(node, offset))
  return own ?? textRect(node, offset + Math.max(0, node.data.slice(offset).search(/\S/)))
}

// A percentage alone, such as an audiobook's, counts characters like visiblePlace does. By pages it can
// open a page whose next one is still behind that percentage.
function placeAt({ readable, count }, fraction) {
  const at = Math.floor(fraction * count + 1e-6)
  const entry = readable.findLast(n => n.start <= at)
  return entry && placeRect(entry.node, at - entry.start)
}

const firstText = ({ readable }) => readable.find(({ node }) => drawnBox(placeRect(node, 0)))

function firstLine(chapter) {
  const first = firstText(chapter)
  return first && placeRect(first.node, 0)
}

// Whether an anchor comes before a place in the text.
export function startsBefore(anchor, node, offset) {
  const range = document.createRange()
  if (anchor instanceof Range) range.setStart(anchor.startContainer, anchor.startOffset)
  else range.setStartBefore(anchor)
  return range.comparePoint(node, offset) >= 0
}

// Whether a chapter file has no text before an anchor, only pictures or space.
export function opensFile(chapter, anchor) {
  const first = firstText(chapter)
  return !first || startsBefore(anchor, pieces(first.node).find(([, piece]) => piece.data.trim())[1], 0)
}

// Whether the space or picture before a chapter's first line is on the page. Less than a line of it counts as scrolled away.
export function startShows(view, chapter) {
  const line = firstLine(chapter)
  return metrics(view).offset <= 0 || !line || line.top - pageBox(view).top > line.height
}

export function restore(view, chapter, index, ends, position, right = false) {
  evenColumns(view)
  const target = position?.progress && position.progress !== chapter.root && locate(chapter, position.progress)
  const found = position?.fragment ? chapter.fragments.get(position.fragment)?.getClientRects()[0]
    : target ? placeRect(target.node, target.offset) : chapter.illustrations.get(position?.progress)?.getClientRects()[0]
  // Hidden text has an empty box; its percentage places it instead.
  const exact = drawnBox(found)
  const { paged, size, extent, offset } = metrics(view)
  const box = pageBox(view)
  const start = ends[index - 1] ?? 0
  const fraction = Math.max(0, Math.min(1, ((position?.percentage || 0) - start) / (ends[index] - start || 1)))
  const rect = exact ?? (position?.progress && position.progress !== chapter.root ? drawnBox(placeAt(chapter, fraction)) : null)
  if (paged) {
    const x = rect ? offset + (rect.left - box.left) * width(view) / box.width : fraction * extent
    // Match visiblePlace's one-pixel tolerance at a column boundary.
    const left = right && Math.max(0, Math.floor((x + 1) / (size / 2)) - 1)
    // From an odd column, the other number of columns makes the last turn a whole spread.
    if (left % 2) view.classList.toggle('reader-odd')
    view.scrollLeft = right ? left * size / 2
      : Math.floor((x + 1) / size) * size
  } else {
    const top = rect ? offset + rect.top - box.top : fraction * (extent - size)
    // A place in the first line of a chapter shows what comes before it too, such as a picture, if the line still fits on the page.
    const line = firstLine(chapter), picture = chapter.illustrations.values().next().value?.getClientRects()[0]
    // Not its top, since a heading's own box can start below its letters, nor half of a large initial.
    const middle = line?.top + Math.min(line?.height, parseFloat(getComputedStyle(view).lineHeight)) / 2
    const opening = rect?.top < middle && rect.bottom > middle && offset + line.bottom - box.top <= size
    const nothingBefore = rect && top <= size / 2 && ![line, picture].some(first => first?.top < rect.top - 1)
    view.scrollTop = position?.start !== false && (opening || nothingBefore) ? 0 : top
  }
  return !!exact
}
