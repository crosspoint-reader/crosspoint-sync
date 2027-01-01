import { createRoot } from 'react-dom/client'
import JSZip from 'jszip'
import { ReadBook } from '../src/ReadBook.jsx'
import '../src/index.css'
import { fixture } from './optimizer-fixture.js'

const zip = await JSZip.loadAsync(await fixture())
const opf = await zip.file('OPS/content.opf').async('string')
zip.file('OPS/content.opf', opf.replace('Test book', 'An exceptionally long book title '.repeat(6)))
const cover = await zip.file('OPS/text/cover.xhtml').async('string')
zip.file('OPS/text/cover.xhtml', cover.replace('</body>', '<img src="../images/cover.png"/></body>'))
zip.file('OPS/text/page.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml"><head><style>h1{font-variant:small-caps}</style></head>
<body><h1>Chapter one</h1>${location.search === '?hidden' ? '<p style="display:none">Page 7</p>' : ''}<p>Hello 🌊 world.</p>
<script>window.leaked = true</script><img src="https://invalid.example/secret" onerror="window.leaked = true"/>
<a href="cover.xhtml#note">Note</a>${location.search === '?duo'
    ? Array.from({ length: 65 }, (_, i) => `<p>Passage ${i + 1}. Words to read. Here is the next sentence in a chapter long enough to read.</p>`).join('')
    : '<p>Words to read. Here is the next sentence in a chapter long enough to read.</p>'.repeat(65)}</body></html>`)
zip.file('OPS/toc.ncx', '<ncx><navMap><navPoint><navLabel><text>Chapter one</text></navLabel><content src="text/page.xhtml"/></navPoint></navMap></ncx>')
if (location.search === '?sections') {
  const text = await zip.file('OPS/text/page.xhtml').async('string')
  zip.file('OPS/text/page.xhtml', text.replace(/(<p>Words to read[^<]*<\/p>){40}/, '$&<h2 id="two">Chapter two</h2>'))
  zip.file('OPS/toc.ncx', '<ncx><navMap><navPoint><navLabel><text>Chapter one</text></navLabel><content src="text/page.xhtml"/></navPoint>' +
    '<navPoint><navLabel><text>Chapter two</text></navLabel><content src="text/page.xhtml#two"/></navPoint></navMap></ncx>')
}
if (location.search === '?late-entries') {
  // The first chapter ends in the file of the second. The third starts with a picture on a page of its own.
  const opf = await zip.file('OPS/content.opf').async('string')
  zip.file('OPS/content.opf', opf.replace('</manifest>', '<item id="second" href="text/second.xhtml" media-type="application/xhtml+xml"/><item id="third" href="text/third.xhtml" media-type="application/xhtml+xml"/></manifest>').replace('</spine>', '<itemref idref="second"/><itemref idref="third"/></spine>'))
  const text = '<p>Words to read. Here is the next sentence in a chapter long enough to read.</p>'.repeat(30)
  for (const [name, id, title] of [['page', 'one', 'Chapter one'], ['second', 'two', 'Chapter two']]) {
    zip.file(`OPS/text/${name}.xhtml`, `<html xmlns="http://www.w3.org/1999/xhtml"><body>${text}<h2 id="${id}">${title}</h2>${text}</body></html>`)
  }
  zip.file('OPS/text/third.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><head><style>h2 { page-break-before: always }</style></head><body><div><img src="../images/cover.png" alt="Plate"/></div><h2 id="three">Chapter three</h2><p>Words to read.</p></body></html>')
  const entry = (label, src) => `<navPoint><navLabel><text>${label}</text></navLabel><content src="text/${src}"/></navPoint>`
  zip.file('OPS/toc.ncx', `<ncx><navMap>${entry('Chapter one', 'page.xhtml#one')}${entry('Chapter two', 'second.xhtml#two')}${entry('Chapter three', 'third.xhtml#three')}</navMap></ncx>`)
}
if (location.search === '?anchors') {
  // Links to anchors with nothing to show. Project Gutenberg's books have empty ones before their headings and after a file's text.
  const anchor = id => `<p><a id="${id}"> <!-- anchor --> </a></p>`, text = '<p>Words to read. Here is the next sentence in a chapter long enough to read.</p>'.repeat(30)
  zip.file('OPS/text/page.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml"><head><style>h2, .plate, .plate + p { page-break-before: always }</style></head>
    <body><h1>Chapter one</h1><p><a href="#two">To the heading</a> <a href="#block">To the empty paragraph</a> <a href="#picture">To the picture</a>
    <a href="#hidden">To the hidden heading</a> <a href="#end">To the end</a></p>${text}
    ${anchor('two')}<div style="height:4em"><br/></div><h2> <span>Chapter</span> two</h2>${text}
    <p id="block"></p><h2>Section two</h2>${text}
    ${anchor('picture')}<div class="plate"><img src="../images/cover.png" alt="Plate"/></div>${text}
    <h3 id="hidden" style="display:none">Hidden</h3><blockquote>After the hidden heading.</blockquote>
    <p>${'Words to read in a last paragraph longer than a page. '.repeat(60)}</p>${anchor('end')}</body></html>`)
  const entry = (label, id = '') => `<navPoint><navLabel><text>${label}</text></navLabel><content src="text/page.xhtml${id}"/></navPoint>`
  zip.file('OPS/toc.ncx', `<ncx><navMap>${entry('Chapter one')}${entry('Chapter two', '#two')}${entry('Chapter three', '#end')}</navMap></ncx>`)
}
if (location.search === '?hidden-marks' || location.search === '?tiny-marks') {
  const text = await zip.file('OPS/text/page.xhtml').async('string')
  zip.file('OPS/text/page.xhtml', text.replaceAll('Here is', `<span style="${location.search === '?tiny-marks' ? 'font-size:0' : 'display:none'}">Page 7</span>Here is`))
}
if (location.search === '?indented') { // as in many books: the lines of a paragraph are indented in the file
  const text = await zip.file('OPS/text/page.xhtml').async('string')
  const lines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of the text goes on\n          in the file.`).join('\n          ')
  zip.file('OPS/text/page.xhtml', text.replace(/(<p>Words to read[^<]*<\/p>)+/, `<p>\n          ${lines}\n        </p>`.repeat(12) +
    '<div class="plate"><img src="../images/cover.png" alt="Plate"/></div>\n<p class="last">\n          After the plate.\n        </p>')
    .replace('</style>', '.plate, .last { page-break-before: always }</style>'))
}
if (location.search === '?uneven') { // short lines fill the first pages with few characters
  const text = await zip.file('OPS/text/page.xhtml').async('string')
  zip.file('OPS/text/page.xhtml', text.replace('<p>Words', '<p>Oh.</p>'.repeat(80) + '<p>Words'))
}
if (location.search === '?loose') {
  zip.file('OPS/text/page.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml"><body>Loose text<section>Section text <span style="display:block">Span text</span>${
    Array.from({ length: 30 }, (_, i) => `<p>Passage ${i + 1}. <em>Words</em> to read. Here is the next sentence in a chapter long enough to read.</p>`).join('')}</section></body></html>`)
}
if (location.search === '?large') zip.file('OPS/large.bin', new Uint8Array(101 * 1024 * 1024))
if (location.search === '?illustration') {
  zip.file('OPS/text/cover.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><p style="margin:1em 0"><img src="../images/cover.png"/></p></body></html>')
}
if (location.search === '?edges') { // space and pictures at the start of the first chapter, a picture at its end, and space and a picture before the second one's heading
  const picture = height => `<p><img src="../images/cover.png" style="width:100%;height:${height}px"/></p>`
  zip.file('OPS/text/cover.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml"><head><style>body{padding-top:60px}</style></head><body>${picture(300).repeat(5)}${'<p>Words to read.</p>'.repeat(30)}${picture(1500)}</body></html>`)
  const text = await zip.file('OPS/text/page.xhtml').async('string')
  zip.file('OPS/text/page.xhtml', text.replace('</style>', 'body{padding-top:100px}</style>').replace('<h1>', picture(200) + '<h1 id="one">'))
  zip.file('OPS/toc.ncx', '<ncx><navMap><navPoint><navLabel><text>Chapter one</text></navLabel><content src="text/page.xhtml#one"/></navPoint></navMap></ncx>')
}
if (location.search === '?photos') { // 20 MB of pictures in a chapter, and some that cannot be shown
  const png = await zip.file('OPS/images/cover.png').async('uint8array')
  for (const i of [1, 2, 3, 4]) zip.file(`OPS/images/${i}.png`, new Blob([png, new Uint8Array(5 * 1024 * 1024)]))
  zip.file('OPS/images/5.jfif', png)
  zip.file('OPS/images/broken.png', 'not an image')
  zip.file('OPS/images/huge.png', new Uint8Array(129 * 1024 * 1024), { compression: 'DEFLATE' })
  const pictures = ['1.png"', '2.png"', 'broken.png" style="width:20%"', 'missing.png" alt="Harbor"', 'missing.png" alt=""', '3.png"', '4.png"', '1.png"', '5.jfif"', 'huge.png"']
  zip.file('OPS/text/cover.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml"><body>${
    pictures.map(picture => `<p><img src="../images/${picture}/></p>`).join('')}<p>After</p></body></html>`)
}
if (location.search === '?broken') zip.file('OPS/text/cover.xhtml', '<html><body><p>')
if (location.search === '?assets') {
  zip.file('OPS/images/map.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="green"/></svg>')
  zip.file('OPS/text/cover.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body dir="rtl"><section dir="rtl"><p>Right to left</p><img id="map" src="../images/map.svg" alt="Map"/></section></body></html>')
}
if (location.search === '?chapters') { // four, each with a picture; the second has a font and a rule for wide screens, the last cannot be read
  const spine = await zip.file('OPS/content.opf').async('string')
  const more = [3, 4].map(i => `<item id="c${i}" href="text/${i}.xhtml" media-type="application/xhtml+xml"/>`).join('')
  zip.file('OPS/content.opf', spine.replace('</manifest>', more + '</manifest>').replace('</spine>', '<itemref idref="c3"/><itemref idref="c4"/></spine>'))
  zip.file('OPS/fonts/book.otf', await (await fetch(new URL('../src/epub/fonts/open_dyslexic_bold.otf', import.meta.url))).arrayBuffer())
  const chapter = (name, style = '') => `<html xmlns="http://www.w3.org/1999/xhtml"><head><style>${style}</style></head><body><h1>${name}</h1><p>Words to read.</p><img src="../images/cover.png"/></body></html>`
  zip.file('OPS/text/cover.xhtml', chapter('One'))
  zip.file('OPS/text/page.xhtml', chapter('Two', '@font-face { font-family: Book; src: url(../fonts/book.otf) } h1 { font-family: Book } @media (min-width: 500px) { p { font-style: italic } }'))
  zip.file('OPS/text/3.xhtml', chapter('Three'))
  zip.file('OPS/text/4.xhtml', '<html><body><p>')
  const entry = (label, file) => `<navPoint><navLabel><text>${label}</text></navLabel><content src="text/${file}.xhtml"/></navPoint>`
  zip.file('OPS/toc.ncx', `<ncx><navMap>${entry('One', 'cover')}${entry('Two', 'page')}${entry('Three', '3')}${entry('Four', '4')}</navMap></ncx>`)
}
if (location.search === '?fonts') { // 18 MB of them in the second chapter
  for (const i of [1, 2, 3, 4]) zip.file(`OPS/fonts/${i}.ttf`, new Uint8Array(4.5 * 1024 * 1024))
  const text = await zip.file('OPS/text/page.xhtml').async('string')
  zip.file('OPS/text/page.xhtml', text.replace('</style>', [1, 2, 3, 4].map(i => `@font-face { font-family: F${i}; src: url(../fonts/${i}.ttf) }`).join('') + '</style>'))
}
if (location.search === '?drawing') {
  zip.file('OPS/fonts/book.otf', await (await fetch(new URL('../src/epub/fonts/open_dyslexic_bold.otf', import.meta.url))).arrayBuffer())
  zip.file('OPS/text/cover.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml"><head><style>@font-face { font-family: Book; src: url(../fonts/book.otf) } .map { font-weight: bold } .map .sea { fill: rgb(0, 0, 255) } .wave { width: 50px } svg p::first-letter { font-weight: normal }</style></head><body><p>Before</p>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" style="font-weight: inherit" onload="window.leaked = true"><title>Tide chart</title>
<style>@import url(https://invalid.example/style.css); path { fill: rgb(0, 128, 0) }</style><script>window.leaked = true</script>
<path d="M0 0H200V100H0z"/><use href="https://invalid.example/shape.svg#a"/><image href="https://invalid.example/scan.png" width="9" height="9"/>
<image href="../images/cover.png" width="20" height="20"/><a href="page.xhtml"><text x="60" y="60" font-size="30" font-family="Book">Harbor</text></a></svg>
<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="1000" font-weight="bold" aria-label="Wide"><path d="M0 0H4000V1000H0z"/><svg><text y="20" font-family="Book">Depth</text></svg></svg>
<div class="map"><svg xmlns="http://www.w3.org/2000/svg" height="30" viewBox="0 0 20 10" aria-label="Sea"><path class="sea" d="M0 0H20V10H0z"/></svg><svg xmlns="http://www.w3.org/2000/svg" font-weight="inherit" viewBox="0 0 200 30"><g transform="translate(10)"><rect class="wave" height="2"/><text style="transform: translate(10px); font-family: Book" y="20" font-size="12">
  High <tspan display="none">low</tspan>  <tspan x="60 53 46 39">tide</tspan></text></g></svg></div>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 30" font-weight="bold"><path d="M0 0h9"/><foreignObject width="200" height="30"><p xmlns="http://www.w3.org/1999/xhtml">Anchorage</p></foreignObject></svg><p>After</p></body></html>`)
}
if (location.search === '?table') {
  zip.file('OPS/text/cover.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><table><caption>Tides</caption><thead><tr><th>Day</th><th>High</th></tr></thead><tbody><tr><td>Monday</td><td>6:12</td></tr></tbody></table></body></html>')
}
if (location.search === '?typography') {
  zip.file('OPS/styles/book.css', `
    @font-face { font-family: Missing; src: url(../fonts/missing.ttf) }
    .opening { page-break-before: always; margin-top: 1em }
    p.raised:first-letter, p[class="opening"]::first-letter { font-size: 3em; font-weight: bold }
    .opening::first-letter { float: left; line-height: .75; margin-right: .05em }
    p.lead:first-line { font-variant: small-caps; letter-spacing: .04em }
    .initial::first-letter { initial-letter: 2; font-weight: normal !important }
    .cap { float: left; font-size: 300%; line-height: .75em; height: .75em }
    .opening > .emphasis { font: italic small-caps bold 1em serif }
    span { font-weight: normal; font-style: normal }
    .hanging { text-indent: -1em; margin-left: 1em }
    p { text-indent: 1.5em }
    .plain { text-indent: 0 !important; font-weight: normal !important }
    @media screen {
      .decorated { text-decoration: underline }
      .footnote { text-indent: -1em }
    }
    @media print { .opening { display: none } }
    li { margin-left: -2em }
    body, .boxed { background-color: #fff }
    .marked { background-color: #ff0 }
    .inverse { background-color: #000; color: #fff }
    .opening::before { content: url(https://invalid.example/secret) }
    .opening::first-letter { background-image: url(https://invalid.example/secret) }
  `)
  zip.file('OPS/text/cover.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml">
    <head><link rel="stylesheet" href="../styles/book.css"/></head><body>
    <div><p class="opening">“Where <span class="emphasis">is the harbour</span>?” asked the captain. The water was still.</p></div>
    <p class="lead">The light in the tower swept across the dunes. A single boat was waiting on the other side.</p>
    <p class="initial">Across the bay, a lantern flashed twice to signal the crossing.</p>
    <p><span class="cap">T</span>he old <strong><em>brass compass</em></strong> pointed out to sea.</p>
    <div class="boxed"><p class="raised">Daybreak was <span class="marked">near</span>. <span class="inverse">Dark words</span></p></div>
    <p class="hanging">Log entry — A steady wind, clear skies, and calm seas.</p>
    <p class="footnote">1. A footnote with a hanging first line.</p>
    <ol><li><cite>Departure</cite> <s>delayed</s> <u>confirmed</u></li></ol>
    <p class="plain" style="text-indent: 2em"><span class="decorated">Home at last.</span></p>
    </body></html>`)
}
const data = await zip.generateAsync({ type: 'arraybuffer' })
// Channels of plugin listeners; window.pressBack() sends Tauri's Android back event.
const channels = []
const savedFiles = {}
window.__TAURI_INTERNALS__ = {
  transformCallback: callback => channels.push(callback),
  unregisterCallback() {},
  invoke: async (cmd, args, options) => {
    if (cmd === 'plugin:app|register_listener') {
      let index = 0
      window.pressBack = () => channels[args.handler.id - 1]({ index: index++, message: {} })
      return
    }
    if (cmd === 'read_import' || cmd === 'read_download') return data
    // A test can set window.importedFont to { list, read }. Saved fonts join them.
    if (cmd === 'save_font_file') {
      const { 'x-family': family, 'x-name': name } = options.headers
      const fonts = window.importedFont ??= { list: [] }
      const files = fonts.list.find(f => f.family === family)?.files ?? []
      fonts.list = [...fonts.list.filter(f => f.family !== family), { family, files: [...new Set([...files, name])] }]
      savedFiles[family + '/' + name] = new Uint8Array(args).buffer
      return name
    }
    if (cmd === 'list_saved_fonts') return window.importedFont?.list ?? []
    if (cmd === 'read_font_file') return savedFiles[args.family + '/' + args.name] ?? window.importedFont.read()
    if (cmd === 'reader_is_duo') return location.search === '?duo'
    return -1
  },
}
// ?session: signed in, with a server that never answers.
const session = location.search === '?session' ? { server: 'http://127.0.0.1:9', username: 'reader', key: 'k' } : undefined
// ?large: a file made in memory, as a book shared to the app is.
const file = location.search === '?large' ? new File([data], 'Book.epub') : { name: 'Book.epub', id: 'test' }
createRoot(document.getElementById('root')).render(<ReadBook session={session} file={file} />)
