const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const HISTORY_PREFIX = 'crosspoint-book-sync:'
const historyKey = (host) => `${HISTORY_PREFIX}${host}`
const storedHistory = (host) => {
  try { return JSON.parse(localStorage.getItem(historyKey(host))) ?? {} } catch { return {} }
}
const storeHistory = (host, history) => {
  try { localStorage.setItem(historyKey(host), JSON.stringify(history)) } catch { /* retry on the next connection */ }
}

export function rememberSentBook(prefs, sourceName, actualName, { readHistory = () => storedHistory(prefs.host), writeHistory = (history) => storeHistory(prefs.host, history) } = {}) {
  if (!/\.(epub|md|txt)$/i.test(sourceName)) return
  const history = readHistory()
  const key = `manual:${sourceName}`
  writeHistory({ ...history, [key]: { name: actualName.normalize('NFC'), revision: (history[key]?.revision ?? 0) + 1 } })
}

export function forgetSentBook(prefs, sourceName, { readHistory = () => storedHistory(prefs.host), writeHistory = (history) => storeHistory(prefs.host, history) } = {}) {
  if (!/\.(epub|md|txt)$/i.test(sourceName)) return
  const history = { ...readHistory() }
  delete history[`manual:${sourceName}`]
  delete history[sourceName]
  writeHistory(history)
}

export function forgetSentBookEverywhere(sourceName) {
  if (!/\.(epub|md|txt)$/i.test(sourceName)) return
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(HISTORY_PREFIX)) forgetSentBook({ host: key.slice(HISTORY_PREFIX.length) }, sourceName)
    }
  } catch { /* storage unavailable */ }
}

export async function syncBooks({ base, prefs, session, now = new Date(), listFiles, downloads, sendBook, crossPaperEpub, readHistory = () => storedHistory(prefs.host), writeHistory = (history) => storeHistory(prefs.host, history), onProgress = () => {}, shouldContinue = () => true }) {
  if (!prefs.syncBooks) return { sent: [], failed: [] }

  // Finish the whole scan before sending: a failed directory listing must not
  // make a book already on the reader look missing.
  const scannedHistory = readHistory()
  const present = new Set()
  const visit = async (path) => {
    if (!shouldContinue()) return
    for (const file of await listFiles(base, path)) {
      if (!shouldContinue()) return
      if (file.isDirectory) await visit(path === '/' ? `/${file.name}` : `${path}/${file.name}`)
      else present.add(file.name.normalize('NFC'))
    }
  }
  await visit('/')

  const sent = []
  const failed = []
  const alreadyPresent = (name, key, fingerprint) => {
    const history = readHistory()
    const manual = history[`manual:${name}`]
    return present.has(name.normalize('NFC')) ||
      (manual && (present.has(manual.name) || manual.revision !== scannedHistory[`manual:${name}`]?.revision)) ||
      (history[key]?.fingerprint === fingerprint && present.has(history[key].name))
  }
  const send = async (source, key, fingerprint) => {
    if (!shouldContinue()) return
    const name = typeof source === 'string' ? source : source.name
    if (alreadyPresent(name, key, fingerprint)) return
    try {
      onProgress({ name, state: 'sending' })
      const result = await sendBook(source, prefs, (progress) => onProgress({ name, state: 'sending', progress }))
      if (result.skipped) throw new Error(result.skipped)
      const actualName = (result.name ?? name).normalize('NFC')
      present.add(actualName)
      writeHistory({ ...readHistory(), [key]: { fingerprint, name: actualName } })
      sent.push(name)
      onProgress({ name, state: 'done' })
    } catch (error) {
      failed.push({ name, error: error.message ?? String(error) })
      onProgress({ name, state: 'error', error: error.message ?? String(error) })
    }
  }

  for (const book of await downloads()) {
    if (!shouldContinue()) break
    if (/\.(epub|md|txt)$/i.test(book.name)) await send(book.name, book.name, `${book.size}:${book.added_ms}`)
  }

  if (shouldContinue() && prefs.syncCrossPaper && session) {
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const name = `CrossPaper ${month[now.getMonth()]} ${now.getDate()} ${now.getFullYear()}.epub`
    const key = `crosspaper:${date}`
    if (!alreadyPresent(name, key, date)) {
      try {
        const edition = await crossPaperEpub(session, 'today')
        if (shouldContinue()) await send(edition, key, date)
      } catch (error) {
        if (error.message === 'Nothing new to read yet.') return { sent, failed }
        failed.push({ name, error: error.message ?? String(error) })
        onProgress({ name, state: 'error', error: error.message ?? String(error) })
      }
    }
  }
  return { sent, failed }
}
