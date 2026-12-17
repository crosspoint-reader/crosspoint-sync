import React from 'react'
import { createRoot } from 'react-dom/client'
import ReaderSettings from '../src/ReaderSettings.jsx'
import '../src/index.css'

// The runner proxies /reader to a real emulator. This is the same settings
// component and device API used in the iPad app, without unrelated account UI.
createRoot(document.getElementById('root')).render(
  <ReaderSettings device={{ state: 'ok', base: `${location.origin}/reader` }} />,
)
