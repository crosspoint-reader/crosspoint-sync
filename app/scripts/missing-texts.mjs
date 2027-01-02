// `npm run i18n:missing` lists the texts a language doesn't have yet. The app shows those in English.
import { group, languages } from './native-texts.mjs'

const { en, ...others } = languages()
for (const [code, texts] of Object.entries(others)) {
  const translated = group(texts)
  const plurals = new Intl.PluralRules(code).resolvedOptions().pluralCategories
  const missing = [...group(en)].flatMap(([key, forms]) =>
    ('' in forms ? [''] : plurals).filter(form => !(form in (translated.get(key) ?? {}))).map(form => form ? `${key}_${form}` : key))
  console.log(`${code}: ${missing.length} missing${missing.map(key => `\n  ${key}`).join('')}`)
}
