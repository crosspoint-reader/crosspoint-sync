import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { marks } from './annotations.js'

const android = window.CrossPointReader
const orientations = ['Device', 'Portrait', 'Landscape', 'Inverted portrait', 'Reversed landscape']

export async function defineWord(word) {
  if (android) return android.lookup(word)
  return await invoke('reader_display', { open: true, awake: false, orientation: -1, word }) === 0
}

export function useDisplay(prefs, reading) {
  const [battery, setBattery] = useState(null)
  const [clock, setClock] = useState(new Date())
  useEffect(() => {
    function configure(open) {
      const orientation = orientations.indexOf(prefs.orientation)
      if (android) android.configure(open, prefs.awake, reading && prefs.keys !== 'Disabled', orientation)
      else invoke('reader_display', { open, awake: prefs.awake, orientation, word: '' }).catch(() => {})
    }
    configure(true)
    return () => configure(false)
  }, [prefs.orientation, prefs.awake, prefs.keys, reading])
  useEffect(() => {
    function update() {
      setClock(new Date())
      if (!prefs.battery) return
      if (android) setBattery(android.battery())
      else invoke('reader_display', { open: true, awake: false, orientation: -1, word: '' }).then(setBattery, () => {})
    }
    update()
    const timer = setInterval(update, 30000)
    return () => clearInterval(timer)
  }, [prefs.battery])
  return { battery, clock: clock.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }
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
        const item = { session_id: crypto.randomUUID(), document: state.document, seconds: elapsed,
          started_at: first, ended_at: now(), utc_offset_minutes: -new Date().getTimezoneOffset() }
        localStorage.setItem(key, JSON.stringify([...marks(key), item]))
      }
      first = elapsed = 0
    }
    const visibility = () => document.hidden ? finish() : interact()
    window.addEventListener('reader-time-flush', finish)
    const events = ['pointerdown', 'keydown', 'reader-key', 'reader-active']
    for (const name of events) window.addEventListener(name, interact)
    document.addEventListener('visibilitychange', visibility)
    interact()
    return () => {
      window.removeEventListener('reader-time-flush', finish)
      for (const name of events) window.removeEventListener(name, interact)
      document.removeEventListener('visibilitychange', visibility)
      finish()
    }
  }, [state])
}
