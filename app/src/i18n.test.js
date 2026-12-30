// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import de from './locales/de.json'
import en from './locales/en.json'

afterEach(() => { localStorage.clear(); vi.unstubAllGlobals(); vi.resetModules() })
const start = async languages => {
  vi.stubGlobal('navigator', { languages })
  vi.resetModules()
  return import('./i18n.js')
}

it('uses the language of the device, a choice on the web, and English for the rest', async () => {
  expect((await start(['de-AT', 'en'])).t('common.cancel')).toBe('Abbrechen')
  expect((await start(['ja', 'de'])).language).toBe('de')
  expect((await start(['ja'])).t('common.cancel')).toBe('Cancel')
  localStorage.setItem('crosspoint-language', 'en')
  expect((await start(['de'])).language).toBe('en')
})

it('tells the weekdays apart in the German calendar', async () => {
  await start(['de'])
  const { WEEKDAYS, dayLabel } = await import('./WeekGrid.jsx')
  expect(WEEKDAYS.map(dayLabel)).toEqual(['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'])
})

// "books_one" and "books_few" belong to the same text.
const flat = (texts, path = '') => Object.entries(texts).flatMap(([key, value]) => typeof value === 'object' ? flat(value, `${path}${key}.`) : [[path + key, value]])
const names = value => [...new Set([...value.matchAll(/{{\s*(\w+)|<(\/?\w+)/g)].map(m => m[1] ?? m[2]))].filter(n => n !== 'count').sort()

it.each(Object.entries(import.meta.glob('./locales/*.json', { eager: true, import: 'default' })))('%s has the placeholders of the English texts', (path, { errors, ...texts }) => {
  const source = new Map(flat(en))
  for (const [key, value] of flat(texts)) {
    const english = source.get(key) ?? source.get(key.replace(/_(zero|one|two|few|many)$/, '_other'))
    expect(english, `${path}: ${key} is not in en.json`).toBeDefined()
    expect(names(value), `${path}: ${key}`).toEqual(names(english))
  }
})

it('German has every text', () => {
  const german = new Set(flat(de).map(([key]) => key))
  expect(flat(en).map(([key]) => key).filter(key => !german.has(key))).toEqual([])
})
