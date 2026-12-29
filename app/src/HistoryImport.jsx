import { useId, useRef, useState } from 'react'
import { api } from './api.js'
import { useNativeSheet } from './nativeSheet.js'
import { t, translateError } from './i18n.js'
import { Card, notify, Sheet, STATUS } from './ui.jsx'

const HELP = [
  [t('history.help.file'), t('history.help.fileText')],
  [t('history.help.effect'), t('history.help.effectText')],
  [t('history.help.again'), t('history.help.againText')],
]

function HowItWorks({ onClose }) {
  const title = t('history.howItWorks')
  const native = useNativeSheet(useId(), {
    title, rows: HELP.flatMap(([label, detail], i) => [
      { id: `gap-${i}`, kind: 'section' },
      { id: `help-${i}`, kind: 'info', label, detail },
    ]).slice(1),
  }, { onDismiss: onClose })
  if (native) return null
  return (
    <Sheet title={title} onClose={onClose}>
      {HELP.map(([label, detail]) => <Card key={label} className="mt-3 p-4">
        {/* The fold around the import hides its h3s. */}
        <h3 className="block! font-semibold text-stone-900">{label}</h3>
        <p className="mt-1 whitespace-pre-line text-sm/6 text-stone-600">{detail}</p>
      </Card>)}
    </Sheet>
  )
}

