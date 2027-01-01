import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { isApp } from './api.js'
import { isIosApp } from './shareCard.js'

// Appearance: 'system' | 'light' | 'dark', remembered on this device. index.html
// applies the same choice before first paint; keep the two in step.
const KEY = 'crosspoint-theme'
// The page color of each, and of each paper: stone-50 in index.css.
const PAGE = { light: '#f6f6f8', dark: '#000000', White: '#ffffff', Cream: '#faf4e6', Sand: '#ebdfc6', Slate: '#2e3136', Black: '#000000' }
const media = () => window.matchMedia('(prefers-color-scheme: dark)')

export function loadTheme() {
  try {
    return localStorage.getItem(KEY) || 'system'
  } catch {
    return 'system'
  }
}

// The colors a book can be read in (index.css). Automatic is the app's own.
export const papers = ['Automatic', 'White', 'Cream', 'Sand', 'Slate', 'Black']
let paper = papers[0]
const books = [] // the open ones, each { paper }
// iOS shows the page the paper's brightness as the system's. This is the system's own, until iOS has taken the paper's back.
let system, released

const isDark = (pref) => pref === 'dark' || (pref === 'system' && (system ?? media().matches))
const isDarkPaper = (name) => name === 'Slate' || name === 'Black'

// For the parts of the page. The sheets over it keep the app's own colors.
export const paperColors = (name) => name === papers[0] ? {} : { 'data-paper': name, 'data-theme': isDarkPaper(name) ? 'dark' : 'light' }
export const paperPage = (name) => PAGE[name]

// The one in use, also when it could not be saved.
let theme
export function applyTheme(pref = theme ?? loadTheme()) {
  theme = pref
  const root = document.documentElement
  root.dataset.theme = isDark(pref) ? 'dark' : 'light'
  // Around the page and under the status bar: the paper, while a book is open.
  const own = paper === papers[0] || root.classList.contains('sheet-typing')
  const dark = own ? isDark(pref) : isDarkPaper(paper)
  const page = own ? PAGE[root.dataset.theme] : PAGE[paper]
  root.dataset.page = paper
  root.style.background = page
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', page)
  // Android: status/nav bars, WebView background and the next launch's splash.
  window.CrossPointTheme?.apply(pref, dark, page)
  // iOS: status bar text, native tab bar and keyboard (no-op elsewhere).
  if (isApp) invoke('set_appearance', { pref, paper: own ? null : dark ? 'dark' : 'light', page }).catch(() => {})
}

function setPaper() {
  const next = books.at(-1)?.paper ?? papers[0]
  if (next === paper) return
  if (paper === papers[0] && isIosApp()) system ??= media().matches
  paper = next
  applyTheme()
  clearTimeout(released)
  if (next === papers[0]) released = setTimeout(() => { system = undefined; applyTheme() }, 500)
}

// iOS tells when the system turns light or dark while it shows the page a paper's brightness (Reader.swift).
function follow({ detail }) {
  if (system === undefined) return
  system = detail
  applyTheme()
}

// A sheet that is typed in hides the page (Sheet in ui.jsx), and has the app's own colors around it.
export function hidePage(hidden) {
  document.documentElement.classList.toggle('sheet-typing', hidden)
  if (paper !== papers[0]) applyTheme()
}

// While a book is open, the status bar and the space around the page have its paper's colors.
// A shared book can open over another one. The last one still open decides.
export function usePaper(name) {
  const book = useRef({}).current
  useLayoutEffect(() => {
    books.push(book)
    window.addEventListener('crosspoint-appearance', follow) // stays, as that can also be just after a book closed
    return () => {
      books.splice(books.indexOf(book), 1)
      setPaper()
    }
  }, [book])
  useLayoutEffect(() => {
    book.paper = name
    setPaper()
  }, [book, name])
}

export function useTheme() {
  const [pref, setPref] = useState(loadTheme)
  useEffect(() => {
    applyTheme(pref)
    if (pref !== 'system') return
    const on = () => applyTheme('system')
    const query = media()
    query.addEventListener('change', on)
    return () => query.removeEventListener('change', on)
  }, [pref])
  const set = (next) => {
    try {
      localStorage.setItem(KEY, next)
    } catch {
      // this session only
    }
    setPref(next)
  }
  return [pref, set]
}
