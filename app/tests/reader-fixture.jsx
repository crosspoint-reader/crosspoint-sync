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
<body><h1>Chapter one</h1><p>Hello 🌊 world.</p>
<script>window.leaked = true</script><img src="https://invalid.example/secret" onerror="window.leaked = true"/>
<a href="cover.xhtml#note">Note</a>${'<p>Words to read. Here is the next sentence in a chapter long enough to read.</p>'.repeat(65)}</body></html>`)
zip.file('OPS/toc.ncx', '<ncx><navMap><navPoint><navLabel><text>Chapter one</text></navLabel><content src="text/page.xhtml"/></navPoint></navMap></ncx>')
const data = await zip.generateAsync({ type: 'arraybuffer' })
window.__TAURI_INTERNALS__ = {
  invoke: async cmd => {
    if (cmd === 'read_import' || cmd === 'read_download') return data
    if (cmd === 'list_saved_fonts') return []
    return -1
  },
}
createRoot(document.getElementById('root')).render(<ReadBook file={{ name: 'Book.epub', id: 'test' }} />)
