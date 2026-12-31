// @vitest-environment jsdom
import JSZip from 'jszip'
import { expect, it, vi } from 'vitest'
import { optimizeEpub } from './optimize.js'

// The optimizer reads this OPF without error, but a strict XML parse rejects &nbsp;.
const zip = new JSZip()
zip.file('META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>')
zip.file('content.opf', '<package xmlns="http://www.idpf.org/2007/opf"><metadata><title>A&nbsp;B</title></metadata></package>')
const output = new Blob([await zip.generateAsync({ type: 'uint8array' })])

vi.mock('../api.js', () => ({ fileBytes: async (file) => new Uint8Array(await file.arrayBuffer()) }))
vi.mock('../readers.js', () => ({ readerFor: () => ({ width: 480, height: 720 }), refreshReaders: async () => {} }))
vi.mock('./vendor/optimizer.js', () => ({ convertEpub: async () => output }))

it('sends the optimized book without an ID, and says so, when the OPF cannot be edited', async () => {
  const onProgress = vi.fn()
  const sent = await optimizeEpub(new File(['x'], 'book.epub'), { onProgress, originalId: '0123456789abcdef0123456789abcdef' })
  expect(sent.size).toBe(output.size)
  const logs = onProgress.mock.calls.map(([p]) => p.log).filter(Boolean)
  expect(logs.map((l) => l.tag)).toEqual(['WARN'])
  expect(logs[0].message).toMatch(/reading progress/)
})
