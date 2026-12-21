import JSZip from 'jszip'
import { bytes } from './read.js'

// StarDict's index stores UTF-8 headwords followed by big-endian offsets and lengths.
async function unpack(file) {
  if (file.size > 128 * 1024 * 1024) throw Error('Dictionary exceeds 128 MB.')
  if (!/\.(gz|dz|tgz)$/i.test(file.name)) return file.arrayBuffer()
  const stream = file.stream().pipeThrough(new DecompressionStream('gzip')).getReader()
  let size = 0
  const chunks = []
  for (;;) {
    const { done, value } = await stream.read()
    if (done) return new Blob(chunks).arrayBuffer()
    size += value.byteLength
    if (size > 128 * 1024 * 1024) {
      await stream.cancel()
      throw Error('Dictionary exceeds 128 MB.')
    }
    chunks.push(value)
  }
}

async function extract(archive) {
  const files = []
  let remaining = 128 * 1024 * 1024
  const part = /\.(ifo|idx(\.gz)?|dict(\.dz)?|syn)$/i
  function add(data, path) {
    remaining -= data.size
    if (remaining < 0 || files.length >= 4) throw Error('Choose a single StarDict dictionary under 128 MB.')
    files.push(new File([data], path.split('/').pop()))
  }
  if (/\.zip$/i.test(archive.name)) {
    const zip = await JSZip.loadAsync(archive)
    for (const name of Object.keys(zip.files)) {
      if (part.test(name)) add(await bytes(zip, name, remaining), name)
    }
  } else {
    const tar = new Uint8Array(await unpack(archive))
    const decoder = new TextDecoder()
    let longName
    for (let pos = 0; pos + 512 <= tar.length && tar[pos];) {
      const field = (start, len) => decoder.decode(tar.subarray(pos + start, pos + start + len)).split('\0')[0].trim()
      const name = longName || field(0, 100)
      const size = parseInt(field(124, 12), 8)
      const type = field(156, 1)
      if (!(size >= 0 && size <= tar.length - pos - 512)) throw Error('Invalid dictionary archive.')
      longName = type === 'L' ? field(512, size) : null
      pos += 512
      if ((!type || type === '0') && part.test(name)) add(new Blob([tar.subarray(pos, pos + size)]), name)
      pos += Math.ceil(size / 512) * 512
    }
  }
  return files
}

export async function importDictionary(files) {
  if (files.length === 1 && /\.(zip|tar|tgz|tar\.gz)$/i.test(files[0].name)) files = await extract(files[0])
  const find = pattern => files.find(f => pattern.test(f.name))
  const info = find(/\.ifo$/i)
  const idx = find(/\.idx(\.gz)?$/i)
  const data = find(/\.dict(\.dz)?$/i)
  if (!idx || !data) throw Error('Select the .idx and .dict or .dict.dz files together.')
  const header = info ? await info.text() : ''
  const name = /^bookname=(.+)/m.exec(header)?.[1].trim() || idx.name.split('.idx')[0]
  const synonym = find(/\.syn$/i)
  const dictionary = { name, wide: /idxoffsetbits=64/.test(header), index: await unpack(idx), data: await unpack(data), synonyms: synonym && await unpack(synonym) }
  lookup(dictionary, '')
  return dictionary
}

export function lookup(dictionary, word) {
  const decoder = new TextDecoder()
  const target = word.trim().toLowerCase()
  const candidates = [target]
  for (const suffix of ["'s", 's', 'es', 'ed', 'ing', 'ly']) {
    if (target.endsWith(suffix) && target.length > suffix.length + 2) candidates.push(target.slice(0, -suffix.length))
  }
  if (target.endsWith('ies')) candidates.push(target.slice(0, -3) + 'y')
  let row = -1
  let best = Infinity
  let result
  function find(buffer, synonym) {
    const bytes = new Uint8Array(buffer)
    const reader = new DataView(buffer)
    const width = synonym ? 4 : dictionary.wide ? 12 : 8
    for (let i = 0, n = 0; i < bytes.length; n++) {
      const end = bytes.indexOf(0, i)
      if (end <= i || end + 1 + width > bytes.length) throw Error('Invalid dictionary index.')
      const rank = n === row ? 0 : candidates.indexOf(decoder.decode(bytes.subarray(i, end)).toLowerCase())
      const start = width === 12 ? Number(reader.getBigUint64(end + 1)) : reader.getUint32(end + 1)
      if (!synonym) {
        const size = reader.getUint32(end + width - 3)
        if (start + size > dictionary.data.byteLength) throw Error('Invalid dictionary offset.')
        if (rank >= 0 && rank < best) {
          result = decoder.decode(dictionary.data.slice(start, start + size)).replace(/<[^>]*>/g, '').replaceAll('\0', '\n')
          best = rank
          if (!rank) return
        }
      } else if (rank === 0) { row = start; return }
      i = end + 1 + width
    }
  }
  if (dictionary.synonyms) find(dictionary.synonyms, true)
  find(dictionary.index, false)
  return result || 'No definition found.'
}

export function dictionaries(action, entry) {
  return new Promise((resolve, reject) => {
    const db = indexedDB.open('crosspoint-dictionaries', 1)
    db.onupgradeneeded = () => db.result.createObjectStore('books', { keyPath: 'name' })
    db.onerror = () => reject(db.error)
    db.onsuccess = () => {
      const transaction = db.result.transaction('books', 'readwrite')
      const request = transaction.objectStore('books')[action](entry)
      transaction.oncomplete = () => resolve(request.result)
      transaction.onabort = () => reject(transaction.error)
      db.result.close()
    }
  })
}
