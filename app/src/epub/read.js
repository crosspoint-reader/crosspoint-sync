import JSZip from 'jszip'
import { t } from '../i18n.js'

// Port of crosspoint-launcher's EpubBook and EpubPosition. Never mount publisher markup.
function resolve(base, href) {
  if (!href || /^(?:[a-z]+:|\/\/)/i.test(href)) return null
  try {
    const url = new URL(href, 'https://epub.invalid/' + base.split('/').map(encodeURIComponent).join('/'))
    return url.origin === 'https://epub.invalid' ? decodeURIComponent(url.pathname.slice(1)) : null
  } catch { return null }
}

async function bytes(zip, path, limit) {
  const file = path && zip.file(path)
  if (!file) throw Error(t('reading.epub.missingFile', { path }))
  return new Promise((accept, reject) => {
    let size = 0
    const chunks = []
    const stream = file.internalStream('uint8array')
    stream.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        stream.pause()
        reject(RangeError(t('reading.epub.sectionTooLarge')))
      } else chunks.push(chunk)
    }).on('error', reject).on('end', () => accept(new Blob(chunks))).resume()
  })
}

async function xml(zip, path) {
  const raw = await (await bytes(zip, path, 2 * 1024 * 1024)).arrayBuffer()
  const header = new TextDecoder().decode(raw.slice(0, 200))
  const [a, b] = new Uint8Array(raw)
  const encoding = (a === 255 && b === 254) ? 'utf-16le' : (a === 254 && b === 255) ? 'utf-16be'
    : /^<\?xml[^>]*encoding=["']([^"']+)/i.exec(header)?.[1] || 'utf-8'
  const text = new TextDecoder(encoding).decode(raw)
  if (/<!ENTITY/i.test(text)) throw Error(t('reading.epub.entities'))
  const doc = new DOMParser().parseFromString(text.replaceAll('&nbsp;', '&#160;'), 'application/xml')
  if (doc.querySelector('parsererror')) throw Error(t('reading.epub.invalidSection'))
  return doc
}

const elements = (doc, name) => Array.from(doc.getElementsByTagNameNS('*', name))
function linkTarget(chapters, source, href) {
  if (!href) return null
  const index = chapters.indexOf(resolve(source, href))
  if (index < 0) return null
  try { return { index, fragment: decodeURIComponent(href.split('#')[1] || '') } } catch { return null }
}

async function contents(zip, opf, items, chapters) {
  const nav = elements(opf, 'item').find(el => el.getAttribute('properties')?.split(/\s+/).includes('nav'))
  const ncx = elements(opf, 'spine')[0]?.getAttribute('toc')
  for (const id of [nav?.id, ncx]) {
    const path = items.get(id)
    if (!path) continue
    try {
      const doc = await xml(zip, path)
      const list = elements(doc, 'nav')
      const menu = list.find(n => n.getAttribute('epub:type') === 'toc') || list[0]
      // A part without a page of its own is a span before its list, and opens the first chapter in it.
      const entries = menu ? [...menu.querySelectorAll('a, li > span')].filter(el => el.localName === 'a' || el.nextElementSibling?.localName === 'ol')
        : elements(doc, 'navPoint')
      const levels = new Map() // of each li or navPoint listed so far
      const toc = entries.flatMap(node => {
        const places = !menu ? elements(node, 'content').slice(0, 1) : node.localName === 'span' ? elements(node.nextElementSibling, 'a') : [node]
        const label = (menu ? node : elements(node, 'text')[0])?.textContent.trim()
        let target
        for (const el of places) if ((target = linkTarget(chapters, path, el.getAttribute(menu ? 'href' : 'src')))) break
        if (!target || !label) return []
        const own = menu ? node.closest('li') : node
        let parent = own?.parentElement
        while (parent && !levels.has(parent)) parent = parent.parentElement
        const level = levels.get(own) ?? (parent ? levels.get(parent) + 1 : 0)
        levels.set(own, level)
        return [{ ...target, label, level }]
      })
      if (toc.length) return toc
    } catch { /* A broken contents file does not make the spine unreadable. */ }
  }
  return chapters.map((_, index) => ({ index, label: t('reading.chapter', { number: index + 1 }), untitled: true }))
}

// Parse in an inert document. Match selectors against the XHTML, never the app.
// No background-color: the reader's text color follows the theme, and a publisher background would not.
const properties = /^(font-(style|weight|size|variant(-[\w-]+)?|feature-settings|kerning)|text-(transform|decoration(-line)?|indent)|letter-spacing|vertical-align|margin(-[\w-]+)?|padding(-[\w-]+)?|border(-(top|bottom|left|right))?(-(color|style|width|radius))?|float|clear|white-space|list-style-type|(page-)?break-(before|after|inside)|display|(-webkit-)?initial-letter)$/

// Fixed text sizes would ignore the reader's Font size. Make them a share of it: 16px, a book's normal size, is all of it.
const pixels = { px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, rem: 16 }
const keywords = { 'xx-small': 9, 'x-small': 10, small: 13, medium: 16, large: 18, 'x-large': 24, 'xx-large': 32, 'xxx-large': 48 }
const share = px => `calc(var(--size) * ${+(px / 16).toFixed(4)})`
const relativeSize = value => keywords[value] ? share(keywords[value])
  : value.replace(/([\d.]+)(px|pt|pc|in|cm|mm|q|rem)\b/gi, (_, n, unit) => share(n * pixels[unit.toLowerCase()]))

// Spacing changed in this book replaces the publisher's.
const replaced = ({ own = [], gap }, prop, tag) => (prop === 'letter-spacing' && own.includes('letter'))
  || (tag === 'p' && ((prop === 'text-indent' && own.includes('indent'))
    || (own.includes('gap') && (/^margin-(bottom|block-end)$/.test(prop) || (!gap && /^margin-(top|block-start)$/.test(prop))))))

// Whether chapter() makes the same page with both preferences. The others are styles around the text.
export const sameChapter = (a, b) => ['publisher', 'own', 'gap', 'continuous'].every(key => String(a[key]) === String(b[key]))

let styleId = 0

// Drawings in the page are rebuilt from these parts, so nothing in them can run or load anything.
const SVG = 'http://www.w3.org/2000/svg'
const shapes = 'path, rect, circle, ellipse, line, polyline, polygon, text, use'
const drawable = /^(svg|g|path|rect|circle|ellipse|line|polyline|polygon|text|tspan|textPath|use|image|foreignObject|defs|symbol|linearGradient|radialGradient|stop|clipPath|mask|pattern|marker)$/
const unseen = 'defs, symbol, clipPath, mask, pattern, marker'
const paint = /^(fill|stroke|stop|marker|font|clip|mask)(-[\w-]+)?$|^(color|opacity|display|visibility|text-anchor|direction|writing-mode|unicode-bidi|(dominant|alignment)-baseline|baseline-shift|letter-spacing|word-spacing|paint-order|vector-effect)$/
const geometry = /^(d|[xy][12]?|[cdrf][xy]|r|rotate|width|height|points|viewBox|preserveAspectRatio|offset|orient|ref[XY]|pathLength|textLength|lengthAdjust|startOffset|spreadMethod|marker(Width|Height|Units)|(gradient|pattern)?[tT]ransform|\w+Units)$/
const placed = /^([xyr]|[cr][xy]|width|height|transform(-origin|-box)?)$/ // geometry a stylesheet can set
// Point to a part of a drawing in this chapter by its new ID; null for anything outside.
const local = (value, ids) => {
  const own = value.replace(/url\(\s*["']?#([^"')]+)["']?\s*\)/gi, `url(#${ids}$1)`)
  return /url\(|src\(|image|\\/i.test(own.replace(/url\(#[^)\\]*\)/g, '')) ? null : own
}

function drawingPart(el, name, ids) {
  const child = document.createElementNS(SVG, name)
  for (const { name, value } of el.attributes) {
    const safe = (geometry.test(name) || paint.test(name)) && local(value, ids)
    if (safe) child.setAttribute(name, safe)
  }
  if (el.id) child.id = ids + el.id
  const href = el.getAttribute('href') || el.getAttribute('xlink:href')
  if (name !== 'image' && href?.startsWith('#')) child.setAttribute('href', '#' + ids + href.slice(1))
  if (name === 'svg') {
    const label = el.getAttribute('aria-label') || Array.from(el.children).find(c => c.localName === 'title')?.textContent.trim()
    if (label) {
      child.setAttribute('role', 'img')
      child.setAttribute('aria-label', label)
    }
    // Keeps its shape when it is made smaller to fit the page.
    const [width, height] = ['width', 'height'].map(side => /^([\d.]+)([a-z]*)$/i.exec(el.getAttribute(side)?.trim()))
    if (width && height && width[2] === height[2]) {
      child.style.aspectRatio = width[1] + ' / ' + height[1]
      child.style.height = 'auto'
      const unit = width[2] !== 'rem' && pixels[width[2].toLowerCase() || 'px']
      if (!el.hasAttribute('viewBox') && unit) child.setAttribute('viewBox', `0 0 ${width[1] * unit} ${height[1] * unit}`)
    }
  }
  return child
}

// Split a CSSOM selector list without splitting attribute values or :is(...).
function* selectors(text) {
  let depth = 0, start = 0
  for (const { 0: token, index } of text.matchAll(/\\.|"(?:\\.|[^"\\])*"|[(),[\]]/g)) {
    if (token === '(' || token === '[') depth++
    if (token === ')' || token === ']') depth--
    if (token === ',' && !depth) {
      yield text.slice(start, index)
      start = index + 1
    }
  }
  yield text.slice(start)
}

// Order the tag, class and ID selectors used by publishers. Ties stay in source order.
function specificity(selector) {
  const count = re => selector.match(re)?.length || 0
  return count(/#/g) * 10000 + count(/[.[:]/g) * 100 + count(/(?:^|[\s>+~])[a-z]/gi)
}

function* activeRules(rules, matches) {
  for (const rule of rules) {
    if (rule.type === CSSRule.MEDIA_RULE) {
      if (matches(rule.conditionText)) yield* activeRules(rule.cssRules, matches)
    } else if (rule.type === CSSRule.SUPPORTS_RULE) {
      if (CSS.supports(rule.conditionText)) yield* activeRules(rule.cssRules, matches)
    } else yield rule
  }
}

async function styles(zip, doc, source, prefs, fonts, copies, ids, job, room) {
  const matches = text => {
    const query = matchMedia(text)
    job.media.push([query, query.matches])
    return query.matches
  }
  const sheet = document.implementation.createHTMLDocument('').createElement('style')
  sheet.ownerDocument.head.append(sheet)
  const rules = []
  const families = new Map()
  const familyKey = name => name.trim().replace(/["']/g, '').toLowerCase()
  const embedded = value => value.split(',').map(name => families.get(familyKey(name))).find(Boolean)
  let attempts = 0
  const initial = CSS.supports('initial-letter', '2') ? 'initial-letter' : '-webkit-initial-letter'
  const normalize = css => css.replace(/(^|[;{])(\s*)(?:-webkit-)?initial-letter\s*:/gi, '$1$2' + initial + ':')
  for (const el of [...doc.querySelectorAll('link, style')].slice(0, 12)) {
    const linked = el.localName === 'link'
    if (linked && el.hasAttribute('rel') && !/\bstylesheet\b/i.test(el.getAttribute('rel'))) continue
    if (el.hasAttribute('media') && !matches(el.getAttribute('media'))) continue
    const path = linked ? resolve(source, el.getAttribute('href')) : source
    try {
      sheet.textContent = normalize(linked ? await (await bytes(zip, path, 512 * 1024)).text() : el.textContent)
    } catch { continue }
    for (const rule of activeRules(sheet.sheet.cssRules, matches)) {
      if (rule.selectorText && rule.selectorText.length < 256) {
        for (const text of selectors(rule.selectorText)) {
          const pseudo = text.match(/::first-(letter|line)$/)?.[0] || ''
          const selector = text.slice(0, text.length - pseudo.length).trim() || '*'
          rules.push({ selector, pseudo, style: rule.style, rank: specificity(selector) })
        }
      }
      if (rule.type !== CSSRule.FONT_FACE_RULE || prefs.publisher === 'Off' || fonts.length >= 12 || attempts >= 24 || !job.wanted) continue
      try {
        const href = /url\(["']?([^"')]+)/.exec(rule.style.getPropertyValue('src'))?.[1]
        const file = resolve(path, href)
        if (!/\.(otf|ttf|ttc|woff2?)$/i.test(file) || !zip.file(file)) continue
        attempts++
        await room([file])
        if (!job.wanted) continue
        const family = familyKey(rule.style.fontFamily)
        const name = families.get(family) || 'epub-' + ++styleId
        const data = await (await bytes(zip, file, 5 * 1024 * 1024)).arrayBuffer()
        const font = new FontFace(name, data, { weight: rule.style.fontWeight || 'normal', style: rule.style.fontStyle || 'normal' })
        await font.load()
        fonts.push(font)
        families.set(family, name)
      } catch { /* A missing font should not discard the rest of the stylesheet. */ }
    }
  }
  function apply(style, target, tag, drawing) {
    for (let prop of style) {
      if (replaced(prefs, prop, tag)) continue
      let value = style.getPropertyValue(prop)
      const priority = style.getPropertyPriority(prop)
      if (drawing && (tag !== 'svg' || paint.test(prop))) {
        value = (paint.test(prop) || (tag !== 'svg' && placed.test(prop))) && local(value, ids)
        if (value && prop === 'font-family') value = embedded(value) || value
        if (value && (priority || !target.getPropertyPriority(prop))) target.setProperty(prop, value, priority)
        continue
      }
      if (prop === 'font-family') {
        if (prefs.publisher !== 'All text' && /^(body|p|div|section)$/.test(tag)) continue
        value = embedded(value)
        if (!value) continue
      } else if (prop === 'line-height' || prop === 'height' || prop === 'width') {
        if (!/^(::first-letter|span|img|image|svg|b|strong|em|i)$/.test(tag)) continue
      } else if (!properties.test(prop)) continue
      if (/url|var\(|attr\(|image|\\/i.test(value)) continue
      if (prop === 'font-size') value = relativeSize(value)
      if (prop === 'margin-left' && tag === 'li' && value.startsWith('-')) continue
      if (prop === 'display' && !/^(none|block|inline|inline-block)$/.test(value)) continue
      if (prop.includes('break') && /^(always|page|left|right|recto|verso)$/.test(value)) {
        prop = prop.replace('page-', '')
        value = 'column'
      }
      if (priority || !target.getPropertyPriority(prop)) target.setProperty(prop, value, priority)
    }
  }

  // Let the WebView shape initials and reflow first lines without splitting text
  // nodes, which would change selection offsets and synced reading positions.
  const generated = document.createElement('style')
  const openings = new Set()
  for (const { selector, pseudo, style } of rules.sort((a, b) => a.rank - b.rank)) {
    let matches
    try { matches = doc.querySelectorAll(selector) } catch { continue }
    let token
    for (const el of matches) {
      const child = copies.get(el)
      if (!child) continue
      if (!pseudo) apply(style, child.style, el.localName, child.namespaceURI === SVG)
      else {
        if (!token) {
          token = 'epub-' + ++styleId
          if (!generated.sheet) document.head.append(generated)
          const css = generated.sheet
          const index = css.insertRule('.reader-text .' + token + pseudo + '{}', css.cssRules.length)
          apply(style, css.cssRules[index].style, pseudo)
          if (css.cssRules[index].style.fontWeight) css.insertRule('.reader-bold .' + token + ':not(svg *)' + pseudo + '{ font-weight: bold !important }', css.cssRules.length)
        }
        child.classList.add(token)
        if (pseudo === '::first-letter' && (style.cssFloat === 'left' || style.getPropertyValue(initial))) openings.add(child)
      }
    }
  }
  const inline = sheet.ownerDocument.createElement('span')
  for (const [el, child] of copies) {
    const font = child.namespaceURI === SVG && embedded(el.getAttribute('font-family') || '')
    if (font) child.setAttribute('font-family', font)
    if (el.hasAttribute('style')) {
      inline.style.cssText = normalize(el.getAttribute('style'))
      apply(inline.style, child.style, el.localName, child.namespaceURI === SVG)
    }
    // Not !important: the reader's bold text goes over it.
    if (child.style.fontWeight) child.style.setProperty('font-weight', child.style.fontWeight)
    // Negative indents need space inside a column, even if a later margin reset removed it.
    const { textIndent, paddingLeft, marginLeft } = child.style
    if (el.localName === 'p' && textIndent.startsWith('-') && !parseFloat(paddingLeft) && !parseFloat(marginLeft)) {
      child.style.paddingLeft = textIndent.slice(1)
    }
    if (child.style.cssFloat === 'left' && child.parentElement?.firstElementChild === child && !child.previousSibling?.textContent.trim()) {
      openings.add(child.parentElement)
    }
  }
  for (const child of openings) child.style.textIndent = '0'
  return generated
}

// Let a full-page picture shrink inside publisher margins. Otherwise WebKit
// splits it across columns and Chromium can leave the first column empty.
function fitIllustration(wrapper, illustrations, hasText) {
  const image = illustrations.values().next().value
  if (!image?.hasAttribute('src') && image?.localName !== 'svg') return
  const first = wrapper.firstElementChild
  const page = !hasText && illustrations.size === 1 ? wrapper : first
  if (page === first && (!first.contains(image) || (first.textContent.trim() && !image.textContent) || first.nextElementSibling?.style.breakBefore !== 'column')) return
  const frame = document.createElement('div')
  page.replaceWith(frame)
  frame.append(page)
  // Leave room for an explicit break at the following heading.
  frame.style.height = 'calc(var(--page-height) - 1px)'
  image.style.minHeight = '0'
  for (let el = image.parentElement; el !== frame.parentElement; el = el.parentElement) {
    if (el.style.display !== 'none') el.style.display = 'flex'
    el.style.flexDirection = 'column'
    el.style.minHeight = '0'
  }
}

// Hyphenation, the choice of letter shapes and screen readers depend on it.
function copyLanguage(el, copy) {
  const language = ['xml:lang', 'lang'].map(name => el.getAttribute(name)?.trim()).find(tag => tag && !/^und\b/i.test(tag)) // und: not known
  if (language) copy.setAttribute('lang', language) // drawings have no lang property
}

// False for a paragraph or a part of one: it holds only parts of a line.
export const holdsBlocks = el => !!el.querySelector(':not(a, b, big, br, cite, code, del, dfn, em, i, img, ins, rt, ruby, s, small, span, strike, strong, sub, sup, svg, svg *, u)')

// Not part of the book's text, or only once it is drawn.
const skipped = /^(script|style|head|title|rp|iframe|object|template)$/i

const rootOf = index => '/body/DocFragment[' + (index + 1) + ']/body'

// The text of a chapter without the page: { text, nodes: each text with its place as in chapter(), ids: where each element starts }.
function plainText(body, root) {
  const nodes = [], ids = new Map()
  let text = '', count = 0
  function read(parent, path, drawing, hidden, depth) {
    if (depth > 64) throw Error(t('reading.epub.tooDeep'))
    const indexes = new Map()
    for (const el of parent.childNodes) {
      if (![1, 3, 4].includes(el.nodeType)) continue
      const name = el.localName || 'text()'
      const index = (indexes.get(name) || 0) + 1
      indexes.set(name, index)
      const address = path + '/' + name + '[' + index + ']'
      if (el.nodeType !== 1) {
        if (!hidden) {
          if (el.data.trim()) nodes.push({ path: address, at: text.length, count })
          text += el.data
        }
        count += el.data.length
      } else if (!skipped.test(name)) {
        const id = el.id || el.getAttribute('name')
        if (id) ids.set(id, text.length)
        const drawn = el.namespaceURI === SVG && (drawing || (name === 'svg' && !!el.querySelector(shapes)))
        // Words in two paragraphs are no single word.
        const block = /^(address|article|aside|blockquote|br|caption|center|dd|details|div|dl|dt|figcaption|figure|footer|form|h[1-6]|header|hr|image|img|li|main|nav|ol|p|pre|section|summary|svg|table|tbody|td|text|tfoot|th|thead|tr|ul)$/.test(name)
        if (block) text += '\n'
        if (!/^(img|image)$/.test(name)) read(el, address, drawn, hidden || /^(rt|rtc)$/.test(name) || (drawn && name !== 'a' && (!drawable.test(name) || el.matches(unseen))), depth + 1)
        if (block) text += '\n'
      }
    }
  }
  read(body, root, false, false, 0)
  return { text, nodes, ids, count }
}

export async function openEpub(data) {
  const zip = await JSZip.loadAsync(data)
  const container = await xml(zip, 'META-INF/container.xml')
  const path = elements(container, 'rootfile')[0]?.getAttribute('full-path')
  const opf = await xml(zip, path)
  const items = new Map(elements(opf, 'item').map(el => [el.id, resolve(path, el.getAttribute('href'))]))
  const chapters = elements(opf, 'itemref').map(el => items.get(el.getAttribute('idref')))
  if (!chapters.length || chapters.some(p => !p || !zip.file(p))) throw Error(t('reading.epub.missingChapters'))
  if (zip.file('META-INF/encryption.xml')) {
    const encryption = await xml(zip, 'META-INF/encryption.xml')
    if (elements(encryption, 'CipherReference').some(el => chapters.includes(resolve('', el.getAttribute('URI'))))) {
      throw Error(t('reading.epub.protected'))
    }
  }
  const toc = await contents(zip, opf, items, chapters)
  const field = name => elements(opf, name)[0]?.textContent.trim() || ''
  return {
    title: field('title'), authors: field('creator'), language: field('language'), chapters, toc,
    ends: chapterEnds(chapters.map(p => zip.file(p)._data.uncompressedSize)),
    async text(index) {
      return plainText(elements(await xml(zip, chapters[index]), 'body')[0], rootOf(index))
    },
    async preview({ index, fragment }) {
      const doc = await xml(zip, chapters[index])
      const note = fragment ? doc.getElementById(fragment) : elements(doc, 'body')[0]
      return note?.textContent.trim().slice(0, 2000) || t('reading.noPreview')
    },
    // job: { wanted: set to false to stop loading, opened: a promise, for a chapter that is loaded ahead, media: gets each
    // media query asked and its answer }.
    async chapter(index, prefs = {}, job = { wanted: true, media: [] }) {
      const source = chapters[index]
      const doc = await xml(zip, source)
      if (!job.wanted) throw Error('This chapter is not needed.')
      // Many pictures or large fonts would fill the memory for a page that is maybe never opened.
      let size = 0
      const room = async files => {
        for (const file of files) size += zip.file(file)?._data.uncompressedSize ?? 0
        if (size > 16 * 1024 * 1024) await job.opened
      }
      const body = elements(doc, 'body')[0]
      if (!body) throw Error(t('reading.epub.missingBody'))
      const content = document.createDocumentFragment()
      const nodes = []
      const links = []
      const fragments = new Map()
      const fonts = []
      const ids = 'epub-' + ++styleId + '-'
      const wrapper = document.createElement('div')
      if (body.getAttribute('dir')) wrapper.dir = body.getAttribute('dir')
      copyLanguage(body.ownerDocument.documentElement, wrapper)
      copyLanguage(body, wrapper)
      const copies = new Map([[body, wrapper]])
      content.append(wrapper)
      let visible = 0
      const images = []
      const illustrations = new Map()
      let count = 0
      function copy(parent, target, path, depth) {
        if (depth > 64) throw Error(t('reading.epub.tooDeep'))
        const indexes = new Map()
        for (const el of parent.childNodes) {
          const name = el.localName || 'text()'
          if (![1, 3, 4].includes(el.nodeType)) continue
          const index = (indexes.get(name) || 0) + 1
          indexes.set(name, index)
          const address = path + '/' + name + '[' + index + ']'
          const drawing = el.namespaceURI === SVG && (target.namespaceURI === SVG || (name === 'svg' && el.querySelector(shapes)))
          if (el.nodeType !== 1) {
            const node = document.createTextNode(el.data)
            target.append(node)
            if (el.data.trim() && !target.closest(unseen)) nodes.push({ node, path: address, start: count, visible })
            visible += Array.from(el.data).length
            count += el.data.length
          } else if (drawing && name === 'image') {
            const image = drawingPart(el, name, ids)
            const href = el.getAttribute('href') || el.getAttribute('xlink:href')
            copies.set(el, image)
            if (el.id) fragments.set(el.id, image)
            target.append(image)
            if (/^data:image\/(png|jpe?g|gif|webp);/i.test(href)) image.setAttribute('href', href)
            else if (/\.(png|jpe?g|gif|webp|svg)$/i.test(resolve(source, href))) images.push([image, resolve(source, href)])
          } else if (name === 'img' || name === 'image') {
            const src = resolve(source, el.getAttribute('src') || el.getAttribute('href') || el.getAttribute('xlink:href'))
            const img = document.createElement('img')
            img.alt = el.getAttribute('alt') || ''
            copyLanguage(el, img)
            copies.set(el, img)
            target.append(img)
            if (el.id) fragments.set(el.id, img)
            illustrations.set(address, img)
            if (src) images.push([img, src, el.hasAttribute('alt')])
          } else if (!skipped.test(name)) {
            const safe = /^(p|div|section|article|h[1-6]|br|hr|em|i|b|strong|cite|dfn|u|s|strike|ins|del|sup|sub|blockquote|pre|code|ol|ul|li|dl|dt|dd|ruby|rt|big|small|figure|figcaption|table|caption|thead|tbody|tfoot|tr|th|td)$/
            const link = name === 'a' && linkTarget(chapters, source, el.getAttribute('href') || el.getAttribute('xlink:href'))
            const child = drawing ? drawingPart(el, link ? 'a' : name === 'a' ? 'g' : drawable.test(name) ? name : 'defs', ids)
              : document.createElement(link ? 'a' : safe.test(name) ? name : 'span')
            if (link) {
              child.setAttribute('href', '#')
              child.dataset.link = links.length
              links.push({ ...link, label: el.textContent.trim() || t('reading.epub.link') })
            }
            if (el.id || el.getAttribute('name')) fragments.set(el.id || el.getAttribute('name'), child)
            if (el.getAttribute('dir')) child.dir = el.getAttribute('dir')
            copyLanguage(el, child)
            if (name === 'td' || name === 'th') {
              child.colSpan = Math.min(100, Number(el.getAttribute('colspan')) || 1)
              child.rowSpan = Math.min(100, Number(el.getAttribute('rowspan')) || 1)
            }
            if (drawing && target.namespaceURI !== SVG) illustrations.set(address, child)
            copies.set(el, child)
            target.append(child)
            copy(el, child, address, depth + 1)
          }
        }
        // Text beside paragraphs gets an element, so it can be hidden from a screen reader.
        if (target.namespaceURI === SVG || (target !== wrapper && !holdsBlocks(target))) return
        for (const node of [...target.childNodes]) {
          if (node.nodeType !== Node.TEXT_NODE || !node.data.trim()) continue
          const span = document.createElement('span')
          node.replaceWith(span)
          span.append(node)
        }
      }
      const root = rootOf(index)
      copy(body, wrapper, root, 0)
      const generated = await styles(zip, body.ownerDocument, source, prefs, fonts, copies, ids, job, room)
      // A chapter already starts on a new page: its opening elements, however deeply nested, need no break
      // (WebKit would insert an empty column) and no space above them.
      for (let el = wrapper.firstElementChild; el && !el.previousSibling?.textContent.trim(); el = el.firstElementChild) {
        el.style.removeProperty('break-before')
        el.style.marginTop = '0'
      }
      await room(new Set(images.map(([, src]) => src)))
      const urls = new Map() // a file can be used many times
      const large = new Set()
      let remaining = 128 * 1024 * 1024 // about the size of the pictures in the file, which is in memory already
      for (const [img, src, described] of images) {
        if (!job.wanted) break
        if (!urls.has(src)) {
          urls.set(src, await bytes(zip, src, remaining).then(blob => {
            remaining -= blob.size
            return URL.createObjectURL(src.toLowerCase().endsWith('.svg') ? new Blob([blob], { type: 'image/svg+xml' }) : blob)
          }).catch(error => { if (error instanceof RangeError) large.add(src); return null }))
        }
        const url = urls.get(src)
        if (img.localName === 'image') {
          if (url) img.setAttribute('href', url)
          continue
        }
        // Its size is known once it loads. Decoding every picture first would keep a chapter with many photos closed for seconds.
        if (url && await new Promise(done => { img.onload = () => done(true); img.onerror = () => done(false); img.src = url })) continue
        img.removeAttribute('src')
        if (!described) img.alt = large.has(src) ? t('reading.epub.imageTooLarge') : t('reading.epub.imageMissing') // an empty text means decorative
        img.style.width = img.style.height = '' // WebKit only draws the text if it fits
      }
      if (!prefs.continuous) fitIllustration(wrapper, illustrations, nodes.some(({ node }) => !node.parentElement.closest('svg')))
      return { content, fonts, nodes, count, root, illustrations, fragments, links, dispose() {
        generated?.remove()
        urls.forEach(url => url && URL.revokeObjectURL(url))
        fonts.forEach(font => document.fonts.delete(font))
      } }
    },
  }
}

// Where each chapter ends in the book, 0 to 1. By file size, as CrossPoint counts it (Epub::calculateProgress),
// so a place has the same percentage here and on the reader.
export function chapterEnds(sizes) {
  const total = sizes.reduce((sum, size) => sum + size, 0)
  let end = 0
  return sizes.map((size, i) => total ? (end += size) / total : (i + 1) / sizes.length)
}
export function percentageAt(ends, index, fraction) {
  const start = ends[index - 1] ?? 0
  return start + fraction * (ends[index] - start)
}

export function spine(position, ends) {
  const length = ends.length
  const legacy = /^crosspoint-launcher:(\d+):/.exec(position?.progress)
  if (legacy && +legacy[1] < length) return +legacy[1]
  const match = /^\/body(?:\[1\])?\/DocFragment(?:\[(\d+)\])?\/body(?:\/|$)/.exec(position?.progress)
  const index = match && Number(match[1] || 1) - 1
  if (index !== null && index >= 0 && index < length) return index
  const at = ends.findIndex(end => (position?.percentage || 0) < end)
  return at < 0 ? length - 1 : at
}

const canonical = path => path.replaceAll('[1]', '')
export function locate(chapter, progress) {
  const legacy = /^crosspoint-launcher:\d+:(\d+)$/.exec(progress)
  if (legacy) {
    const found = chapter.nodes.find(n => n.start + n.node.length >= +legacy[1])
    return found && { node: found.node, offset: Math.max(0, +legacy[1] - found.start) }
  }
  const path = canonical(progress.replace(/\.\d+$/, ''))
  const found = chapter.nodes.find(n => canonical(n.path) === path || canonical(n.path).startsWith(path + '/'))
  if (!found) return null
  const points = Number(/\.(\d+)$/.exec(progress)?.[1] || 0)
  const raw = Array.from(found.node.data)
  if (points > raw.length) return null
  return { node: found.node, offset: raw.slice(0, points).join('').length }
}

export function anchor(entry, offset) {
  return entry.path + '.' + Array.from(entry.node.data.slice(0, offset)).length
}
