import { useEffect, useRef, useState } from 'react'
import { origin, savedPlace, syncPlace } from './position.js'
import { spine } from './read.js'
import { t } from '../i18n.js'

export function usePosition(book, setTarget, warn) {
  const { state, initial, ends } = book
  const [status, setStatus] = useState(t('reading.sync.syncing'))
  const [conflict, setConflict] = useState(null)
  const place = useRef(initial)
  const unsaved = useRef(false) // place.current is not in storage yet
  const timer = useRef()
  const alive = useRef(true)
  const [fraction, setFraction] = useState(initial?.percentage || 0)

  function resume(position) {
    setConflict(null)
    if (place.current?.progress !== position.progress || place.current?.percentage !== position.percentage) {
      setTarget({ index: spine(position, ends), position })
    }
    place.current = position
    setFraction(position.percentage)
  }

  function store(position) {
    try {
      localStorage.setItem(state.key, JSON.stringify(position))
      unsaved.current = false
      return true
    } catch {
      warn(t('reading.placeNotSaved'))
      setStatus(t('reading.sync.failed'))
    }
  }

  async function sync(override) {
    // The stored place is older than the page being read, so it must not sync.
    if (unsaved.current && !store(place.current)) return
    if (!state.session) return
    clearTimeout(timer.current)
    try {
      const result = await syncPlace(state, override)
      if (!alive.current || !result || unsaved.current) return
      setConflict(result.conflict)
      if (result.position) resume(result.position)
      setStatus(t('reading.sync.done'))
    } catch { setStatus(t('reading.sync.failed')) }
  }

  function save(position, override) {
    setFraction(position.percentage)
    const record = { progress: position.progress, percentage: position.percentage, timestamp: Math.floor(Date.now() / 1000),
      pending: !!state.session, metadata: state.metadata,
      from: place.current?.pending ? place.current.from : origin(place.current) }
    place.current = record
    unsaved.current = true
    if (!store(record)) return
    if (override) setConflict(null)
    if (!state.session || (conflict && !override)) return
    setStatus(t('common.saving'))
    clearTimeout(timer.current)
    if (override) sync(override)
    else timer.current = setTimeout(sync, 1500)
  }

  function resolve(remote) {
    if (!remote) save(place.current, conflict)
    else if (store(conflict)) {
      resume(conflict)
      setStatus(t('reading.sync.done'))
    }
  }

  useEffect(() => {
    alive.current = true
    sync()
    const flush = () => { if (unsaved.current || savedPlace(state.key)?.pending) sync() }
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
