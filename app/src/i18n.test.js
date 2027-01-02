// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import en from './locales/en.json'

afterEach(() => { localStorage.clear(); vi.unstubAllGlobals(); vi.resetModules() })
const start = async languages => {
  vi.stubGlobal('navigator', { languages })
  vi.resetModules()
  return import('./i18n.js')
}

it('uses the language of the device, a choice on the web, and English for the rest', async () => {
  expect((await start(['de-AT', 'en'])).t('common.cancel')).toBe('Abbrechen')
  expect((await start(['hu-HU', 'en'])).t('common.cancel')).toBe('Mégse')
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

it('tells the weekdays apart in Hungarian', async () => {
  await start(['hu-HU'])
  const { WEEKDAYS, dayLabel } = await import('./WeekGrid.jsx')
  expect(WEEKDAYS.map(dayLabel)).toEqual(['H', 'K', 'Sze', 'Cs', 'P', 'Szo', 'V'])
})

it('closes a shared French quote once, before the note', async () => {
  await start(['fr'])
  const { shareText } = await import('./shareCard.js')
  expect(shareText({ quote: 'Un passage', title: 'Titre', author: 'Auteur', note: 'Ma note' }).match(/»/g)).toHaveLength(1)
})

it('keeps a long French quote within the limit', async () => {
  await start(['fr'])
  const { shareText } = await import('./shareCard.js')
  expect(shareText({ quote: 'x'.repeat(400), title: 'Titre', author: 'Auteur' }, 280)).toHaveLength(280)
})

// "books_one" and "books_few" belong to the same text.
const flat = (texts, path = '') => Object.entries(texts).flatMap(([key, value]) => typeof value === 'object' ? flat(value, `${path}${key}.`) : [[path + key, value]])
const names = value => [...new Set([...value.matchAll(/{{\s*(\w+)|<(\/?\w+)/g)].map(m => m[1] ?? m[2]))].sort()

it.each(Object.entries(import.meta.glob('./locales/*.json', { eager: true, import: 'default' })))('%s has the placeholders of the English texts', (path, texts) => {
  const source = new Map(flat(en))
  for (const [key, value] of flat(texts)) {
    const english = source.get(key) ?? source.get(key.replace(/_(zero|one|two|few|many)$/, '_other'))
    expect(english, `${path}: ${key} is not in en.json`).toBeDefined()
    expect(names(value), `${path}: ${key}`).toEqual(names(english))
  }
})

it('English error messages are the same on both sides', () => {
  expect(Object.entries(en.errors).filter(([message, text]) => message !== text)).toEqual([])
})
