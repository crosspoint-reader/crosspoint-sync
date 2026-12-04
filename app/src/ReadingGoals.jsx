import { useEffect, useState } from 'react'
import { api, cached } from './api.js'
import { Card, useLoad } from './ui.jsx'

export function ReadingGoalCard({ goals }) {
  const year = new Date().getFullYear()
  const goal = goals?.goals?.find(g => g.year === year)
  if (!goal) return null
  const remaining = Math.max(0, goal.target - goal.completed)
  return (
    <Card className="mt-6 p-5">
      <div className="flex items-baseline justify-between gap-4">
        <h2 className="font-display text-xl font-semibold text-stone-900">Your {year} reading goal</h2>
        <a href="#/settings/goals" className="-my-2 min-h-11 content-center text-sm font-semibold text-brand-600">Edit</a>
      </div>
      <p className="mt-3 font-display text-3xl font-semibold text-stone-900">{goal.completed} of {goal.target} books</p>
      <div role="progressbar" aria-label={`${year} reading goal`} aria-valuemin={0} aria-valuemax={goal.target} aria-valuenow={Math.min(goal.target, goal.completed)} aria-valuetext={`${goal.completed} of ${goal.target} books finished`} className="mt-4 h-2 overflow-hidden rounded-full bg-stone-100">
        <div className="h-full rounded-full bg-brand-500" style={{ width: `${Math.min(100, goal.completed / goal.target * 100)}%` }} />
      </div>
      <p className="mt-3 text-sm text-stone-500">{remaining ? `${remaining} more ${remaining === 1 ? 'book' : 'books'} to reach your goal` : 'Goal reached'}</p>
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
    } catch (e) { setFailure(e.message) }
    finally { setBusy(false) }
  }
  const row = 'flex items-center gap-3 px-4 py-3 text-sm font-medium text-stone-800'
  const inputClass = 'h-9 w-20 rounded-lg bg-stone-100 px-3 text-right text-sm tabular-nums text-stone-900 outline-none focus:ring-2 focus:ring-brand-300 disabled:opacity-50'
  if (error && !data) return <Card className="mt-3 p-4"><p className="text-sm text-stone-500">{error.status === 404 ? 'This server does not support reading goals yet.' : `Could not load reading goals: ${error.message}`}</p><button className="mt-2 min-h-11 text-sm font-semibold text-brand-600" onClick={reload}>Retry</button></Card>
  if (!data) return <p className="mt-3 text-sm text-stone-500">Loading reading goals…</p>
  return (
    <Card className="mt-3 divide-y divide-stone-100">
      <label className={row}>
        <span className="flex-1">Set a reading goal</span>
        <input aria-label="Books to finish" type="number" inputMode="numeric" min="1" max="10000" step="1" placeholder="Books" value={draft ?? goal?.target ?? ''} disabled={busy} onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()} className={inputClass} />
      </label>
      <label className={row}>
        <span className="flex-1">Year</span>
        <input aria-label="Goal year" type="number" min="2000" max="9999" step="1" value={year} disabled={busy} onChange={e => { setYear(e.target.value); setDraft(null); setFailure('') }} className={inputClass} />
      </label>
      {(goal || failure || error) && (
        <div className="space-y-1 px-4 py-3 text-sm text-stone-500">
          {goal && <p>{goal.completed} of {goal.target} books finished</p>}
          {failure && <p role="alert" className="text-red-600">Could not save your change: {failure}</p>}
          {error && <p role="status">Showing saved goals. Refresh when you are back online.</p>}
        </div>
      )}
    </Card>
  )
}
