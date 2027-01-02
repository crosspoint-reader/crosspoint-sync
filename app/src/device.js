import { invoke } from '@tauri-apps/api/core'
import { http, isApp } from './api.js'
import { plainError } from './connection.js'
import { DEFAULT_QUALITY } from './epub/optimize.js'
import { t } from './i18n.js'

// CrossPoint's on-device file server (File Transfer screen). Same protocol
// common-stacks uses: GET /api/status, GET /api/files?path=, POST /upload?path=.
export const DEFAULT_HOST = 'crosspoint.local'
export const EXTENSIONS = ['epub', 'md', 'txt', 'acsm']

const ext = (name) => name.split('.').pop().toLowerCase()
export const isBook = (file) => EXTENSIONS.includes(ext(file.name))

// Resolve crosspoint.local ourselves: Android's system resolver can't.
async function baseUrl(host) {
  const url = new URL(`http://${host.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '') || DEFAULT_HOST}`)
  if (isApp && url.hostname.endsWith('.local')) {
    const ip = await invoke('resolve_local', { host: url.hostname })
    if (ip) url.hostname = ip
  }
  return url.origin
}

export async function connect(host) {
  const base = await baseUrl(host)
  const res = await http(`${base}/api/status?plugin=crosspoint-sync`, { signal: AbortSignal.timeout(6000) })
  if (!res.ok) throw new Error(t('device.notAReader', { host }))
  return { base, status: await res.json() }
}

export async function folders(base, path = '/') {
  const res = await http(`${base}/api/files?path=${encodeURIComponent(path)}`, { signal: AbortSignal.timeout(8000) })
  if (!res.ok) return []
  return (await res.json()).filter((f) => f.isDirectory).map((f) => f.name).sort()
}

// Reader settings shared by Send and Browse.
const PREFS = 'crosspoint-device'
const DEFAULTS = { host: DEFAULT_HOST, folder: '/', optimize: false, quality: DEFAULT_QUALITY, fixMetadata: false, renameFromMetadata: false, syncBooks: false, syncCrossPaper: false }
export function loadDevicePrefs() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(PREFS)) }
  } catch {
    return DEFAULTS
  }
}
export function saveDevicePrefs(p) {
  try {
    localStorage.setItem(PREFS, JSON.stringify(p))
  } catch {
    // per-device convenience only
  }
}

// File manager: the same endpoints CrossPoint's own web page uses.
export async function listFiles(base, path = '/', includeHidden = false) {
  const res = await http(`${base}/api/files?path=${encodeURIComponent(path)}`, { signal: AbortSignal.timeout(10000) })
  if (!res.ok) throw new Error(t('device.openFailed', { path }))
  return (await res.json())
    .filter((f) => includeHidden || !f.name.startsWith('.'))
    .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name, undefined, { numeric: true }))
}

async function post(base, endpoint, fields) {
  const res = await http(`${base}/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  })
  if (!res.ok) throw new Error(plainError((await res.text()).trim()) || t(`device.failed.${endpoint}`))
}

export const joinPath = (dir, name) => (dir === '/' ? `/${name}` : `${dir}/${name}`)
export const renameFile = (base, path, name) => post(base, 'rename', { path, name })
export const makeFolder = (base, path, name) => post(base, 'mkdir', { path, name })
export const deleteFiles = (base, paths) => post(base, 'delete', { paths: JSON.stringify(paths) })

// SD-card fonts (CrossPoint and CrossInk share these endpoints). null = firmware without the font API.
export async function listFonts(base) {
  const res = await http(`${base}/api/fonts`, { signal: AbortSignal.timeout(8000) })
  return res.ok ? (await res.json()).families : null
}
export async function uploadFont(base, family, file) {
  const body = new FormData()
  body.append('family', family)
  body.append('file', new Blob([file.data]), file.name)
  const res = await http(`${base}/api/fonts/upload`, { method: 'POST', body })
  if (!res.ok) throw new Error(plainError((await res.text()).trim()) || t('device.uploadFailed', { name: file.name }))
}
export async function deleteFont(base, family) {
  const res = await http(`${base}/api/fonts/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ family }),
  })
  if (!res.ok) throw new Error(plainError((await res.text()).trim()) || t('device.deleteFailed', { name: family }))
}

// TrueType families go straight into /fonts/<family>/ (readers with external RAM load them as-is).
export const uploadTrueType = (base, family, file) => uploadTo(base, `/fonts/${family}/${file.name}`, file.data)

// Write one file, creating its folders. Replaces an existing file (newer firmware refuses without overwrite=1).
export async function uploadTo(base, path, data) {
  const parts = path.split('/').filter(Boolean)
  const name = parts.pop()
  // Hidden folders can't be created over HTTP; the reader makes /.crosspoint itself.
  for (let i = 0; i < parts.length; i++) if (!parts[i].startsWith('.')) await makeFolder(base, `/${parts.slice(0, i).join('/')}`, parts[i]).catch(() => {}) // already exists
  const body = new FormData()
  body.append('file', new Blob([data]), name)
  const res = await http(`${base}/upload?path=${encodeURIComponent(`/${parts.join('/')}`)}&overwrite=1`, { method: 'POST', body })
  if (!res.ok) throw new Error(plainError((await res.text()).trim()) || t('device.uploadFailed', { name }))
}

async function downloadFile(base, path) {
  const res = await http(`${base}/download?path=${encodeURIComponent(path)}`, { signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw Object.assign(new Error(t('device.readFailed', { path })), { status: res.status })
  return res
}

export async function readBytes(base, path) {
  return new Uint8Array(await (await downloadFile(base, path)).arrayBuffer())
}

export async function readText(base, path) {
  const res = await downloadFile(base, path)
  return res.text()
}

export async function listReaderSettings(base) {
  const res = await http(`${base}/api/settings`, { signal: AbortSignal.timeout(20000) })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(t('device.settingsLoadFailed', { status: res.status }))
  const items = await res.json()
  if (!Array.isArray(items) || !items.every(item => item && typeof item.key === 'string' && typeof item.name === 'string' && typeof item.type === 'string')) {
    throw new Error(t('device.settingsInvalid'))
  }
  return items
}

export async function updateReaderSettings(base, patch) {
  const res = await http(`${base}/api/settings`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
    signal: AbortSignal.timeout(20000),
  })
  if (!res.ok) throw new Error(plainError((await res.text()).trim()) || t('device.settingsSaveFailed', { status: res.status }))
}
