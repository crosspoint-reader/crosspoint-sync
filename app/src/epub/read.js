import JSZip from 'jszip'

// Port of crosspoint-launcher's EpubBook and EpubPosition. Never mount publisher markup.
function resolve(base, href) {
  if (!href || /^(?:[a-z]+:|\/\/)/i.test(href)) return null
  try {
    const url = new URL(href, 'https://epub.invalid/' + base.split('/').map(encodeURIComponent).join('/'))
    return url.origin === 'https://epub.invalid' ? decodeURIComponent(url.pathname.slice(1)) : null
  } catch { return null }
}

export function bytes(zip, path, limit) {
  const file = path && zip.file(path)
  if (!file) throw Error('Missing EPUB file: ' + path)
  return new Promise((accept, reject) => {
    let size = 0
    const chunks = []
    const stream = file.internalStream('uint8array')
    stream.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        stream.pause()
        reject(Error('EPUB section is too large.'))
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
  if (/<!ENTITY/i.test(text)) throw Error('Unsupported EPUB entities.')
  const doc = new DOMParser().parseFromString(text.replaceAll('&nbsp;', '&#160;'), 'application/xml')
  if (doc.querySelector('parsererror')) throw Error('Invalid or encrypted EPUB section.')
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
      const links = menu ? elements(menu, 'a') : elements(doc, 'navPoint')
      const toc = links.flatMap(node => {
        const href = menu ? node.getAttribute('href') : elements(node, 'content')[0]?.getAttribute('src')
        const label = (menu ? node : elements(node, 'text')[0])?.textContent.trim()
        const target = linkTarget(chapters, path, href)
        return target && label ? [{ ...target, label }] : []
      })
      if (toc.length) return toc
    } catch { /* A broken contents file does not make the spine unreadable. */ }
  }
  return chapters.map((_, index) => ({ index, label: 'Chapter ' + (index + 1) }))
}

