// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import JSZip from 'jszip'
import { expect, it } from 'vitest'
import { documentId, storeDocumentId } from './documentId.js'

const NAME = 'crosspoint:original-koreader-document-id'
const ID = '0123456789abcdef0123456789abcdef'

// A minimal EPUB whose OPF metadata holds `extra`.
async function epub(extra = '') {
  const zip = new JSZip()
  zip.file('META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>')
  zip.file('OEBPS/content.opf', `<package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>T</dc:title>${extra}</metadata></package>`)
  return new File([await zip.generateAsync({ type: 'uint8array' })], 'book.epub')
}
const opf = async (file) => (await JSZip.loadAsync(await file.arrayBuffer())).file('OEBPS/content.opf').async('string')

it('hashes the reader repo test book to the ID the device computed', async () => {
  const file = new File([readFileSync('src/epub/test_br_section_break.epub')], 'x.epub')
  expect(await documentId(file)).toBe('d4f99a48af27e0763797bc9285174c0d')
})

it('stores the ID in the OPF, so a book that is optimized twice keeps the first ID', async () => {
  const first = await storeDocumentId(await epub(), ID)
  expect(await opf(first)).toContain(`<meta name="${NAME}" content="${ID}"`)
  expect(await documentId(first)).toBe(ID)
  const again = await storeDocumentId(first, ID)
  expect((await opf(again)).split(NAME).length).toBe(2)
})

it.each([
  ['a comment', `<!-- <meta name="${NAME}" content="${ID}"/> -->`],
  ['an upper-case name', `<meta name="${NAME.toUpperCase()}" content="${ID}"/>`],
  ['a short value', `<meta name="${NAME}" content="abc123"/>`],
])('does not count %s as a stored ID', async (_, extra) => {
  const file = await epub(extra)
  expect(await documentId(file)).not.toBe(ID)
  expect(await documentId(file)).toMatch(/^[0-9a-f]{32}$/)
})

it('keeps the text compressed, and the mimetype first and stored', async () => {
  const zip = new JSZip()
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' })
  const source = await JSZip.loadAsync(await (await epub()).arrayBuffer())
  for (const name of ['META-INF/container.xml', 'OEBPS/content.opf']) zip.file(name, await source.file(name).async('string'), { compression: 'DEFLATE' })
  zip.file('OEBPS/page.xhtml', '<p>text</p>'.repeat(1000), { compression: 'DEFLATE' })
  const book = new File([await zip.generateAsync({ type: 'uint8array' })], 'book.epub')
  const stored = await JSZip.loadAsync(await (await storeDocumentId(book, ID)).arrayBuffer())
  expect(Object.keys(stored.files)[0]).toBe('mimetype')
  expect(stored.file('mimetype')._data.compressedSize).toBe('application/epub+zip'.length)
  expect(stored.file('OEBPS/page.xhtml')._data.compressedSize).toBeLessThan(1000)
})
