const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const HISTORY_PREFIX = 'crosspoint-book-sync:'
const historyKey = (host) => `${HISTORY_PREFIX}${host}`
const readerName = name => name.normalize('NFC').toLowerCase()
export const bookSyncReaderId = (prefs, status) => {
  if (typeof status?.deviceId === 'string' && status.deviceId.trim()) return status.deviceId.trim()
  const serial = typeof status?.serial === 'string' ? status.serial.trim() : ''
  if (serial && !/^(not found|unknown|n\/a)$/i.test(serial)) return `serial:${serial}`
  // crosspoint.local can resolve to different readers; IP keeps their histories separate.
  if (typeof status?.ip === 'string' && status.ip.trim()) return `ip:${status.ip.trim()}`
  return prefs.host
}
const storedHistory = (host) => {
  try { return JSON.parse(localStorage.getItem(historyKey(host))) ?? {} } catch { return {} }
}
const storeHistory = (host, history) => {
  try { localStorage.setItem(historyKey(host), JSON.stringify(history)) } catch { /* retry on the next connection */ }
}

export function rememberSentBook(prefs, sourceName, actualName, { readHistory = () => storedHistory(prefs.deviceId || prefs.host), writeHistory = (history) => storeHistory(prefs.deviceId || prefs.host, history) } = {}) {
  if (!/\.(epub|md|txt)$/i.test(sourceName)) return
  const history = readHistory()
  const key = `manual:${sourceName}`
  writeHistory({ ...history, [key]: { name: actualName.normalize('NFC') } })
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

// Every file on the SD card, in all folders but the reader's own.
export async function filesOnReader(base, listFiles, shouldContinue = () => true) {
  const found = []
  const visit = async (path) => {
    if (!shouldContinue()) return
    for (const file of await listFiles(base, path)) {
      if (!shouldContinue()) return
      if (file.isDirectory) {
        if (file.name !== '.crosspoint') await visit(path === '/' ? `/${file.name}` : `${path}/${file.name}`)
      } else found.push({ ...file, folder: path })
    }
  }
  await visit('/')
  return found
}

// The ones to read, by title: no hidden files, font licenses or text files the reader writes itself.
export const readableFiles = (files) => files
  .filter(({ name, folder }) => /\.(epub|xtch?|txt|md)$/i.test(name) && !/^(crash_report|reset_report|my clippings)\.txt$/i.test(name) && !/\/\.|^\/fonts(\/|$)/i.test(`${folder}/${name}`))
  .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))

// The books that are already among the reader's files, however they got there: id, or name without one -> its file there.
// phone: all EPUBs on this phone, downloaded or waiting, when books is only a part of them.
export async function booksOnReader({ files, status, prefs, books, phone = books, destinationName, readHistory = () => storedHistory(bookSyncReaderId(prefs, status)) }) {
  const names = new Map(files.map(file => [readerName(file.name), file]))
  const named = name => names.get(readerName(name ?? ''))
  // Another app may have named the file differently: the only EPUB of a size on both sides is taken for the same book.
  const bySize = all => {
    const sizes = new Map()
    for (const file of all) if (/\.epub$/i.test(file.name) && file.size > 0) sizes.set(file.size, sizes.has(file.size) ? null : file)
    return sizes
  }
  const there = bySize(files)
  const here = bySize(phone)
  const history = readHistory()
  const found = new Map()
  for (const { id, name, size } of books) {
    if (!/\.(epub|md|txt)$/i.test(name)) continue
    const file = named(name) ?? named(history[`manual:${name}`]?.name) ?? named(history[name]?.name)
      ?? named(await destinationName(name, prefs).catch(() => null)) // reads the whole EPUB, so only when needed
      ?? (/\.epub$/i.test(name) && here.get(size) && there.get(size))
    if (file) found.set(id ?? name, file)
  }
  return found
}