// Parse publisher declarations in an inert document. Only apply typography and box
// properties, never publisher selectors, URLs, scripts or stylesheets to the app.
const properties = /^(font-(style|weight|size|variant|variant-caps)|text-(align|transform|decoration|indent)|vertical-align|margin(-\w+)?|padding(-\w+)?|background-color|border(-\w+)?|float|clear|white-space|break-(before|after|inside)|page-break-(before|after|inside)|display)$/
async function styles(zip, doc, source, prefs, fonts) {
  if (!prefs.embedded) return () => {}
  const sheet = document.implementation.createHTMLDocument('').createElement('style')
  sheet.ownerDocument.head.append(sheet)
  const rules = []
  const families = new Map()
  for (const el of [...elements(doc, 'link'), ...elements(doc, 'style')].slice(0, 12)) {
    const linked = el.localName === 'link'
    const path = linked ? resolve(source, el.getAttribute('href')) : source
    try {
      sheet.textContent = linked ? await (await bytes(zip, path, 512 * 1024)).text() : el.textContent
      for (const rule of sheet.sheet.cssRules) {
        if (rule.selectorText && rule.selectorText.length < 256) rules.push(rule)
        if (rule.type !== 5 || prefs.publisher === 'Off' || fonts.length >= 12) continue
        const href = /url\(["']?([^"')]+)/.exec(rule.style.getPropertyValue('src'))?.[1]
        if (!/\.(otf|ttf|ttc)$/i.test(href)) continue
        const family = rule.style.fontFamily.replace(/["']/g, '')
        const name = families.get(family) || 'epub-' + crypto.randomUUID()
        const data = await (await bytes(zip, resolve(path, href), 5 * 1024 * 1024)).arrayBuffer()
        const font = new FontFace(name, data, { weight: rule.style.fontWeight || 'normal', style: rule.style.fontStyle || 'normal' })
        await font.load()
        fonts.push(font)
        families.set(family, name)
      }
    } catch { /* Keep the reader defaults for missing CSS or unsupported fonts. */ }
  }
  const inline = document.createElement('span')
  return (el, child) => {
    function apply(style) {
      for (const prop of style) {
        let value = style.getPropertyValue(prop)
        if (prop === 'font-family') {
          const family = families.get(value.split(',')[0].trim().replace(/["']/g, ''))
          if (family && (prefs.publisher === 'All text' || !/^(body|p|div|section)$/.test(el.localName))) child.style.fontFamily = family
          continue
        }
        if (!properties.test(prop) || /url|var\(|attr\(|image|\\/i.test(value)) continue
        if (prop === 'text-align' && prefs.align !== 'Book style') continue
        if (prop === 'display' && !/^(none|block|inline|inline-block)$/.test(value)) continue
        if (prop.includes('break') && /^(always|page|left|right)$/.test(value)) {
          child.style.setProperty(prop.replace('page-', ''), 'column')
        } else child.style.setProperty(prop, value)
      }
    }
    for (const rule of rules) {
      try { if (el.matches(rule.selectorText)) apply(rule.style) } catch { /* Unsupported selector. */ }
    }
    if (el.hasAttribute('style')) {
      inline.style.cssText = el.getAttribute('style')
      apply(inline.style)
    }
  }
}

export async function openEpub(data) {
  const zip = await JSZip.loadAsync(data)
  const container = await xml(zip, 'META-INF/container.xml')
  const path = elements(container, 'rootfile')[0]?.getAttribute('full-path')
  const opf = await xml(zip, path)
  const items = new Map(elements(opf, 'item').map(el => [el.id, resolve(path, el.getAttribute('href'))]))
  const chapters = elements(opf, 'itemref').map(el => items.get(el.getAttribute('idref')))
  if (!chapters.length || chapters.some(p => !p || !zip.file(p))) throw Error('Missing EPUB chapters.')
  if (zip.file('META-INF/encryption.xml')) {
    const encryption = await xml(zip, 'META-INF/encryption.xml')
    if (elements(encryption, 'CipherReference').some(el => chapters.includes(resolve('', el.getAttribute('URI'))))) {
      throw Error('This EPUB has protected chapters. Open it in a compatible reader.')
    }
  }
  const toc = await contents(zip, opf, items, chapters)
  const field = name => elements(opf, name)[0]?.textContent.trim() || ''
  return {
    title: field('title'), authors: field('creator'), language: field('language'), chapters, toc,
    async preview({ index, fragment }) {
      const doc = await xml(zip, chapters[index])
      const note = fragment ? doc.getElementById(fragment) : elements(doc, 'body')[0]
      return note?.textContent.trim().slice(0, 2000) || 'No preview available.'
    },
    async chapter(index, prefs = {}) {
      const source = chapters[index]
      const body = elements(await xml(zip, source), 'body')[0]
      if (!body) throw Error('Missing chapter body.')
      const content = document.createDocumentFragment()
      const nodes = []
      const links = []
      const fragments = new Map()
      const fonts = []
      const style = await styles(zip, body.ownerDocument, source, prefs, fonts)
      const wrapper = document.createElement('div')
      style(body, wrapper)
      content.append(wrapper)
      let visible = 0
      const images = []
      const illustrations = new Map()
      let count = 0
      function copy(parent, target, path, depth) {
        if (depth > 64) throw Error('EPUB nesting is too deep.')
        const indexes = new Map()
        for (const el of parent.childNodes) {
          const name = el.localName || 'text()'
          if (![1, 3, 4].includes(el.nodeType)) continue
          const index = (indexes.get(name) || 0) + 1
          indexes.set(name, index)
          const address = path + '/' + name + '[' + index + ']'
          if (el.nodeType !== 1) {
            const node = document.createTextNode(el.data)
            target.append(node)
            if (el.data.trim()) nodes.push({ node, path: address, start: count, visible })
            visible += Array.from(el.data).length
            count += el.data.length
          } else if (name === 'img' || name === 'image') {
            if (prefs.images === 'Hide') continue
            if (prefs.images === 'Placeholder') {
              target.append('[' + (el.getAttribute('alt') || 'Image') + ']')
              continue
            }
            const src = resolve(source, el.getAttribute('src') || el.getAttribute('href') || el.getAttribute('xlink:href'))
            const img = document.createElement('img')
            img.alt = el.getAttribute('alt') || ''
            target.append(img)
            illustrations.set(address, img)
            if (src && /\.(png|jpe?g|gif|webp)$/i.test(src)) images.push([img, src])
          } else if (!/^(script|style|head|title|rp|iframe|object|template)$/i.test(name)) {
            const safe = /^(p|div|section|article|h[1-6]|br|hr|em|i|b|strong|sup|sub|blockquote|pre|code|ol|ul|li|ruby|rt|small|figure|figcaption|table|tr|th|td)$/
            const link = name === 'a' && linkTarget(chapters, source, el.getAttribute('href'))
            const child = document.createElement(link ? 'a' : safe.test(name) ? name : 'span')
            if (link) {
              child.href = '#'
              child.dataset.link = links.length
              links.push({ ...link, label: el.textContent.trim() || 'Link' })
            }
            if (el.id || el.getAttribute('name')) fragments.set(el.id || el.getAttribute('name'), child)
            if (name === 'td' || name === 'th') {
              child.colSpan = Math.min(100, Number(el.getAttribute('colspan')) || 1)
              child.rowSpan = Math.min(100, Number(el.getAttribute('rowspan')) || 1)
            }
            style(el, child)
            target.append(child)
            copy(el, child, address, depth + 1)
          }
        }
      }
      const root = '/body/DocFragment[' + (index + 1) + ']/body'
      copy(body, wrapper, root, 0)
      let remaining = 16 * 1024 * 1024
      for (const [img, src] of images) {
        try {
          const blob = await bytes(zip, src, remaining)
          remaining -= blob.size
          img.src = URL.createObjectURL(blob)
          await img.decode()
        } catch { img.removeAttribute('src') }
      }
      fonts.forEach(font => document.fonts.add(font))
      return { content, nodes, count, root, illustrations, fragments, links, dispose() {
        images.forEach(([img]) => URL.revokeObjectURL(img.src))
        fonts.forEach(font => document.fonts.delete(font))
      } }
    },
  }
}

export function spine(position, length) {
  const legacy = /^crosspoint-launcher:(\d+):/.exec(position?.progress)
  if (legacy && +legacy[1] < length) return +legacy[1]
  const match = /^\/body(?:\[1\])?\/DocFragment(?:\[(\d+)\])?\/body(?:\/|$)/.exec(position?.progress)
  const index = match && Number(match[1] || 1) - 1
  if (index !== null && index >= 0 && index < length) return index
  return Math.min(length - 1, Math.floor((position?.percentage || 0) * length))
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
