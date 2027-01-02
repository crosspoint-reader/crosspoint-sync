import { useEffect, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { t } from './i18n.js'
import { useNativeBack } from './tabbar.js'
import { Card } from './ui.jsx'

// Loaded only when this page opens, not with the app.
const files = import.meta.glob('./epub/fonts/*-OFL.txt', { query: '?raw', import: 'default' })

// The licenses of the fonts bundled with the EPUB reader.
export default function FontLicenses() {
  useNativeBack('#/settings')
  const [texts, setTexts] = useState([])
  useEffect(() => {
    Promise.all(Object.values(files).map((load) => load())).then(setTexts, () => {})
  }, [])
  return (
    <div className="max-w-2xl px-4 pt-6 pb-8 md:px-8 md:pt-6 lg:px-12">
      <div className="back-bar mb-6 flex h-11 items-center md:mb-0">
        <a href="#/settings" className="native-hide flex h-11 items-center gap-1.5 text-sm font-medium text-stone-500">
          <ArrowLeft className="size-4" /> {t('common.settings')}
        </a>
      </div>
      <h1 className="font-display text-[2.125rem]/11 font-semibold text-title md:mt-3 md:text-4xl">{t('settings.fontLicensesTitle')}</h1>
      {texts.map((text, i) => (
        <Card key={i} className="mt-4 p-4">
          <p className="text-xs/5 whitespace-pre-wrap wrap-anywhere text-stone-700">{text}</p>
        </Card>
      ))}
    </div>
  )
}
