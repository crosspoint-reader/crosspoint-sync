import { useEffect, useRef, useState } from 'react'
import { savedPlace, syncPlace } from './position.js'
import { spine } from './read.js'

export function usePosition(book, setTarget, warn) {
  const { state, initial, chapters } = book
  const [status, setStatus] = useState('Syncing…')
  const [conflict, setConflict] = useState(null)
  const place = useRef(initial)
  const timer = useRef()
  const alive = useRef(true)
  const [fraction, setFraction] = useState(initial?.percentage || 0)

  function resume(position) {
    setConflict(null)
    if (place.current?.progress !== position.progress || place.current?.percentage !== position.percentage) {
      setTarget({ index: spine(position, chapters.length), position })
    }
    place.current = position
    setFraction(position.percentage)
  }

  async function sync(override) {
    if (!state.session) return
    clearTimeout(timer.current)
    try {
      const result = await syncPlace(state, override)
      if (!alive.current || !result) return
      setConflict(result.conflict)
      if (result.position) resume(result.position)
      setStatus('Synced')
    } catch { setStatus('Sync failed · Retry') }
  }

  function save(position, override) {
    setFraction(position.percentage)
    const record = { progress: position.progress, percentage: position.percentage, timestamp: Math.floor(Date.now() / 1000),
      pending: !!state.session, metadata: state.metadata }
    try { localStorage.setItem(state.key, JSON.stringify(record)) }
    catch { warn('Could not save your place. Check available storage.'); return }
    place.current = record
    if (!state.session || (conflict && !override)) return
    setStatus('Saving…')
    clearTimeout(timer.current)
    if (override) sync(override)
    else timer.current = setTimeout(sync, 1500)
  }

  function resolve(remote) {
    setConflict(null)
    if (remote) {
      localStorage.setItem(state.key, JSON.stringify(conflict))
      resume(conflict)
    } else save(place.current, conflict)
  }

  useEffect(() => {
    alive.current = true
    sync()
    const flush = () => { if (savedPlace(state.key)?.pending) sync() }
    const online = () => sync()
    const visibility = () => document.hidden ? flush() : sync()
    window.addEventListener('online', online)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      alive.current = false
      clearTimeout(timer.current)
      window.removeEventListener('online', online)
      document.removeEventListener('visibilitychange', visibility)
      flush()
    }
  }, [state])
  return { place, fraction, status, conflict, resolve, sync, save }
}
