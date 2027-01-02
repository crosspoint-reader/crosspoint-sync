import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n.js'
import { percentageAt } from './read.js'

const LIMIT = 300

// Capitals, accents and the kind of quote or dash do not matter. Each letter stays one letter, so places in the text stay the same.
const same = { '‘': "'", '’': "'", '“': '"', '”': '"', '‐': '-', '‑': '-', '–': '-', '—': '-', ς: 'σ' }
// These are letters of their own, not accented ones. A book can write each as two characters.
const own = Object.fromEntries(Array.from('йїўѓќ', letter => [letter, letter.normalize('NFD')]))
const folded = { __proto__: null }
const foldLetter = letter => folded[letter] ??= (() => {
  const [base, mark] = letter.normalize('NFD')
  const plain = (/[\u0300-\u036f]/.test(mark) && !own[letter.toLowerCase()] ? base : letter).toLowerCase()
  return same[plain] ?? plain
})()
export const fold = text => text.replace(/[^\0-\x7f]/g, foldLetter).toLowerCase()

// Soft hyphens, separate accents and the unseen marks that allow or forbid a line break can be between the letters of the book,
// and a line break or a hyphen between its words.
const unseen = '\\u00ad\\u200b\\u2060'
const letterPattern = letter => own[letter] ? `(?:${letter}|${own[letter]})`
  : letter.replace(/[\\^$.*+?()[\]{}|/]/, '\\$&') + Object.values(own).map(([base, mark]) => base === letter ? `(?!${mark})` : '').join('')
function pattern(query) {
  const hidden = `[${unseen}\\u0300-\\u036f]*`
  const words = Array.from(fold(query.normalize()).replace(new RegExp(hidden, 'g'), '')).slice(0, 200).join('').split(/[\s-]+/).filter(Boolean)
  return words.length ? new RegExp(words.map(word => Array.from(word, letterPattern).join(hidden)).join(`${hidden}(?:[\\s-]${hidden})+`) + '[\\u0300-\\u036f]*', 'gu') : null
}

// Cut off, a text can start or end with half an emoji.
const clean = text => text.replace(new RegExp(`^[\\udc00-\\udfff]|[\\ud800-\\udbff]$|[${unseen}]`, 'g'), '').replace(/\s+/g, ' ')
const points = text => Array.from(text).length

// For each chapter, the passages with these words: { index, position, from, to, label, before, match, after }. from and to are the places of its first and last letter.
// Null for a chapter that cannot be read.
export async function* search(book, query) {
  const words = pattern(query)
  if (!words) return
  for (let index = 0; index < book.chapters.length; index++) {
    let chapter
    try {
      chapter = await ((book.texts ??= [])[index] ??= book.text(index).then(read => ({ ...read, folded: fold(read.text) })))
    } catch {
      delete book.texts[index]
      yield null
      continue
    }
    const { text, nodes, ids, count } = chapter
    const hits = []
    // The last place, so the letters before it are counted once.
    let i = -1, last = 0, letters = 0
    const place = at => {
      while (nodes[i + 1]?.at <= at) { last = nodes[++i].at; letters = 0 }
      letters += points(text.slice(last, at))
      last = at
      const node = nodes[i]
      return { progress: node.path + '.' + letters, percentage: percentageAt(book.ends, index, (node.count + at - node.at) / count) }
    }
    for (const { 0: { length }, index: at } of chapter.folded.matchAll(words)) {
      const position = place(at), end = at + length
      const to = place(end - (/[\udc00-\udfff]/.test(text[end - 1]) ? 2 : 1))
      const entry = book.toc.findLast(item => item.index < index || (item.index === index && (ids.get(item.fragment) ?? 0) <= at))
      const near = text.slice(Math.max(0, at - 50), at)
      // From a whole word. Chinese, Japanese and Korean letters are wide: with more of them the match falls off the three lines shown.
      const before = /[\u3000-\u9fff\uac00-\ud7af]/.test(near) ? near.slice(-20) : at > 50 ? near.replace(/^\S*\s/, '') : near
      hits.push({
        index, position, from: position.progress, to: to.progress, label: entry?.label || t('reading.chapter', { number: index + 1 }),
        before: clean(before).trimStart(), match: clean(text.slice(at, end)), after: clean(text.slice(end, end + 120)).trimEnd(),
      })
      if (hits.length > LIMIT) break
    }
    yield hits
  }
}

// The search stays as it was when its sheet is closed, to go on to the next result.
const nothing = { hits: [] }
export function useSearch(book) {
  const [query, setQuery] = useState('')
  const [found, setFound] = useState(nothing) // { hits, busy, more, unread }
  const field = useRef(), opened = useRef() // its input, and the place of the result last gone to
  const wanted = query.trim()
  useEffect(() => {
    if (!wanted) return setFound(nothing)
    let live = true
    const timer = setTimeout(async () => {
      let hits = [], unread = false, shown = Date.now()
      for await (const more of search(book, wanted)) {
        if (!live) return
        if (!more) unread = true
        else if (more.length) hits = [...hits, ...more]
        if (hits.length > LIMIT) break
        if (Date.now() - shown < 100) continue
        const now = hits
        setFound(found => found.hits === now ? found : { hits: now, busy: true })
        await new Promise(done => setTimeout(done)) // the page stays usable
        if (!live) return
        shown = Date.now()
      }
      if (live) setFound({ hits: hits.slice(0, LIMIT), more: hits.length > LIMIT, unread })
    }, 250)
    setFound(found => ({ ...found, busy: true }))
    return () => { live = false; clearTimeout(timer) }
  }, [wanted])
  const { hits, busy, more, unread } = found
  const results = hits.length ? t('reading.search.results', { count: hits.length }) : t('reading.search.none')
  const message = !wanted ? '' : busy ? t('reading.search.busy') : more ? t('reading.search.limit', { limit: LIMIT })
    : unread ? t('reading.search.unread', { results }) : results
  return { query, setQuery, hits: wanted ? hits : [], message, field, opened }
}
