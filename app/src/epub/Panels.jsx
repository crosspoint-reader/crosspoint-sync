import { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, Pencil, Trash2 } from 'lucide-react'
import { Sheet, filesOnly } from '../ui.jsx'
import { nativeSheets, useNativeSheet } from '../nativeSheet.js'
import { t } from '../i18n.js'
import { Preferences, fontLabels, preferenceRows, preferenceValue } from './preferences.jsx'
import { saves } from '../fonts/saved.js'
import { spine } from './read.js'

export const panelTitles = { Appearance: t('reading.appearance'), Contents: t('reading.contents'), Search: t('common.search'), Bookmarks: t('reading.bookmarks'), 'Links and footnotes': t('reading.links') }
const action = 'min-h-11 text-sm font-semibold text-brand-700 disabled:opacity-50'
const field = 'h-11 min-w-0 flex-1 rounded-xl bg-surface px-3 text-base ring-1 ring-stone-950/10'

const number = text => +text.replace(',', '.') // a native keyboard types the region's decimal comma
const percentOk = text => text.trim() !== '' && number(text) >= 0 && number(text) <= 100
const markLabel = item => item.name || item.summary || t('reading.bookmark')
const percentLabel = item => t('reading.percent', { value: Math.round(item.percentage * 100) })
const indent = entry => Math.min(entry.level ?? 0, 4) * 20 // px, for a chapter inside another one
const hitDetail = hit => `${hit.label} · ${percentLabel(hit.position)}`
const nameFits = name => new TextEncoder().encode(name).length <= 128

function MarkRow({ item, edit, go }) {
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(item.name || '')
  const label = markLabel(item)
  return <div className="flex items-center gap-1 border-b border-stone-200 py-2">
    {editing ? <form className="flex min-w-0 flex-1 gap-2" onSubmit={e => { e.preventDefault(); edit({ ...item, name }); setEditing(false) }}>
      <input aria-label={t('reading.bookmarkName')} autoFocus value={name} onChange={e => setName(e.target.value)} className={field} />
      <button className={action} disabled={!nameFits(name)}>{t('common.save')}</button>
    </form> : <>
      <button className="min-h-11 min-w-0 flex-1 text-left text-sm wrap-anywhere" onClick={() => go(item)}>
        <span className="line-clamp-3">{label}</span>
        <span className="text-xs text-stone-500">{percentLabel(item)}</span>
      </button>
      <button aria-label={t('reading.renameBookmark')} className="grid size-11 place-items-center" onClick={() => { setName(item.name || ''); setEditing(true) }}><Pencil className="size-4" /></button>
    </>}
    <button aria-label={t('reading.removeBookmark')} className="grid size-11 place-items-center" onClick={() => edit({ id: item.id, deleted: 1 })}><Trash2 className="size-4" /></button>
  </div>
}

function Preview({ link, book, go }) {
  const [text, setText] = useState('')
  return <div className="border-b border-stone-200 py-2">
    <div className="flex items-center gap-2">
      <button className="min-h-11 flex-1 text-left" onClick={() => go(link)}>{link.label}</button>
      <button aria-label={t('reading.preview')} aria-expanded={!!text} className="grid size-11 shrink-0 place-items-center text-stone-500" onClick={async () => {
        if (text) return setText('')
        try { setText(await book.preview(link)) } catch (e) { setText(e.message) }
      }}><ChevronDown className={`size-5 motion-safe:transition-transform ${text ? 'rotate-180' : ''}`} /></button>
    </div>
    {text && <p className="mb-2 text-sm/6 whitespace-pre-wrap">{text}</p>}
  </div>
}

