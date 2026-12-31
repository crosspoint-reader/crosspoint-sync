import i18next from 'i18next'
import { initReactI18next } from 'react-i18next'

// One file per language, read before anything is drawn, so t() also works outside components.
const files = Object.fromEntries(Object.entries(import.meta.glob('./locales/*.json', { eager: true, import: 'default' }))
  .map(([path, texts]) => [path.slice('./locales/'.length, -'.json'.length), texts]))
export const languages = Object.keys(files)

// Only the web version offers a choice. The apps follow the system settings.
const KEY = 'crosspoint-language'
export function savedLanguage() {
  try {
    return localStorage.getItem(KEY) || ''
  } catch {
    return ''
  }
}
export function setLanguage(code) {
  if (code) localStorage.setItem(KEY, code)
  else localStorage.removeItem(KEY)
  location.reload()
}

function pick() {
  for (const wanted of [savedLanguage(), ...(globalThis.navigator?.languages ?? [])]) {
    const match = [wanted, wanted.split('-')[0]].find(code => languages.includes(code))
    if (match) return match
  }
  return 'en'
}
export const language = pick()
// Some modules also run in a worker, which has no page.
if (globalThis.document) {
  document.documentElement.lang = language
  // Not while something is being written: the text would be lost.
  window.addEventListener('languagechange', () => { if (pick() !== language && !document.querySelector('textarea, input:focus')) location.reload() })
}

i18next.use(initReactI18next).init({
  lng: language,
  fallbackLng: 'en',
  resources: Object.fromEntries(Object.entries(files).map(([code, texts]) => [code, { translation: texts }])),
  initAsync: false,
  interpolation: { escapeValue: false },
})
export const t = i18next.t.bind(i18next)

// For dates and numbers: the device's own formats, unless it uses another language than the app.
export const locale = new Intl.DateTimeFormat().resolvedOptions().locale.split('-')[0] === language ? undefined : language
i18next.services.formatter.add('number', value => value.toLocaleString(locale))

// The server and the Rust code answer in English. `errors` holds the translation of their messages.
export const translateError = message => files[language].errors?.[message] ?? message
