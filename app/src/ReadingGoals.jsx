import { useEffect, useState } from 'react'
import { Check, PenLine } from 'lucide-react'
import { api, cached } from './api.js'
import { t, translateError } from './i18n.js'
import { Card, Cover, reason, useLoad } from './ui.jsx'

// The newest book in front, the ones before it behind it on the right, all standing on one line.
function CoverStack({ session, books }) {
  return (
    <div aria-hidden className="flex shrink-0 items-end">
      {books.map((b, i) => (
        <span key={b.document} className="relative block rounded-[2px] shadow-[1px_1px_4px_rgb(0_0_0/0.18)]" style={{ zIndex: books.length - i, width: 56 - i * 4, marginLeft: i ? i * 4 - 44 : 0 }}>
          <Cover session={session} book={b} tiny className="w-full rounded-[2px]! shadow-none!" />
        </span>
      ))}
    </div>
  )
}

// latest: the books finished last this year, newest first.
export function ReadingGoalCard({ session, goals, latest = [] }) {
  const year = new Date().getFullYear()
  const goal = goals?.goals?.find(g => g.year === year)
  if (!goal) return null
  const remaining = goal.target - goal.completed
  return (
    <Card className="mt-6 flex items-center gap-4 p-4">
      {latest.length > 0 && <CoverStack session={session} books={latest} />}
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between">
          <h2 className="text-xs text-stone-500">{t('goals.title', { year })}</h2>
          <a href="#/settings/goals" aria-label={t('goals.edit')} className="-my-3.5 -mr-3.5 grid size-11 place-items-center rounded-full text-brand-600 active:bg-stone-100 md:hover:bg-stone-100">
            {/* Smaller than the share icon, with lines as thick: 2.2 at 16 px is 1.75 at 20 px. */}
            <PenLine className="size-4" strokeWidth={2.2} />
          </a>
        </div>
        <p className="mt-0.5 text-xl font-semibold text-stone-900 md:text-2xl">{t('goals.books', { completed: goal.completed, count: goal.target })}</p>
        {remaining <= 0 ? (
          <p className="mt-1 flex items-center gap-1 text-xs font-medium text-brand-600"><Check className="size-3.5" strokeWidth={2.5} /> {t('goals.reached')}</p>
        ) : (
          <>
            <div role="progressbar" aria-label={t('goals.progress', { year })} aria-valuemin={0} aria-valuemax={goal.target} aria-valuenow={goal.completed} aria-valuetext={t('goals.finished', { completed: goal.completed, count: goal.target })} className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-stone-100">
              <div className="h-full rounded-full bg-brand-500" style={{ width: `${goal.completed / goal.target * 100}%` }} />
            </div>
            <p className="mt-1.5 text-xs text-stone-500">{t('goals.remaining', { count: remaining })}</p>
          </>
        )}
      </div>
    </Card>
  )
}

export default function ReadingGoals({ session }) {
  // A keyed inner editor discards drafts and pending UI updates on account changes.
  return <GoalEditor key={JSON.stringify([session.server, session.username])} session={session} />
}

function GoalEditor({ session }) {
  const [loaded, error, reload] = useLoad(() => api.readingGoals(session), [session], undefined, () => cached.readingGoals(session))
  const [saved, setSaved] = useState(null)
  const [year, setYear] = useState(String(new Date().getFullYear()))
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const data = saved ?? loaded
  const goal = data?.goals?.find(g => g.year === Number(year))
  useEffect(() => { setSaved(null) }, [loaded])
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') reload() }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  })
  useEffect(() => {
    window.addEventListener('crosspoint-goals-changed', reload)
    return () => window.removeEventListener('crosspoint-goals-changed', reload)
  })
  // Saved when the field is left: a number sets the year's goal, an empty field removes it.
  const commit = async () => {
    if (draft === null) return
    const n = Number(draft)
    const remove = draft.trim() === ''
    if (remove ? !goal : !Number.isInteger(n) || n < 1 || n > 10000 || n === goal?.target) return setDraft(null)
    setBusy(true)
    setFailure('')
    try {
      setSaved(remove ? await api.removeReadingGoal(session, Number(year)) : await api.setReadingGoal(session, Number(year), n))
      setDraft(null)
    } catch (e) { setFailure(translateError(e.message)) }
    finally { setBusy(false) }
  }
  const row = 'flex items-center gap-3 px-4 py-3 text-sm font-medium text-stone-800'
  const inputClass = 'h-9 w-20 rounded-lg bg-stone-100 px-3 text-right text-sm tabular-nums text-stone-900 outline-none focus:ring-2 focus:ring-brand-300 disabled:opacity-50'
  if (error && !data) return <Card className="mt-3 p-4"><p role="alert" className="text-sm text-stone-500">{error.status === 404 ? t('goals.unsupported') : t('goals.loadError', { reason: reason(error) })}</p><button className="mt-2 min-h-11 text-sm font-semibold text-brand-600" onClick={reload}>{t('common.retry')}</button></Card>
  if (!data) return <p className="mt-3 text-sm text-stone-500">{t('goals.loading')}</p>
  return (
    <Card className="mt-3 divide-y divide-stone-100">
      <label className={row}>
        <span className="flex-1">{t('goals.set')}</span>
        <input aria-label={t('goals.target')} type="number" inputMode="numeric" min="1" max="10000" step="1" placeholder={t('goals.placeholder')} value={draft ?? goal?.target ?? ''} disabled={busy} onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()} className={inputClass} />
      </label>
      <label className={row}>
        <span className="flex-1">{t('goals.year')}</span>
        <input aria-label={t('goals.goalYear')} type="number" min="2000" max="9999" step="1" value={year} disabled={busy} onChange={e => { setYear(e.target.value); setDraft(null); setFailure('') }} className={inputClass} />
      </label>
      {(goal || failure || error) && (
        <div className="space-y-1 px-4 py-3 text-sm text-stone-500">
          {goal && <p>{t('goals.finished', { completed: goal.completed, count: goal.target })}</p>}
          {failure && <p role="alert" className="text-red-600">{t('goals.saveError', { reason: failure })}</p>}
          {error && <p role="status">{t('goals.offline')}</p>}
        </div>
      )}
    </Card>
  )
}
