import { useEffect, useId, useRef } from 'react'
import {
  configureTabBar,
  createComponent,
  hideTabBar,
  onComponentEvent,
  onTabSelected,
  onTabBarLayoutChanged,
  removeComponent,
  removeTabBar,
  selectTab,
  showTabBar,
  updateComponent,
} from '@sosweetham/tauri-plugin-system-components-api'
import { invoke } from '@tauri-apps/api/core'
import { isApp } from './api.js'
import { t } from './i18n.js'

// Resolve before React mounts; older iPhones keep the same HTML controls as Android.
export let nativeTabBar = false
let ready = false
export async function initializeNavigation() {
  // An iPad's user agent says Mac. It gets the native sheets, not the tab bar.
  const native = isApp && !/Android/.test(navigator.userAgent) && await invoke('supports_native_chrome').catch(() => false)
  nativeTabBar = native && /iPhone/.test(navigator.userAgent)
  document.documentElement.classList.toggle('native-chrome', nativeTabBar)
  document.documentElement.classList.toggle('native-sheets', native)
}

let sheets = 0
const sync = () => {
  // The page behind an open sheet stays put: CSS for the web and Android's scroll,
  // the native scroll view on iOS (its bounce and pull-to-refresh ignore the CSS),
  // and Android's pull-to-refresh (see MainActivity).
  const open = sheets > 0
  document.documentElement.style.overflow = open ? 'hidden' : ''
  if (isApp) invoke('set_page_scroll', { enabled: !open }).catch(() => {})
  window.CrossPointRefresh?.setEnabled(!open)
  if (!nativeTabBar) return
  ;(sheets > 0 ? hideTabBar() : showTabBar()).catch(() => {})
  syncButtons()
}

// UIKit places actions in the top navigation bar or Duo’s vertical rail.
// Components have no hide, so they are removed and recreated around sheets.
// A button shows only while exactly `level` sheets are open (0: the page itself).
const buttons = new Map() // id -> { sfSymbol, anchor, level, click, select, menu, shown }
let listening = false
// One at a time: the plugin runs calls in parallel, and buttons on the same side are
// placed in the order they arrive (trailing ones from the right edge inwards).
let queue = Promise.resolve()
const inOrder = (call) => { queue = queue.then(call).catch(() => {}) }
function syncButtons() {
  if (!ready) return
  for (const [id, b] of buttons) {
    const show = b.level === sheets
    if (show && !b.shown) {
      b.shown = true
      const props = { sfSymbol: b.sfSymbol, label: b.label, ...(b.menu?.length ? { menu: b.menu } : {}) }
      inOrder(() => createComponent({ id, kind: 'button', navigation: b.anchor === 'topLeading' ? 'leading' : 'trailing', props }))
    } else if (!show && b.shown) {
      b.shown = false
      inOrder(() => removeComponent(id))
    }
  }
  syncSearch()
}