export async function syncBooks({ base, status, prefs, session, now = () => new Date(), listFiles, downloads, sendBook, crossPaperEpub, destinationName = async name => name, downloadGeneration = () => 0, readHistory = () => storedHistory(bookSyncReaderId(prefs, status)), writeHistory = (history) => storeHistory(bookSyncReaderId(prefs, status), history), onProgress = () => {}, shouldContinue = () => true }) {
  if (!prefs.syncBooks) return { sent: [], failed: [], crossPaperSatisfied: null }

  // Finish the whole scan before sending: a failed directory listing must not
  // make a book already on the reader look missing.
  const present = new Map((await filesOnReader(base, listFiles, shouldContinue)).map(file => [readerName(file.name), file.name.normalize('NFC')]))

  const sent = []
  const failed = []
  let crossPaperSatisfied = null
  const alreadyPresent = (name, key, fingerprint) => {
    const history = readHistory()
    if (present.has(readerName(name))) {
      writeHistory({ ...history, [key]: { fingerprint, name: present.get(readerName(name)) } })
      return true
    }
    return !!history[`manual:${name}`] || history[key]?.fingerprint === fingerprint
  }
  const send = async (source, key, fingerprint) => {
    if (!shouldContinue()) return
    const name = typeof source === 'string' ? source : source.name
    if (alreadyPresent(name, key, fingerprint)) return 'delivered'
    const generation = typeof source === 'string' ? downloadGeneration(name) : null
    const remember = actualName => {
      if (generation === null || downloadGeneration(name) === generation) {
        writeHistory({ ...readHistory(), [key]: { fingerprint, name: actualName } })
      }
    }
    try {
      if (typeof source === 'string') {
        const planned = await destinationName(name, prefs)
        if (!shouldContinue()) return
        if (alreadyPresent(name, key, fingerprint)) return 'delivered'
        const destination = planned?.normalize('NFC')
        if (destination && present.has(readerName(destination))) {
          remember(present.get(readerName(destination)))
          return 'delivered'
        }
      }
      onProgress({ name, state: 'sending' })
      const result = await sendBook(source, prefs, (progress) => onProgress({ name, state: 'sending', progress }))
      if (result.skipped) throw new Error(result.skipped)
      const actualName = (result.name ?? name).normalize('NFC')
      present.set(readerName(actualName), actualName)
      remember(actualName)
      sent.push(name)
      onProgress({ name, state: 'done' })
      return 'delivered'
    } catch (error) {
      const message = error.message ?? String(error)
      const existing = message.startsWith('Already on your reader: ') ? message.slice('Already on your reader: '.length).normalize('NFC') : null
      if (existing && present.has(readerName(existing))) {
        remember(present.get(readerName(existing)))
        onProgress({ name, state: 'done' })
        return 'delivered'
      }
      failed.push({ name, error: message })
      onProgress({ name, state: 'error', error: message })
      if (message.startsWith("Couldn't reach your reader:")) return 'disconnected'
    }
  }

  const retryKey = `crosspoint-book-sync-retry:${bookSyncReaderId(prefs, status)}`
  let retryBook = null
  try { retryBook = localStorage.getItem(retryKey) } catch { /* use download order */ }
  const available = await downloads()
  const ordered = retryBook
    ? [...available.filter(book => book.name !== retryBook), ...available.filter(book => book.name === retryBook)]
    : available
  let disconnected = false
  for (const book of ordered) {
    if (!shouldContinue()) break
    if (/\.(epub|md|txt)$/i.test(book.name)) {
      const outcome = await send(book.name, book.name, `${book.size}:${book.added_ms}`)
      if (outcome === 'disconnected') {
        try { localStorage.setItem(retryKey, book.name) } catch { /* retry in download order */ }
        disconnected = true
        break
      }
      if (book.name === retryBook && outcome === 'delivered') {
        try { localStorage.removeItem(retryKey) } catch { /* retry last next time */ }
      }
    }
  }

  if (!disconnected && shouldContinue() && prefs.syncCrossPaper && session) {
    const issueNow = typeof now === 'function' ? now() : now
    const date = `${issueNow.getFullYear()}-${String(issueNow.getMonth() + 1).padStart(2, '0')}-${String(issueNow.getDate()).padStart(2, '0')}`
    const name = `CrossPaper ${month[issueNow.getMonth()]} ${issueNow.getDate()} ${issueNow.getFullYear()}.epub`
    const key = `crosspaper:${date}`
    if (alreadyPresent(name, key, date)) {
      crossPaperSatisfied = name
    } else {
      try {
        const edition = await crossPaperEpub(session, date)
        if (shouldContinue()) {
          if (await send(edition, key, date) === 'delivered') crossPaperSatisfied = name
        }
      } catch (error) {
        if (error.message === 'Nothing new to read yet.') return { sent, failed, crossPaperSatisfied }
        failed.push({ name, error: error.message ?? String(error) })
        onProgress({ name, state: 'error', error: error.message ?? String(error) })
      }
    }
  }
  return { sent, failed, crossPaperSatisfied }
}
