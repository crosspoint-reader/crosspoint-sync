// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import JSZip from 'jszip'
import { locate, openEpub } from './read.js'
import { search, useSearch } from './search.js'

afterEach(cleanup)

async function book(...bodies) {
  const zip = new JSZip()
  zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>')
  zip.file('book.opf', `<package><manifest><item id="ncx" href="toc.ncx"/>${bodies.map((_, i) => `<item id="c${i}" href="${i}.xhtml"/>`).join('')}</manifest><spine toc="ncx">${bodies.map((_, i) => `<itemref idref="c${i}"/>`).join('')}</spine></package>`)
  zip.file('toc.ncx', '<ncx><navMap><navPoint><navLabel><text>One</text></navLabel><content src="0.xhtml"/></navPoint><navPoint><navLabel><text>One, later</text></navLabel><content src="0.xhtml#later"/></navPoint></navMap></ncx>')
  bodies.forEach((body, i) => zip.file(`${i}.xhtml`, `<html xmlns="http://www.w3.org/1999/xhtml"><body>${body}</body></html>`))
  return openEpub(await zip.generateAsync({ type: 'uint8array' }))
}
const find = async (epub, query) => {
  const hits = []
  for await (const more of search(epub, query)) hits.push(...more ?? [])
  return hits
}
const matches = async (body, query) => (await find(await book(body), query)).map(hit => hit.match)

it('keeps letters apart that only look accented, also when the book writes them as two characters', async () => {
  const text = '<p>Мой, мои, МОИ\u0306, мои\u0301. Її, іі, і\u0308і\u0308.</p>'
  expect(await matches(text, 'мой')).toEqual(['Мой', 'МОИ\u0306'])
  expect(await matches(text, 'мои\u0306')).toEqual(['Мой', 'МОИ\u0306'])
  expect(await matches(text, 'мои')).toEqual(['мои', 'мои\u0301'])
  expect(await matches(text, 'її')).toEqual(['Її', 'і\u0308і\u0308'])
  expect(await matches(text, 'іі')).toEqual(['іі'])
})

it('finds words whatever their capitals, accents, quotes, line breaks and styles', async () => {
  expect(await matches('<p>Café, CAFE\u0301 and ca\u00adfe</p>', 'cafe')).toEqual(['Café', 'CAFE\u0301', 'cafe'])
  expect(await matches('<p>It’s “so”—there</p>', 'it\'s "so"-there')).toEqual(['It’s “so”—there'])
  expect(await matches('<p>the\n   <i>wh</i>ale</p><p>swam</p>', 'the whale swam')).toEqual(['the whale swam'])
  expect(await matches('<p>A Mad Tea-Party</p>', 'tea party')).toEqual(['Tea-Party'])
  expect(await matches('<p>one</p><p>two</p>', 'onetwo')).toEqual([])
  expect(await matches('<p>ΟΔΟΣ 한글 힣 İx 🌊wave</p>', 'οδος')).toEqual(['ΟΔΟΣ'])
  expect(await matches('<p>한글 힣</p>', '하')).toEqual([])
  expect(await matches('<p>İstanbul 🌊wave</p>', 'wave')).toEqual(['wave'])
  expect(await matches('<p>a.b a+b (a|b) a-b</p>', '(a|b) a-b')).toEqual(['(a|b) a-b'])
  expect(await matches('<p>axb</p>', 'a.b')).toEqual([])
  expect(await matches('<p>words</p>', '  ')).toEqual([])
  expect(await matches('<script>var hidden</script><p><ruby>漢<rt>かん</rt>字<rt>じ</rt></ruby></p>', '漢字')).toEqual(['漢字'])
  expect(await matches('<script>var hidden</script>', 'hidden')).toEqual([])
  expect(await matches('<p>A tea party</p>', 'tea-party')).toEqual(['tea party'])
  expect(await matches('<p>cafe</p>', 'cafe\u0301\u0301')).toEqual(['cafe'])
  // The unseen marks some books put beside a dash or inside a long word.
  expect(await matches('<p>sea\u2060—\u200band na\u200bme</p>', 'sea and name')).toEqual(['sea—and name'])
  expect(await matches(`<p>${'a'.repeat(199)}🌊</p>`, 'a'.repeat(199) + '🌊🌊')).toHaveLength(1)
  expect(await matches(`<p>${'-'.repeat(50000)}</p>`, 'a' + '-'.repeat(200) + 'b')).toEqual([])
})

