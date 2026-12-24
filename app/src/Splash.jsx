import { useEffect, useState } from 'react'
import mark from './splash-mark.svg?raw'
import markDark from './splash-mark-dark.svg?raw'
import { android } from './navIcons.js'
import { useSheet } from './tabbar.js'

// Android's system splash can only be the mark on one colour; this continues it. iOS has its own (Splash.swift).
// Not when the page reloads, or already starts on another screen.
const starts = () => android && !location.hash &&
  performance.getEntriesByType?.('navigation')[0]?.type !== 'reload'

function Shelf({ onDone }) {
  // The system's appearance, like its launch screen, not the app's own setting: no light/dark flash.
  const [dark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches)
  const [leaving, setLeaving] = useState(false)
  useSheet() // No pull to refresh meanwhile.
  useEffect(() => {
    if (leaving) {
      const timer = setTimeout(onDone, 250)
      return () => clearTimeout(timer)
    }
    const leave = () => setLeaving(true)
    const timer = setTimeout(leave, 600)
    const events = ['pointerup', 'keydown', 'hashchange'] // Links and shared files change the hash.
    for (const name of events) addEventListener(name, leave)
    return () => {
      clearTimeout(timer)
      for (const name of events) removeEventListener(name, leave)
    }
  }, [leaving, onDone])
  return (
    <div aria-hidden="true" className={`splash fixed inset-0 z-50 overflow-hidden ${dark ? 'splash-dark' : ''} ${leaving ? 'splash-leaving' : ''}`}>
      <div className="splash-shelf absolute inset-0"><div /></div>
      {/* The size it has in splash_icon.xml. */}
      <div className="splash-mark absolute top-1/2 left-1/2 -translate-1/2" style={{ width: 124.4 }}>
        <div className="relative [&>svg]:h-auto [&>svg]:w-full" dangerouslySetInnerHTML={{ __html: dark ? markDark : mark }} />
      </div>
    </div>
  )
}

// Continues the system's launch screen (the app icon opened up) with an empty shelf, then
// gives way to the app, which loads underneath.
export default function Splash() {
  const [shown, setShown] = useState(starts)
  return shown && <Shelf onDone={() => setShown(false)} />
}
