import { ChartColumn, LibraryBig, MessageSquareQuote, createLucideIcon } from 'lucide-react'
import { isApp } from './api.js'

// The tabs' icons, one set per platform, all the same height on a 24 grid. The iPhone tab bar
// draws tab-*.imageset (gen/apple/Assets.xcassets); Android has square corners, the web Lucide's.
export const android = isApp && /android/i.test(navigator.userAgent)
const icon = (name, shapes) => createLucideIcon(name, shapes.map(([tag, attrs], i) => [tag, { ...attrs, key: String(i) }]))
const rect = (x, y, width, height, rx = 0.5) => ['rect', { x, y, width, height, rx }]
const path = (d) => ['path', { d }]

export const LibraryIcon = android ? icon('Library', [rect(3, 3, 5, 18), rect(8, 3, 5, 18), path('m14.5 4.6 3.9-.9 3.1 16.4-3.9.9z')]) : LibraryBig
export const ClippingsIcon = android ? icon('Clippings', [path('M3 3h18v14H8l-5 4z'), path('M10.5 8v2.5L9 12.5M15.5 8v2.5l-1.5 2')]) : MessageSquareQuote
export const StatsIcon = android ? icon('Stats', [rect(3, 12, 4.5, 9), rect(9.75, 3, 4.5, 18), rect(16.5, 8, 4.5, 13)]) : ChartColumn
// A CrossPoint reader: its screen, and the page buttons under it.
export const EReader = icon('EReader', [
  rect(4, 2, 16, 20, android ? 1.5 : 2.5),
  rect(7.3, 5.3, 9.4, 10.7),
  path('M8.5 19h2.2M13.3 19h2.2'),
])
