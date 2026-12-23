import { useEffect, useState } from 'react'
import mark from '../src-tauri/icons/splash-mark.svg?raw'
import markDark from '../src-tauri/icons/splash-mark-dark.svg?raw'
import { isApp } from './api.js'
import { android } from './navIcons.js'
import { useSheet } from './tabbar.js'

// Phones and tablets, where the system shows a launch screen this one continues.
// Not when the page reloads, or already starts on another screen.
const starts = () => isApp && navigator.maxTouchPoints > 1 && !location.hash &&
  performance.getEntriesByType?.('navigation')[0]?.type !== 'reload'

function Shelf({ onDone }) {
  // The system's appearance, like its launch screen, not the app's own setting: no light/dark flash.
  const [dark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches)
  const [leaving, setLeaving] = useState(false)
  useSheet() // The native tab bar and buttons lie over the page: they come with the app.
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
    <div aria-hidden="true" className={`splash fixed inset-0 z-50 overflow-hidden ${dark ? 'splash-dark' : ''} ${android ? 'splash-flat' : ''} ${leaving ? 'splash-leaving' : ''}`}>
      <div className="splash-shelf absolute inset-0"><div /></div>
      {/* The size it has in LaunchScreen.storyboard and in Android's splash_icon.xml. */}
      <div className="splash-mark absolute top-1/2 left-1/2 -translate-1/2" style={{ width: android ? 124.4 : 144 }}>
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
