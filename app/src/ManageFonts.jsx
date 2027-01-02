import { useEffect, useRef, useState } from 'react'
import { Loader2, Trash2, Type } from 'lucide-react'
import { deleteSavedFont } from './epub/preferences.jsx'
import { saveFontFiles, saveSystemFont, systemFonts } from './fonts/google.js'
import { findFont, fontDetails, isPrebuilt, savedFonts } from './fonts/saved.js'
import { t, translateError } from './i18n.js'
import { ActionSheet, AddButton, Card, EmptyState, filesOnly, notify } from './ui.jsx'

// The fonts saved on this phone: add your own files, or delete a family. ReaderFonts sends them to a reader.
export default function ManageFonts() {
  const picker = useRef(null)
  const [fonts, setFonts] = useState() // undefined while loading
  const [error, setError] = useState('')
  const [system, setSystem] = useState([]) // the fonts that came with an Android phone
  const [adding, setAdding] = useState('') // what is being added: a family of the phone, or 'files'
  const [deleting, setDeleting] = useState(null)
  const reload = () => savedFonts().then((list) => { setFonts(list); setError('') }, (e) => setError(translateError(e?.message || String(e))))
  useEffect(() => {
    reload()
    systemFonts().then(setSystem, () => {})
  }, [])

  async function add(what, save) {
    setAdding(what)
    try {
      const added = await save()
      notify({ title: t('fonts.savedFont', { name: added.map((f) => f.family).join(', ') }), detail: t('fonts.pickInBook') })
    } catch (e) {
      notify({ error: true, title: t('fonts.addFontsFailed'), detail: translateError(e?.message || String(e)) })
    } finally {
      await reload()
      setAdding('')
    }
  }

  return (
    <>
      <p className="mt-3 text-sm/6 text-stone-500">{t('fonts.manageNote')}</p>
      <input ref={picker} type="file" multiple className="hidden" aria-label={t('fonts.chooseFontFiles')} accept={filesOnly('.ttf,.otf')} onChange={(e) => {
        const files = [...e.target.files]
        e.target.value = ''
        if (files.length) add('files', () => saveFontFiles(files))
      }} />
      <Card className="mt-4 divide-y divide-stone-100">
        {error ? <p role="alert" className="px-5 py-4 text-sm text-red-600">{t('fonts.loadFailed', { reason: error })}</p>
          : !fonts ? <Loader2 aria-label={t('common.loading')} className="mx-auto my-6 size-5 motion-safe:animate-spin text-stone-400" />
          : !fonts.length ? <EmptyState compact icon={Type} title={t('fonts.noneSaved')} />
          : fonts.map((font) => (
            <div key={font.family} className="flex min-h-13 items-center gap-3 py-2 pr-2 pl-5">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-base text-stone-900">{font.family}</span>
                <span className="block text-xs/5 text-stone-500">{fontDetails(font)}</span>
              </span>
              <button type="button" disabled={!!adding} onClick={() => setDeleting(font.family)} aria-label={t('fonts.deleteNamed', { name: font.family })} className="grid size-11 shrink-0 place-items-center rounded-full text-stone-500 active:bg-stone-100 disabled:opacity-40">
                <Trash2 className="size-4" />
              </button>
            </div>
          ))}
      </Card>
      <AddButton busy={adding === 'files'} disabled={!!adding} onClick={() => picker.current.click()}>{adding === 'files' ? t('fonts.adding') : t('fonts.addFiles')}</AddButton>
      <p role="status" className="sr-only">{adding && t('fonts.adding')}</p>
      {system.length > 0 && <>
        <h2 className="mt-8 font-display text-xl font-semibold text-stone-900">{t('fonts.cameWithPhone')}</h2>
        <p className="mt-1 text-sm/6 text-stone-500">{t('fonts.cameWithPhoneNote')}</p>
        <Card className="mt-3 divide-y divide-stone-100">
          {system.map((font) => {
            const copy = findFont(fonts ?? [], font.family)
            const saved = !!copy && !isPrebuilt(copy) // a book cannot use a .cpfont
            return (
              <div key={font.family} className="flex min-h-13 items-center gap-3 py-1 pr-2 pl-5">
                <span className="min-w-0 flex-1 truncate text-base text-stone-900">{font.family}</span>
                <button type="button" disabled={!!adding || !fonts || saved} onClick={() => add(font.family, () => saveSystemFont(font))} aria-label={t(saved ? 'fonts.addedNamed' : 'fonts.addNamed', { name: font.family })} className={`grid h-11 min-w-11 shrink-0 place-items-center rounded-full px-3 text-sm font-semibold active:bg-stone-100 ${saved ? 'text-stone-500' : 'text-brand-600 disabled:opacity-50'}`}>
                  {adding === font.family ? <Loader2 aria-label={t('fonts.adding')} className="size-4 motion-safe:animate-spin" /> : saved ? t('fonts.added') : t('common.add')}
                </button>
              </div>
            )
          })}
        </Card>
      </>}
      {deleting && (
        <ActionSheet title={t('fonts.deleteTitle', { name: deleting })} actionLabel={t('common.delete')} pendingLabel={t('fonts.deleting')} danger onClose={() => setDeleting(null)} onConfirm={() => deleteSavedFont(deleting).then(reload)}>
          {t('fonts.deleteSavedText')}
        </ActionSheet>
      )}
    </>
  )
}