it('finds a word across parts of a line, but not across two paragraphs or cells', async () => {
  for (const name of ['abbr', 'acronym', 'bdi', 'bdo', 'font', 'kbd', 'mark', 'q', 'samp', 'span', 'time', 'tt', 'var']) {
    expect(await matches(`<p><${name}>T</${name}>he whale</p>`, 'the whale'), name).toEqual(['The whale'])
  }
  expect(await matches('<p>super<wbr/>nova</p>', 'supernova')).toEqual(['supernova'])
  expect(await matches('<p><ruby><rb>走</rb><rt>はし</rt></ruby>る <ruby><rb>漢</rb><rb>字</rb><rtc>かんじ</rtc></ruby></p>', '走る 漢字')).toEqual(['走る 漢字'])
  for (const text of ['<h2>one</h2>two', 'one<br/>two', 'one<hr/>two', '<table><tr><td>one</td><td>two</td></tr></table>', '<aside>one</aside><aside>two</aside>', 'one<img alt="x"/>two']) {
    expect(await matches(`<div>${text}</div>`, 'onetwo'), text).toEqual([])
    expect(await matches(`<div>${text}</div>`, 'one two'), text).toHaveLength(1)
  }
})

it('counts the text as the page does', async () => {
  const epub = await book(`<h1>A<!-- no -->b</h1><p>one <![CDATA[two]]> <ruby>漢<rp>(</rp><rt>かん</rt></ruby> 🌊</p><script>x</script><img alt="p">in</img>
    <svg xmlns="http://www.w3.org/2000/svg"><title>t</title><image href="a.png"><desc>in</desc></image><defs><text>d</text></defs><text>drawn <tspan>on</tspan></text></svg>
    <table><tr><td>cell</td><td> </td></tr></table><unknown>odd</unknown>last`)
  const page = await epub.chapter(0), { text, nodes, count } = await epub.text(0)
  expect(count).toBe(page.count)
  const shown = new Map(page.nodes.map(({ path, start, node }) => [path, [start, node.data]]))
  expect(nodes.length).toBeGreaterThan(8)
  for (const { path, at, count } of nodes) {
    const [start, data] = shown.get(path)
    expect([count, text.slice(at, at + data.length)], path).toEqual([start, data])
  }
})

it('shows few wide letters before a result, so the result is on its first lines', async () => {
  const [{ before }] = await find(await book(`<p>${'本'.repeat(80)}鯨</p>`), '鯨')
  expect(before).toBe('本'.repeat(20))
})

it('gives each of many results in a long text its place', async () => {
  const epub = await book(`<p>${'🌊 whale '.repeat(50)}</p>`), { nodes } = await epub.chapter(0)
  const hits = await find(epub, 'whale')
  expect(hits.map(({ from, to }) => [from, to].map(place => locate({ nodes }, place).offset))).toEqual(hits.map((_, i) => [i * 9 + 3, i * 9 + 7]))
})

it('finds an emoji, and cuts none in two around a result', async () => {
  const epub = await book(`<p>${'🌊'.repeat(40)}wave 🌊 end${'🌊'.repeat(80)}</p>`)
  const { nodes } = await epub.chapter(0), { data } = nodes[0].node
  const emoji = (await find(epub, 'wave 🌊'))[0], to = locate({ nodes }, emoji.to)
  expect([emoji.match, data.slice(to.offset, to.offset + 6)]).toEqual(['wave 🌊', '🌊 end'])
  const [{ before, after }] = await find(epub, 'end')
  const [{ before: odd }] = await find(epub, 'ave')
  for (const text of [before, after, odd]) expect(encodeURIComponent(text)).toBeTruthy() // throws on half an emoji
})

it('finds no words that the page hides, and keeps the places after them', async () => {
  const epub = await book(`<p><ruby>漢<rt>かんじ</rt></ruby></p><svg xmlns="http://www.w3.org/2000/svg"><defs><text>whale below</text></defs><desc>whale told</desc><a><text>whale drawn</text></a></svg><p>whale after</p>`)
  const hits = await find(epub, 'whale')
  expect(hits.map(hit => hit.after.trim())).toEqual(['drawn whale after', 'after'])
  const { nodes, count } = await epub.chapter(0)
  const { node } = locate({ nodes }, hits[1].from), { start } = nodes.find(entry => entry.node === node)
  expect(hits[1].position.percentage).toBeCloseTo(start / count, 9)
})