// `menu`: [{ id, title, sfSymbol?, subtitle?, destructive? }] makes a tap open the
// system menu from the glass button; the chosen id goes to `onSelect`. A plugin
// without menu support ignores it and reports a click, so keep an HTML fallback.
export function useNativeButton(id, { sfSymbol, anchor, label = id, menu, level = 0, hidden = false }, onClick, onSelect) {
  const click = useRef(onClick)
  click.current = onClick
  const select = useRef(onSelect)
  select.current = onSelect
  const menuKey = JSON.stringify(menu ?? [])
  useEffect(() => {
    if (!nativeTabBar || hidden) return
    if (!listening) {
      listening = true
      onComponentEvent((e) => {
        if (e.event === 'click') buttons.get(e.id)?.click()
        else if (e.event === 'select' && e.detail) buttons.get(e.id)?.select(e.detail)
      }).catch(() => {})
    }
    buttons.set(id, { sfSymbol, anchor, label, level, menu: JSON.parse(menuKey), click: () => click.current(), select: (item) => select.current?.(item), shown: false })
    syncButtons()
    return () => {
      if (buttons.get(id)?.shown) inOrder(() => removeComponent(id))
      buttons.delete(id)
      syncSearch()
    }
    // The menu is updated in place below, not by recreating the button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, sfSymbol, anchor, label, level, hidden])
  useEffect(() => {
    const b = nativeTabBar && buttons.get(id)
    if (!b || JSON.stringify(b.menu ?? []) === menuKey) return
    b.menu = JSON.parse(menuKey)
    // An empty list clears the menu so taps click again.
    if (b.shown) inOrder(() => updateComponent(id, { menu: b.menu }))
  }, [id, menuKey])
}

// The page's search, which iOS grows from a button into a field (PageSearch.swift).
let search // { id, props, on }, the last two as refs
const syncSearch = () => {
  if (!ready) return
  // Read when its turn comes: a page that is going away must not open its search in the next tab.
  inOrder(() => search && invoke('page_search', { search: sheets > 0 ? null : JSON.stringify({ id: search.id, ...search.props.current }) }))
}
window.addEventListener('crosspoint-search', ({ detail: { on, value } }) => search?.on.current[on]?.(value))

// on: { open, close, change(text), submit }
export function useNativeSearch(props, on) {
  const id = useId()
  const latest = useRef(on)
  latest.current = on
  const shown = useRef(props)
  shown.current = props
  useEffect(() => {
    if (!nativeTabBar) return
    search = { id, props: shown, on: latest }
    syncSearch()
    // Not for each letter: the open field keeps its own text.
  }, [id, props.open, props.placeholder])
  useEffect(() => () => {
    if (search?.id !== id) return
    search = undefined
    inOrder(() => invoke('page_search', { search: null }))
  }, [id])
}

// to: a hash, or a function (e.g. history.back).
export const useNativeBack = (to) =>
  useNativeButton('back', { sfSymbol: 'chevron.backward', anchor: 'topLeading', label: t('common.back') }, () =>
    typeof to === 'function' ? to() : (location.hash = to)
  )

// The iOS launch screen waits for this, or the bar would flash over the splash.
export let tabBarMounted

// items: [{ id, title, sfSymbol }]; ids are hashes. Returns the unmount cleanup.
export function mountTabBar(items, selectedId) {
  let live = true
  let listener
  let layoutListener
  tabBarMounted = onTabBarLayoutChanged((insets) => {
    if (!live) return
    for (const edge of ['top', 'right', 'bottom', 'left']) {
      document.documentElement.style.setProperty(`--native-inset-${edge}`, `${insets[edge]}px`)
    }
    // iPhone Duo: the system's buttons are in a rail on one side, not above the page.
    document.documentElement.classList.toggle('native-rail', insets.left !== insets.right)
  }).then(async (subscription) => {
    if (!live) { subscription.unregister(); return }
    layoutListener = subscription
    await Promise.all([
      configureTabBar({ items, selectedId, tint: '#4a7a62', layout: 'adaptive' }),
      sheets > 0 && hideTabBar().catch(() => {}),
    ])
    if (!live) return
    ready = true
    document.documentElement.classList.add('native-adaptive')
    sync()
  }).catch(() => {})
  // replace, not push: switching tabs isn't a step the back swipe should undo.
  onTabSelected(({ id }) => (location.hash === id ? syncSearch() : location.replace(id))).then((l) => (live ? (listener = l) : l.unregister()), () => {})
  return () => {
    live = false
    listener?.unregister()
    layoutListener?.unregister()
    ready = false
    for (const b of buttons.values()) b.shown = false
    document.documentElement.classList.remove('native-adaptive', 'native-rail')
    for (const edge of ['top', 'right', 'bottom', 'left']) document.documentElement.style.removeProperty(`--native-inset-${edge}`)
    removeTabBar().catch(() => {})
  }
}

export const selectNativeTab = (id) => selectTab(id).then(syncSearch).catch(() => {})

// Call in any full-screen sheet: the native bar and buttons step aside, and
// pull-to-refresh pauses.
export function useSheet(open = true) {
  useEffect(() => {
    if (!open) return
    sheets++
    sync()
    return () => {
      sheets--
      sync()
    }
  }, [open])
}