// Each reader panel opens as the app's bottom sheet, or the native sheet on iPhone.
export default function Panels({ panel, close, book, entry: current, links, go, prefs, fonts, added, addFonts, change, bookmarks, edit, search, duo }) {
  const [percent, setPercent] = useState('')
  const [more, setMore] = useState(false)
  const [labels, setLabels] = useState()
  const picker = useRef(null)
  // A font can be replaced by another one of the same name.
  const fontKey = fonts.map(family => family + '/' + saves[family]).join('\n')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- fonts is a new array on every render
  useEffect(() => {
    if (!nativeSheets() || panel !== 'Appearance') return
    let open = true
    fontLabels(fonts, setLabels, () => open)
    return () => { open = false }
  }, [panel, fontKey])
  // Native only: a link's preview { link, text }, or a bookmark { mark, name } with rename and remove.
  const [page, setPage] = useState(null)
  const goPercent = text => {
    const percentage = number(text) / 100
    go({ index: spine({ percentage }, book.ends), position: { percentage } })
  }
  const goHit = hit => {
    search.opened.current = hit.from
    go({ index: hit.index, position: hit.position, found: hit })
  }
  // The list goes on at the result opened last.
  const last = useRef(null)
  useEffect(() => { last.current?.focus() }, []) // the focus scrolls to it
  const mark = page?.mark && bookmarks.find(b => b.id === page.mark.id)
  const rows = !nativeSheets() ? [] : page?.link ? [
    { id: 'preview', kind: 'text', label: page.text ?? '' },
    { id: 'go', label: page.link.label },
  ] : mark ? [
    { id: 'go', label: markLabel(mark), detail: percentLabel(mark) },
    { id: 'name', kind: 'textfield', label: t('reading.bookmarkName'), value: page.name },
    { id: 'save', kind: 'submit', check: true, label: t('common.save'), disabled: !nameFits(page.name) },
    { id: 'remove', label: t('reading.removeBookmark'), destructive: true, button: true },
  ] : panel === 'Appearance' ? preferenceRows(prefs, fonts, duo, labels, added)
    : panel === 'Contents' ? [
      { id: 'percent', kind: 'textfield', label: t('reading.bookPercentage'), placeholder: t('reading.bookPercentage'), value: percent, keyboard: 'decimal', actionLabel: t('reading.goToPercent') },
      ...book.toc.map((entry, i) => ({ id: 'toc-' + i, label: entry.label, indent: indent(entry) || undefined, ...(entry === current && { sfSymbol: 'checkmark' }) })),
    ]
    : panel === 'Search' ? [
      { id: 'query', kind: 'search', label: t('reading.search.field'), placeholder: t('reading.search.field'), value: search.query, keyboard: 'plain', focus: search.focus },
      ...(search.message ? [{ id: 'status', kind: 'text', label: search.message }] : []),
      ...search.hits.map(hit => ({ id: 'hit-' + hit.from, parts: [hit.before, hit.match, hit.after], detail: hitDetail(hit), show: hit.from === search.opened.current || undefined })),
    ]
    : panel === 'Links and footnotes' ? (links.length ? links.map((link, i) => ({ id: 'link-' + i, label: link.label })) : [{ id: 'empty', kind: 'text', label: t('reading.noLinks') }])
    : bookmarks.length ? bookmarks.map(item => ({ id: 'mark-' + item.id, label: markLabel(item), detail: percentLabel(item) }))
    : [{ id: 'empty', kind: 'text', label: t('reading.noBookmarks') }]
  async function open(link) {
    setPage({ link })
    let text
    try { text = await book.preview(link) } catch (e) { text = e.message }
    setPage(p => p?.link === link ? { link, text } : p)
  }
  const native = useNativeSheet(useId(), { title: panelTitles[panel], rows, back: !!page, full: panel === 'Search' || undefined }, {
    onRow: id => {
      if (id === 'percent') { if (percentOk(percent)) goPercent(percent) }
      else if (id === '/add-font') { if (!added.adding) picker.current.click() }
      else if (id === 'go') go(page.link ?? mark)
      else if (id === 'remove') { edit({ id: mark.id, deleted: 1 }); setPage(null) }
      else if (id.startsWith('toc-')) go(book.toc[+id.slice(4)])
      else if (id.startsWith('hit-')) {
        const hit = search.hits.find(hit => 'hit-' + hit.from === id) // none: a tap while the results changed
        if (hit) goHit(hit)
      }
      else if (id.startsWith('link-')) open(links[+id.slice(5)])
      else if (id.startsWith('mark-')) {
        const item = bookmarks.find(b => 'mark-' + b.id === id)
        setPage({ mark: item, name: item.name || '' })
      }
    },
    onField: (id, value) => {
      if (id === 'percent') setPercent(value)
      else if (id === 'query') search.setQuery(value)
      else if (id === 'name') setPage(p => ({ ...p, name: value }))
      else change({ ...prefs, [id]: preferenceValue(id, value) })
    },
    onSubmit: () => {
      if (nameFits(page.name)) { edit({ ...mark, name: page.name }); setPage(null) }
    },
    onBack: () => setPage(null),
    onDismiss: close,
  })
  // Closing the file picker sends a cancel event up, which would close the book.
  const fontFiles = <input ref={picker} type="file" multiple className="hidden" aria-label={t('fonts.chooseFontFiles')} accept={filesOnly('.ttf,.otf')} onCancel={e => e.stopPropagation()} onChange={e => {
    const files = [...e.target.files]
    e.target.value = ''
    if (files.length) addFonts(files)
  }} />
  if (native) return fontFiles
  return <Sheet title={panelTitles[panel]} onClose={close} onBack={more ? () => setMore(false) : undefined}>
    {fontFiles}
    <div className="mt-3">
      {panel === 'Appearance' && <Preferences prefs={prefs} fonts={fonts} addFont={() => picker.current.click()} {...added} change={change} duo={duo} more={more} setMore={setMore} />}
      {panel === 'Contents' && <>
        <form className="mb-4 flex gap-3" onSubmit={e => {
          e.preventDefault()
          goPercent(percent)
        }}>
          <input className={field} aria-label={t('reading.bookPercentage')} placeholder={t('reading.bookPercentage')} type="number" min="0" max="100" required value={percent} onChange={e => setPercent(e.target.value)} />
          <button className={action}>{t('reading.goToPercent')}</button>
        </form>
        {book.toc.map((entry, i) => <button key={i} className={`block min-h-12 w-full border-b border-stone-200 py-2 text-left text-sm ${entry === current ? 'font-bold text-brand-700' : ''}`} style={{ paddingInlineStart: indent(entry) }} aria-current={entry === current} onClick={() => go(entry)}>{entry.label}</button>)}
      </>}
      {panel === 'Search' && <>
        <input ref={search.field} type="search" autoFocus={search.focus} aria-label={t('reading.search.field')} placeholder={t('reading.search.field')} autoCapitalize="none" autoCorrect="off" enterKeyHint="search" value={search.query} onChange={e => search.setQuery(e.target.value)} className={field + ' w-full'} />
        <p role="status" className="my-3 min-h-5 text-sm text-stone-500">{search.message}</p>
        {search.hits.map((hit, i) => <button key={i} ref={hit.from === search.opened.current ? last : undefined} className="block min-h-12 w-full border-b border-stone-200 py-2 text-left text-sm wrap-anywhere" onClick={() => goHit(hit)}>
          <span className="line-clamp-3">{hit.before}<b className="text-brand-700">{hit.match}</b>{hit.after}</span>
          <span className="text-xs text-stone-500">{hitDetail(hit)}</span>
        </button>)}
      </>}
      {panel === 'Links and footnotes' && (links.length ? links.map((link, i) => <Preview key={i} link={link} book={book} go={go} />) : <p>{t('reading.noLinks')}</p>)}
      {panel === 'Bookmarks' && <>
        {!bookmarks.length && <p className="text-sm text-stone-500">{t('reading.noBookmarks')}</p>}
        {bookmarks.map(item => <MarkRow key={item.id} item={item} edit={edit} go={go} />)}
      </>}
    </div>
  </Sheet>
}