it('reads each chapter once, also for two searches at a time, and again after a failure', async () => {
  const epub = await book('<p>whale</p>', '<p>whale</p>'), read = vi.spyOn(epub, 'text')
  read.mockRejectedValueOnce(Error('no memory'))
  expect(await find(epub, 'whale')).toHaveLength(1)
  expect((await Promise.all([find(epub, 'whale'), find(epub, 'whal')])).map(hits => hits.length)).toEqual([2, 2])
  expect(read).toHaveBeenCalledTimes(3)
})

it('stops reading the book when the words change, and takes the old results away', async () => {
  const epub = await book('<p>whale</p>', '<p>ship</p>', '<p>ship</p>')
  const { result } = renderHook(() => useSearch(epub))
  const type = text => act(() => { result.current.setQuery(text) })
  const settle = ms => act(() => new Promise(done => setTimeout(done, ms)))
  type('whale')
  await settle(400)
  expect(result.current.hits).toHaveLength(1)
  // Cleared, they do not come back with the next letter.
  type('')
  type('s')
  expect([result.current.hits, result.current.message]).toEqual([[], 'Searching…'])
  type('whale')
  await settle(400)
  epub.texts = []
  const read = []
  const slow = vi.spyOn(epub, 'text').mockImplementation(() => new Promise(done => read.push(() => done({ text: 'none', nodes: [], ids: new Map(), count: 4 }))))
  type('ship')
  await settle(400)
  expect(result.current.hits).toHaveLength(1)
  await act(async () => { read[0](); await new Promise(done => setTimeout(done, 50)) })
  expect([result.current.hits, result.current.message]).toEqual([[], 'Searching…'])
  expect(slow).toHaveBeenCalledTimes(2)
  type('')
  await act(async () => { read[1](); await new Promise(done => setTimeout(done, 50)) })
  expect(slow).toHaveBeenCalledTimes(2)
})

it('says when a chapter could not be searched', async () => {
  const epub = await book('<p>whale</p>', '<p>broken')
  const { result } = renderHook(() => useSearch(epub))
  for (const [query, message] of [['whale', '1 result. Part of the book could not be searched.'], ['ship', 'No results. Part of the book could not be searched.']]) {
    act(() => { result.current.setQuery(query) })
    await act(() => new Promise(done => setTimeout(done, 400)))
    expect(result.current.message).toBe(message)
  }
})

it('gives the place of each result in the page, its contents entry and the words around it', async () => {
  const words = 'These are quite a lot of words before the passage that is searched for, '
  const epub = await book(`<h1>Start</h1><p>🌊 ${words}<b>nee</b>dle and after it</p><p id="later">Needle</p>`, '<p>broken', '<p>needle</p>')
  const [first, second, third] = await find(epub, 'needle')
  expect(first).toMatchObject({ index: 0, label: 'One', match: 'needle', before: 'words before the passage that is searched for, ', after: ' and after it Needle' })
  expect(second).toMatchObject({ label: 'One, later', match: 'Needle' })
  expect(third).toMatchObject({ index: 2, label: 'One, later', position: { percentage: epub.ends[1] } })
  const { nodes, root } = await epub.chapter(0)
  expect(first.from.startsWith(root)).toBe(true)
  const from = locate({ nodes }, first.from), to = locate({ nodes }, first.to)
  expect([from.node.data.slice(from.offset), to.node.data.slice(to.offset)]).toEqual(['nee', 'e and after it'])
  expect(locate({ nodes }, second.from).node.data).toBe('Needle')
})

it('names the contents entry of a result in an older book, whose anchors have a name instead of an id', async () => {
  const hits = await find(await book('<p>needle</p><p><a name="later"></a>needle</p>'), 'needle')
  expect(hits.map(hit => hit.label)).toEqual(['One', 'One, later'])
})

it('searches once typing pauses, and keeps the results of the last words', async () => {
  const epub = await book('<p>' + 'whale '.repeat(301) + 'ship ship</p>')
  const { result } = renderHook(() => useSearch(epub))
  const type = text => act(() => { result.current.setQuery(text) })
  const settle = () => act(() => new Promise(done => setTimeout(done, 400)))
  type('shi')
  expect(result.current.message).toBe('Searching…')
  type('ship')
  type('ship ') // the same words
  await settle()
  expect([result.current.hits.length, result.current.message]).toEqual([2, '2 results'])
  type('whale')
  await settle()
  expect([result.current.hits.length, result.current.message]).toEqual([300, 'The first 300 results. Type more to find fewer.'])
  type('whales')
  await settle()
  expect([result.current.hits.length, result.current.message]).toEqual([0, 'No results'])
  type('')
  expect(result.current.message).toBe('')
})
