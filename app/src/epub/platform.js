import { useEffect, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { onBackButtonPress } from '@tauri-apps/api/app'
import { uuid } from '../ids.js'
import { marks, syncTime } from './annotations.js'

export const android = typeof window === 'undefined' ? undefined : window.CrossPointReader
export const orientations = ['Device', 'Portrait', 'Landscape', 'Inverted portrait', 'Reversed landscape']

export function useDisplay(prefs, reading) {
  const orientation = orientations.indexOf(prefs.orientation)
  const keys = reading && prefs.keys !== 'Disabled'
  useEffect(() => {
    function configure(open) {
      if (android) android.configure(open, open && keys, orientation)
      else invoke('reader_display', { open, orientation }).catch(() => {})
    }
    configure(true)
    return () => configure(false)
  }, [orientation])
  // Side buttons turn on and off with the panels without releasing the orientation lock.
  useEffect(() => { android?.configure(true, keys, orientation) }, [keys, orientation])
}

// Android's back closes the open panel or the reader, not the page behind it.
// `close` is set until the book is open and takes keys itself.
export function useBack(close) {
  const opening = useRef(close)
  opening.current = close
  useEffect(() => {
    if (!android) return
    const listener = onBackButtonPress(() => opening.current ? opening.current() : window.dispatchEvent(new CustomEvent('reader-key', { detail: 'back' })))
    return () => { listener.then(l => l.unregister(), () => {}) }
  }, [])
}

export function useReadingTime(state, active) {
  useEffect(() => {
    if (!state.session || !/^[a-f0-9]{32}$/i.test(state.document)) return
    const key = state.key + ':time'
    let start = 0, last = 0, elapsed = 0, first = 0
    const now = () => Math.floor(Date.now() / 1000)
    function pause() {
      if (start) elapsed += Math.max(0, Math.min(now(), last + 1800) - start)
      start = 0
    }
    function interact() {
      pause()
      if (!active.current || document.hidden) return
      start = last = now()
      first ||= start
    }
    function finish() {
      pause()
      if (elapsed >= 10) {
        const item = { session_id: uuid(), document: state.document, seconds: elapsed,
          started_at: first, ended_at: now(), utc_offset_minutes: -new Date().getTimezoneOffset() }
        try { localStorage.setItem(key, JSON.stringify([...marks(key), item])) }
        catch { return } // Storage is full: keep counting and try again at the next pause.
        syncTime(state).catch(() => {}) // Keep the local queue for the next attempt on failure.
      }
      first = elapsed = 0
    }
    const visibility = () => document.hidden ? finish() : interact()
    window.addEventListener('reader-time-flush', finish)
    const events = ['pointerdown', 'keydown', 'reader-key', 'reader-active']
    for (const name of events) window.addEventListener(name, interact)
    document.addEventListener('visibilitychange', visibility)
    syncTime(state).catch(() => {})
    interact()
    return () => {
      window.removeEventListener('reader-time-flush', finish)
      for (const name of events) window.removeEventListener(name, interact)
      document.removeEventListener('visibilitychange', visibility)
      finish()
    }
  }, [state])
}
