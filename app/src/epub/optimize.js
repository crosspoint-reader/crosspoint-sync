import { fileBytes } from '../api.js'
import { storeDocumentId } from './documentId.js'
import { readerFor, refreshReaders } from '../readers.js'

// Match the reader web UI's normal mode. Advanced crop/split/rotation stay off.
export const DEFAULT_QUALITY = 85

// Avoid inflating several books and allocating their canvases at once on phones.
let pending = Promise.resolve()

export function optimizeEpub(file, { device, quality = DEFAULT_QUALITY, onProgress = () => {}, signal, originalId } = {}) {
  const run = pending.then(async () => {
    signal?.throwIfAborted()
    const { convertEpub } = await import('./vendor/optimizer.js')
    await refreshReaders()
    const { width, height } = readerFor(device)
    const value = Number(quality)
    const options = { width, height, quality: Number.isFinite(value) ? Math.max(1, Math.min(95, Math.round(value))) : DEFAULT_QUALITY }
    onProgress({ stage: 'optimizing', done: 0, total: 100 })
    const bytes = Object.assign(await fileBytes(file), { name: file.name, size: file.size })
    const blob = await convertEpub(bytes, options, (done) => onProgress({ stage: 'optimizing', done, total: 100 }), signal,
      (log) => onProgress({ stage: 'optimizing', log }))
    const optimized = new File([blob], file.name, { type: 'application/epub+zip', lastModified: file.lastModified })
    // Optimizing changes the file's KOReader ID, so keep the original's for the sync server.
    if (!originalId) return optimized
    try {
      return await storeDocumentId(optimized, originalId)
    } catch {
      // The book still arrives, but the sync server will not know it.
      onProgress({ stage: 'optimizing', log: { tag: 'WARN', message: "Couldn't store the book's sync ID; reading progress will not sync for this book.", elapsed: 0 } })
      return optimized
    }
  })
  pending = run.catch(() => {})
  return run
}
