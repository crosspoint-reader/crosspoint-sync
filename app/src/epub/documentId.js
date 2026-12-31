import JSZip from 'jszip'
import SparkMD5 from 'spark-md5'
import { fileBytes } from '../api.js'

// The reader firmware reads this exact name, in lower case, from a live <meta> in the OPF.
const NAME = 'crosspoint:original-koreader-document-id'
const VALID = /^[0-9a-f]{32}$/i

// KOReader's partial MD5: 1 KiB at offset 0, then at 1024 << 2i for i = 0..10, all into one hash.
// Offsets past the end of the file are skipped, so a small book hashes only its first KiB.
async function partialMd5(file) {
  const md5 = new SparkMD5.ArrayBuffer()
  for (const at of [0, ...Array.from({ length: 11 }, (_, i) => 1024 * 4 ** i)]) {
    if (at >= file.size) break
    md5.append(await file.slice(at, at + 1024).arrayBuffer())
  }
  return md5.end()
}

// The OPF as a DOM. The path comes from container.xml, as in any reading system.
async function openOpf(file) {
  const zip = await JSZip.loadAsync(await fileBytes(file))
  const xml = (text) => new DOMParser().parseFromString(text, 'application/xml')
  const path = xml(await zip.file('META-INF/container.xml').async('string')).getElementsByTagNameNS('*', 'rootfile')[0].getAttribute('full-path')
  const doc = xml(await zip.file(path).async('string'))
  if (doc.querySelector('parsererror')) throw new Error('OPF parse failed')
  // A DOM has no comments in getElementsByTagNameNS, so a commented-out meta never matches.
  const stored = () => [...doc.getElementsByTagNameNS('*', 'meta')].filter((meta) => meta.getAttribute('name') === NAME)
  return { zip, path, doc, stored }
}

// The ID the book is known by: one stored by an earlier optimization, else its own hash.
export async function documentId(file) {
  try {
    const { stored } = await openOpf(file)
    const meta = stored().find((m) => VALID.test(m.getAttribute('content')))
    if (meta) return meta.getAttribute('content').toLowerCase()
  } catch {
    // not a readable EPUB: it has no stored ID
  }
  return partialMd5(file)
}

// A copy of the EPUB whose OPF holds `id`, replacing any ID it held.
export async function storeDocumentId(file, id) {
  const { zip, path, doc, stored } = await openOpf(file)
  for (const meta of stored()) meta.parentNode.removeChild(meta)
  const metadata = doc.getElementsByTagNameNS('*', 'metadata')[0]
  const meta = doc.createElementNS(metadata.namespaceURI, 'meta')
  meta.setAttribute('name', NAME)
  meta.setAttribute('content', id)
  metadata.appendChild(meta)
  zip.file(path, new XMLSerializer().serializeToString(doc))
  // Loading forgets how each entry was packed and saving would store them all, so deflate again.
  // The mimetype must stay stored. Writing it again keeps its place, first in the archive.
  const mimetype = zip.file('mimetype')
  if (mimetype) zip.file('mimetype', await mimetype.async('uint8array'), { compression: 'STORE' })
  const blob = await zip.generateAsync({ type: 'blob', mimeType: 'application/epub+zip', compression: 'DEFLATE' })
  return new File([blob], file.name, { type: 'application/epub+zip', lastModified: file.lastModified })
}
