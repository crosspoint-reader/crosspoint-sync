// Widgets, Siri, the share screen and system dialogs can't read src/locales/*.json.
// `npm run i18n` writes the `native` texts of those files into the files iOS and Android read.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const app = join(dirname(fileURLToPath(import.meta.url)), '..')
const APPLE = 'src-tauri/gen/apple'
const PROJECT = `${APPLE}/crosspoint-sync-app.xcodeproj/project.pbxproj`
const RES = 'src-tauri/gen/android/app/src/main/res'
const read = path => readFileSync(join(app, path), 'utf8')

const flat = (texts, path = []) => Object.entries(texts ?? {}).flatMap(([key, value]) =>
  typeof value === 'object' ? flat(value, [...path, key]) : [[[...path, key].join('.'), value]])

// { days_one, days_other } becomes one text with two forms.
export function group(texts) {
  const out = new Map()
  for (const [path, value] of flat(texts)) {
    const [, key, form = ''] = path.match(/^(.*?)(?:_(zero|one|two|few|many|other))?$/)
    out.set(key, { ...out.get(key), [form]: value })
  }
  return out
}

// {{count, number}} is a whole number and {{name}} a text. They are numbered as in the English text.
const PLACEHOLDER = /{{(\w+)(, number)?}}/g
const placeholders = english => [...english.matchAll(PLACEHOLDER)].map(m => m[1])
function format(text, names, types, numbered = names.length > 1) {
  if (!names.length) return text
  return text.replaceAll('%', '%%').replace(PLACEHOLDER, (_, name, number) =>
    `%${numbered ? `${names.indexOf(name) + 1}$` : ''}${number ? types.number : types.text}`)
}

const IOS = { number: 'lld', text: '@' }
const unit = value => ({ stringUnit: { state: 'translated', value } })
const plural = (forms, write) => ({ variations: { plural: Object.fromEntries(Object.entries(forms).map(([form, text]) => [form, unit(write(text))])) } })
function iosText(forms, names) {
  if ('' in forms) return unit(format(forms[''], names, IOS))
  if (names.length === 1) return plural(forms, text => format(text, names, IOS))
  // With more than one value, iOS has to know which one decides the form.
  return { ...unit('%#@text@'), substitutions: { text: { argNum: names.indexOf('count') + 1, formatSpecifier: 'lld', ...plural(forms, text => format(text, names, IOS)) } } }
}
const catalog = strings => JSON.stringify({ sourceLanguage: 'en', strings, version: '1.0' }, null, 2) + '\n'

const ANDROID = { number: 'd', text: 's' }
const escape = text => text.replace(/[\\'"]/g, '\\$&').replace(/^[@?]/, '\\$&').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
function androidText(name, forms, names) {
  const write = text => escape(format(text, names, ANDROID))
  if ('' in forms) return `    <string name="${name}">${write(forms[''])}</string>\n`
  return `    <plurals name="${name}">\n${Object.entries(forms).map(([form, text]) => `        <item quantity="${form}">${write(text)}</item>\n`).join('')}    </plurals>\n`
}
// pt-BR is values-pt-rBR, zh-Hans is values-b+zh+Hans.
const androidFolder = code => code === 'en' ? 'values' : /^\w+(-[A-Z]{2})?$/.test(code) ? `values-${code.replace('-', '-r')}` : `values-b+${code.replaceAll('-', '+')}`

export function nativeFiles(languages) {
  const files = {}
  const codes = Object.keys(languages)
  const native = Object.fromEntries(codes.map(code => [code, languages[code].native ?? {}]))
  const english = native.en

  const ios = Object.fromEntries(codes.map(code => [code, group({ shared: native[code].shared, ios: native[code].ios })]))
  const strings = {}
  for (const [key, forms] of ios.en) {
    const source = forms[''] ?? forms.other
    const names = placeholders(source)
    // The English text is the key in Swift, so only its plural forms are written.
    const localizations = Object.fromEntries(codes.filter(code => ios[code].has(key) && (code !== 'en' || !('' in forms))).map(code => [code, iosText(ios[code].get(key), names)]))
    strings[format(source, names, IOS, false)] = { localizations }
  }
  files[`${APPLE}/Localizable.xcstrings`] = catalog(strings)
  files[`${APPLE}/crosspoint-sync-app_iOS/InfoPlist.xcstrings`] = catalog(Object.fromEntries(Object.keys(english.infoPlist).map(key => [key, {
    extractionState: 'manual',
    localizations: Object.fromEntries(codes.filter(code => native[code].infoPlist?.[key]).map(code => [code, unit(native[code].infoPlist[key])])),
  }])))
  files[PROJECT] = read(PROJECT).replace(/knownRegions = \([^)]*\)/, `knownRegions = (\n\t\t\t\t${['Base', ...codes].map(code => /^\w+$/.test(code) ? code : `"${code}"`).join(',\n\t\t\t\t')},\n\t\t\t)`)

  const source = group({ ...english.shared, ...english.android })
  for (const code of codes) {
    const texts = group({ ...native[code].shared, ...native[code].android })
    files[`${RES}/${androidFolder(code)}/texts.xml`] = `<!-- Written by scripts/native-texts.mjs from src/locales/${code}.json. -->\n<resources>\n${[...source].filter(([key]) => texts.has(key))
      .map(([key, forms]) => androidText(key, texts.get(key), placeholders(forms[''] ?? forms.other))).join('')}</resources>\n`
  }
  // Android offers these languages for the app in the system settings.
  files[`${RES}/xml/locales_config.xml`] = `<!-- Written by scripts/native-texts.mjs. -->\n<locale-config xmlns:android="http://schemas.android.com/apk/res/android">\n${codes.map(code => `    <locale android:name="${code}" />\n`).join('')}</locale-config>\n`
  return files
}

export const languages = () => Object.fromEntries(readdirSync(join(app, 'src/locales')).filter(name => name.endsWith('.json')).sort()
  .map(name => [name.slice(0, -'.json'.length), JSON.parse(read(`src/locales/${name}`))]))

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  for (const [path, text] of Object.entries(nativeFiles(languages()))) {
    mkdirSync(dirname(join(app, path)), { recursive: true })
    writeFileSync(join(app, path), text)
    console.log(path)
  }
}
