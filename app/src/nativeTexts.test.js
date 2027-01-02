import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { languages, nativeFiles } from '../scripts/native-texts.mjs'

const RES = 'src-tauri/gen/android/app/src/main/res'
const APPLE = 'src-tauri/gen/apple'

it('the iOS and Android files are up to date (npm run i18n)', () => {
  for (const [path, text] of Object.entries(nativeFiles(languages()))) {
    expect(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8') === text, path).toBe(true)
  }
})

it('writes placeholders and plurals the way each system reads them', () => {
  const files = nativeFiles({
    en: { native: {
      shared: { time_one: '{{count, number}}-day streak · {{hours, number}}h', time_other: '{{count, number}}-day streak · {{hours, number}}h' },
      android: { save: "Couldn't save {{name}}" },
      ios: { widget: { of: '{{done, number}} of {{all, number}}', percent: '{{percent, number}}%' } },
      infoPlist: { 'EPUB book': 'EPUB book' },
    } },
    'pt-BR': { native: {
      shared: { time_one: '{{hours, number}} h em {{count, number}} dia', time_other: '{{hours, number}} h em {{count, number}} dias' },
      android: { save: 'R&B: {{name}}' },
      ios: { widget: { of: 'de {{all, number}}: {{done, number}}' } },
    } },
  })
  const { strings } = JSON.parse(files[`${APPLE}/Localizable.xcstrings`])
  expect(strings['%lld of %lld'].localizations['pt-BR'].stringUnit.value).toBe('de %2$lld: %1$lld')
  expect(strings['%lld%%'].localizations).toEqual({}) // not translated: iOS shows the key
  const { text } = strings['%lld-day streak · %lldh'].localizations['pt-BR'].substitutions
  expect([text.argNum, text.variations.plural.one.stringUnit.value]).toEqual([1, '%2$lld h em %1$lld dia'])
  expect(files[`${RES}/values/texts.xml`]).toContain("<string name=\"save\">Couldn\\'t save %s</string>")
  expect(files[`${RES}/values-pt-rBR/texts.xml`]).toContain('<string name="save">R&amp;B: %s</string>')
  expect(files[`${RES}/values-pt-rBR/texts.xml`]).toContain('<item quantity="other">%2$d h em %1$d dias</item>')
  expect(files[`${APPLE}/crosspoint-sync-app.xcodeproj/project.pbxproj`]).toContain('"pt-BR",')
  expect(files[`${RES}/xml/locales_config.xml`]).toContain('<locale android:name="pt-BR" />')
})