export default function HistoryImport({ session }) {
  const input = useRef(null)
  const [file, setFile] = useState(null)
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  const [preview, setPreview] = useState(null)
  const [finishes, setFinishes] = useState({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [help, setHelp] = useState(false)
  const button = 'min-h-11 rounded-xl bg-stone-100 px-4 text-sm font-semibold text-stone-800 disabled:opacity-50'

  async function review() {
    setBusy(true)
    setError(null)
    try {
      if (file.size > 50 * 1024 * 1024) throw new Error(t('history.fileTooLarge'))
      const result = await api.importHistory(session, file, timezone)
      setFinishes(Object.fromEntries(result.books.map(b => result.kind === 'tracker'
        ? [b.source_id, { target: b.target, status: b.status, start_date: b.start_date, finished_date: b.finished_date }]
        : [b.document, b.completed ? b.finished_date : null])))
      setPreview(result)
    } catch (e) { setError(translateError(e.message)) }
    finally { setBusy(false) }
  }
  async function importBooks() {
    setBusy(true)
    setError(null)
    try {
      const result = await api.importHistory(session, file, timezone, finishes)
      notify({ title: t('history.imported', { count: result.books }), detail: preview.kind === 'tracker' ? t('history.skipped', { count: result.skipped }) : t('history.preserved', { count: result.preserved_history }) })
      location.hash = '#/'
      location.reload()
    } catch (e) { setError(translateError(e.message)); setBusy(false) }
  }

  return (
    <Card className="mt-3 space-y-3 p-4">
      <h3 className="font-semibold text-stone-900">{t('history.title')}</h3>
      <p className="text-sm text-stone-500">{t('history.intro')}</p>
      <button type="button" aria-haspopup="dialog" className="-mt-4 mb-1 block min-h-11 text-sm font-semibold text-brand-600" onClick={() => setHelp(true)}>{t('history.howItWorks')}</button>
      {help && <HowItWorks onClose={() => setHelp(false)} />}
      <fieldset disabled={busy} className="space-y-3 disabled:opacity-60">
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className={button} onClick={() => input.current.click()}>{t('history.chooseFile')}</button>
          <span className="min-w-0 break-all text-sm text-stone-500" role="status">{file?.name || t('history.noFile')}</span>
          {/* No accept filter: iOS greys out extensions it doesn't know, like KOReader's statistics.sqlite3.
              The server recognizes the file by its contents and explains anything it can't read. */}
          <input ref={input} type="file" aria-label={t('history.file')} className="hidden" onChange={e => { setFile(e.target.files?.[0] || null); setPreview(null); setError(null) }} />
        </div>
        <label className="block text-sm font-medium text-stone-700">
          {t('history.timezone')}
          <input value={timezone} onChange={e => { setTimezone(e.target.value); setPreview(null) }} placeholder="America/New_York" className="mt-1 block min-h-11 w-full rounded-xl bg-surface px-3 ring-1 ring-stone-950/10" />
        </label>
        {!preview && <button type="button" className={button} disabled={!file || !timezone} onClick={review}>{busy ? t('history.readingFile') : t('history.review')}</button>}
        {preview && <>
          {preview.kind === 'tracker' ? <>
            <p className="text-sm text-stone-700">{t('history.toReview', { source: preview.source, count: preview.books.length })}</p>
            <p className="text-sm text-stone-500">{t('history.trackerNote')}</p>
            {preview.warnings.map(w => <p key={w} className="text-sm text-amber-800">{translateError(w)}</p>)}
            <div className="max-h-96 space-y-3 overflow-y-auto rounded-xl border border-stone-200 p-3">
              {preview.books.map(b => <TrackerRow key={b.source_id} book={b} library={preview.library} choice={finishes[b.source_id]} onChange={choice => setFinishes({ ...finishes, [b.source_id]: choice })} />)}
            </div>
          </> : <>
          <p className="text-sm text-stone-700">{t('history.books', { count: preview.books.length })} · {t('history.finishedCount', { count: Object.values(finishes).filter(Boolean).length })} · {t('history.existingCount', { count: preview.books.filter(b => b.existing_history).length })}</p>
          {preview.adjusted_records > 0 && <p role="status" className="text-sm text-amber-700">{t('history.adjusted', { count: preview.adjusted_records })}</p>}
          {preview.skipped_records > 0 && <p role="status" className="text-sm text-amber-700">{t('history.skippedRecords', { count: preview.skipped_records, noPages: preview.skipped_reasons?.unknown_page_count || 0, noTime: preview.skipped_reasons?.nonpositive_duration || 0 })}</p>}
          <p className="text-sm text-stone-500">{t('history.reviewNote')}</p>
          <div className="max-h-96 space-y-3 overflow-y-auto rounded-xl border border-stone-200 p-3">
            {preview.books.map(b => <div key={b.document} className="space-y-1 border-b border-stone-100 pb-3 last:border-0">
              <p className="text-sm font-medium text-stone-900">{b.title}</p>
              <p className="text-xs text-stone-500">{b.author}{b.existing_history ? ` · ${t('history.statsKept')}` : ` · ${t('history.records', { count: b.records })}`}</p>
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input type="checkbox" checked={b.existing_history || b.status != null ? b.completed : finishes[b.document] !== null} disabled={b.existing_history || b.status != null} onChange={e => setFinishes({ ...finishes, [b.document]: e.target.checked ? b.finished_date || b.start_date || new Date().toISOString().slice(0, 10) : null })} />
                {t('history.finishedBook', { title: b.title })}
              </label>
              {finishes[b.document] !== null && <label className="block text-sm text-stone-700">
                {t('history.finishDateBook', { title: b.title })}
                <input type="date" required min={b.start_date || undefined} value={finishes[b.document]} disabled={b.existing_history || b.status != null} onChange={e => setFinishes({ ...finishes, [b.document]: e.target.value })} className="mt-1 block min-h-11 rounded-lg bg-surface px-2 ring-1 ring-stone-950/10" />
              </label>}
            </div>)}
          </div>
          </>}
          <button type="button" className={button} disabled={!preview.books.length || Object.values(finishes).some(v => preview.kind === 'tracker' ? v.target === '' : v === '')} onClick={importBooks}>{busy ? t('history.importing') : t('history.importBooks', { count: preview.kind === 'tracker' ? Object.values(finishes).filter(v => v.target !== null).length : preview.books.length })}</button>
        </>}
      </fieldset>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    </Card>
  )
}

function TrackerRow({ book, library, choice, onChange }) {
  const [query, setQuery] = useState('')
  const matches = query ? library.filter(b => `${b.title} ${b.author}`.toLowerCase().includes(query.toLowerCase())).slice(0, 20) : book.candidates
  const selected = library.find(b => b.document === choice.target)
  const options = selected && !matches.some(b => b.document === selected.document) ? [selected, ...matches] : matches
  const field = 'mt-1 block min-h-11 w-full rounded-lg bg-surface px-2 text-sm ring-1 ring-stone-950/10'
  const update = patch => onChange({ ...choice, ...patch })
  return <div className="space-y-2 border-b border-stone-100 pb-4 last:border-0">
    <p className="text-sm font-medium text-stone-900">{book.title}</p>
    <p className="text-xs text-stone-500">{book.author}{book.isbn ? ` · ISBN ${book.isbn}` : ''}{book.user_rating != null ? ` · ${t('history.rating', { rating: book.user_rating })}` : ''}</p>
    {!book.locked && <label className="block text-sm">{t('history.searchFor', { title: book.title })}
      <input value={query} onChange={e => setQuery(e.target.value)} className={field} type="search" />
    </label>}
    <label className="block text-sm">{t('history.destination', { title: book.title })}
      <select value={choice.target === null ? 'skip' : choice.target} disabled={book.locked} onChange={e => update({ target: e.target.value === 'skip' ? null : e.target.value })} className={field}>
        <option value="" disabled>{t('history.chooseMatch')}</option>
        <option value="new">{t('history.createBook')}</option>
        <option value="skip">{t('history.skipBook')}</option>
        {options.map(b => <option key={b.document} value={b.document}>{b.title || t('history.untitled')}{b.author ? ` — ${b.author}` : ''}</option>)}
      </select>
    </label>
    {book.locked && <p className="text-xs text-stone-500">{t('history.locked')}</p>}
    {choice.target !== null && <>
      <label className="block text-sm">{t('history.statusFor', { title: book.title })}
        <select value={choice.status} onChange={e => update({ status: e.target.value, finished_date: e.target.value === 'finished' ? choice.finished_date : null })} className={field}>
          {STATUS.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
      </label>
      <label className="block text-sm">{t('history.startDateFor', { title: book.title })}
        <input type="date" value={choice.start_date || ''} onChange={e => update({ start_date: e.target.value || null })} className={field} />
      </label>
      {choice.status === 'finished' && <label className="block text-sm">{t('history.finishDateFor', { title: book.title })}
        <input type="date" min={choice.start_date || undefined} value={choice.finished_date || ''} onChange={e => update({ finished_date: e.target.value || null })} className={field} />
      </label>}
    </>}
  </div>
}
