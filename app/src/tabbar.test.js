// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
const env = vi.hoisted(() => ({ isApp: true }))
vi.mock('./api.js', () => ({ get isApp() { return env.isApp } }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@sosweetham/tauri-plugin-system-components-api', () => ({
  configureTabBar: vi.fn(), onTabSelected: vi.fn(), onTabBarLayoutChanged: vi.fn(),
  showTabBar: vi.fn(), hideTabBar: vi.fn(), removeTabBar: vi.fn(),
  createComponent: vi.fn(), removeComponent: vi.fn(), updateComponent: vi.fn(), onComponentEvent: vi.fn(),
}))
import * as native from '@sosweetham/tauri-plugin-system-components-api'
import { invoke } from '@tauri-apps/api/core'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  document.documentElement.classList.remove('native-chrome', 'native-sheets')
})

it.each([
  ['older iPhone', true, 'iPhone OS 18_6', false, false],
  ['iOS 26 with compatibility user agent', true, 'iPhone OS 18_6', true, true],
  ['iPhone browser', false, 'iPhone OS 26_0', true, false],
  ['Android app', true, 'Android', true, false],
  ['iPad app', true, 'Macintosh', true, false, true],
])('%s chooses the appropriate navigation', async (_, isApp, ua, supported, expected, sheets = expected) => {
  vi.resetModules()
  env.isApp = isApp
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
  invoke.mockResolvedValue(supported)
  const nav = await import('./tabbar.js')
  await nav.initializeNavigation()
  expect(nav.nativeTabBar).toBe(expected)
  expect(document.documentElement.classList.contains('native-chrome')).toBe(expected)
  expect(document.documentElement.classList.contains('native-sheets')).toBe(sheets)
  if (isApp && ua !== 'Android') expect(invoke).toHaveBeenCalledWith('supports_native_chrome')
  else expect(invoke).not.toHaveBeenCalled()
})

it('keeps HTML controls visible when native capability detection fails', async () => {
  vi.resetModules()
  env.isApp = true
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('iPhone OS 26_0')
  invoke.mockRejectedValue(new Error('Native command unavailable'))
  const nav = await import('./tabbar.js')
  await nav.initializeNavigation()
  expect(nav.nativeTabBar).toBe(false)
  expect(document.documentElement.classList.contains('native-chrome')).toBe(false)
})

it('uses adaptive tabs, tracks side insets, and routes the native back button', async () => {
  vi.resetModules()
  env.isApp = true
  invoke.mockResolvedValue(true)
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('iPhone')
  for (const name of ['configureTabBar', 'showTabBar', 'hideTabBar', 'removeTabBar', 'createComponent', 'removeComponent']) native[name].mockResolvedValue()
  const unregister = vi.fn()
  native.onTabSelected.mockResolvedValue({ unregister })
  native.onTabBarLayoutChanged.mockResolvedValue({ unregister })
  native.onComponentEvent.mockResolvedValue({ unregister })
  const nav = await import('./tabbar.js')
  await nav.initializeNavigation()
  const onBack = vi.fn()
  const back = renderHook(() => nav.useNativeBack(onBack))
  expect(native.createComponent).not.toHaveBeenCalled()
  const items = [{ id: '#/', title: 'Library', sfSymbol: 'books.vertical' }]
  const unmount = nav.mountTabBar(items, '#/')
  await vi.waitFor(() => expect(native.createComponent).toHaveBeenCalledWith({
    id: 'back', kind: 'button', navigation: 'leading', props: { label: 'Back', sfSymbol: 'chevron.backward' },
  }))
  expect(native.configureTabBar).toHaveBeenCalledWith({ items, selectedId: '#/', tint: '#4a7a62', layout: 'adaptive' })
  expect(document.documentElement.classList.contains('native-adaptive')).toBe(true)
  act(() => native.onTabBarLayoutChanged.mock.calls[0][0]({ top: 0, right: 84, bottom: 0, left: 0 }))
  expect(document.documentElement.style.getPropertyValue('--native-inset-right')).toBe('84px')
  expect(document.documentElement.classList.contains('native-rail')).toBe(true)
  act(() => native.onTabBarLayoutChanged.mock.calls[0][0]({ top: 62, right: 0, bottom: 83, left: 0 }))
  expect(document.documentElement.classList.contains('native-rail')).toBe(false)
  act(() => native.onComponentEvent.mock.calls[0][0]({ id: 'back', event: 'click' }))
  expect(onBack).toHaveBeenCalledOnce()
  const sheet = renderHook(() => nav.useSheet())
  expect(native.hideTabBar).toHaveBeenCalled()
  await vi.waitFor(() => expect(native.removeComponent).toHaveBeenCalledWith('back'))
  sheet.unmount()
  await vi.waitFor(() => expect(native.createComponent).toHaveBeenCalledTimes(2))
  back.unmount()
  unmount()
  expect(unregister).toHaveBeenCalledTimes(2)
  expect(document.documentElement.style.getPropertyValue('--native-inset-right')).toBe('')
  expect(document.documentElement.classList.contains('native-adaptive')).toBe(false)
})

it('gives a native button its menu, updates it in place, and routes the chosen item', async () => {
  vi.resetModules()
  env.isApp = true
  invoke.mockResolvedValue(true)
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('iPhone')
  for (const name of ['configureTabBar', 'showTabBar', 'removeTabBar', 'createComponent', 'removeComponent', 'updateComponent']) native[name].mockResolvedValue()
  const unregister = vi.fn()
  native.onTabSelected.mockResolvedValue({ unregister })
  native.onTabBarLayoutChanged.mockResolvedValue({ unregister })
  native.onComponentEvent.mockResolvedValue({ unregister })
  const nav = await import('./tabbar.js')
  await nav.initializeNavigation()
  const onClick = vi.fn()
  const onSelect = vi.fn()
  const share = { id: 'share', title: 'Share', sfSymbol: 'square.and.arrow.up' }
  const remove = { id: 'remove', title: 'Remove', sfSymbol: 'trash', destructive: true }
  const hook = renderHook(({ menu }) => nav.useNativeButton('more', { sfSymbol: 'ellipsis', anchor: 'topTrailing', label: 'More', menu }, onClick, onSelect), {
    initialProps: { menu: [share, remove] },
  })
  const unmount = nav.mountTabBar([{ id: '#/', title: 'Library', sfSymbol: 'books.vertical' }], '#/')
  await vi.waitFor(() => expect(native.createComponent).toHaveBeenCalledWith({
    id: 'more', kind: 'button', navigation: 'trailing', props: { sfSymbol: 'ellipsis', label: 'More', menu: [share, remove] },
  }))
  act(() => native.onComponentEvent.mock.calls[0][0]({ id: 'more', event: 'select', detail: 'remove' }))
  expect(onSelect).toHaveBeenCalledWith('remove')
  expect(onClick).not.toHaveBeenCalled()

  // The same items re-rendered change nothing; a different list updates the live button.
  hook.rerender({ menu: [{ ...share }, { ...remove }] })
  expect(native.updateComponent).not.toHaveBeenCalled()
  hook.rerender({ menu: [remove] })
  await vi.waitFor(() => expect(native.updateComponent).toHaveBeenCalledWith('more', { menu: [remove] }))
  expect(native.createComponent).toHaveBeenCalledOnce()
  hook.unmount()
  unmount()
})

it('creates native buttons one at a time, so their order in the bar is fixed', async () => {
  vi.resetModules()
  env.isApp = true
  invoke.mockResolvedValue(true)
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('iPhone')
  for (const name of ['configureTabBar', 'showTabBar', 'removeTabBar', 'removeComponent']) native[name].mockResolvedValue()
  for (const name of ['onTabSelected', 'onTabBarLayoutChanged', 'onComponentEvent']) native[name].mockResolvedValue({ unregister: vi.fn() })
  let finishFirst
  native.createComponent.mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve })).mockResolvedValue()
  const nav = await import('./tabbar.js')
  await nav.initializeNavigation()
  const hook = renderHook(() => {
    nav.useNativeButton('year', { sfSymbol: 'calendar', anchor: 'topTrailing' }, () => {})
    nav.useNativeButton('share', { sfSymbol: 'square.and.arrow.up', anchor: 'topTrailing' }, () => {})
  })
  const unmount = nav.mountTabBar([], '#/')
  const created = () => native.createComponent.mock.calls.map(([c]) => c.id)
  await vi.waitFor(() => expect(created()).toEqual(['year']))
  await new Promise((resolve) => setTimeout(resolve))
  expect(created()).toEqual(['year'])
  finishFirst()
  await vi.waitFor(() => expect(created()).toEqual(['year', 'share']))
  hook.unmount()
  unmount()
})

it('keeps the native search in step with the page', async () => {
  vi.resetModules()
  env.isApp = true
  invoke.mockResolvedValue(true)
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('iPhone')
  for (const name of ['configureTabBar', 'showTabBar', 'hideTabBar', 'removeTabBar', 'createComponent', 'removeComponent']) native[name].mockResolvedValue()
  native.onTabSelected.mockResolvedValue({ unregister: vi.fn() })
  native.onTabBarLayoutChanged.mockResolvedValue({ unregister: vi.fn() })
  native.onComponentEvent.mockResolvedValue({ unregister: vi.fn() })
  const nav = await import('./tabbar.js')
  await nav.initializeNavigation()
  location.hash = '#/'
  const sent = () => invoke.mock.calls.filter(([name]) => name === 'page_search').map(([, { search }]) => JSON.parse(search))
  const on = { open: vi.fn(), change: vi.fn() }
  const hook = renderHook((props) => nav.useNativeSearch({ placeholder: 'Search books', ...props }, on), { initialProps: { open: false, value: '' } })
  const unmount = nav.mountTabBar([{ id: '#/', title: 'Library', sfSymbol: 'books.vertical' }], '#/')
  await vi.waitFor(() => expect(sent().at(-1)).toMatchObject({ placeholder: 'Search books', value: '', open: false }))
  window.dispatchEvent(new CustomEvent('crosspoint-search', { detail: { on: 'change', value: 'Emma' } }))
  expect(on.change).toHaveBeenCalledWith('Emma')
  hook.rerender({ open: true, value: 'Emma' })
  await vi.waitFor(() => expect(sent().at(-1)).toMatchObject({ value: 'Emma', open: true }))

  // An HTML sheet takes it away and brings it back as it was.
  const sheet = renderHook(() => nav.useSheet())
  await vi.waitFor(() => expect(sent().at(-1)).toBeNull())
  sheet.unmount()
  await vi.waitFor(() => expect(sent().at(-1)).toMatchObject({ value: 'Emma', open: true }))

  // The page's own tab puts it back; another tab must not get this page's search.
  const select = native.onTabSelected.mock.calls[0][0]
  const count = sent().length
  select({ id: '#/' })
  await vi.waitFor(() => expect(sent()).toHaveLength(count + 1))
  select({ id: '#/clippings' })
  await new Promise((resolve) => setTimeout(resolve))
  expect(sent()).toHaveLength(count + 1)

  // Leaving the page: its other buttons go first and must not send the search once more.
  const button = renderHook(() => nav.useNativeButton('settings', { sfSymbol: 'gearshape', anchor: 'topTrailing' }, vi.fn()))
  await vi.waitFor(() => expect(native.createComponent).toHaveBeenCalled())
  await new Promise((resolve) => setTimeout(resolve))
  const before = sent().length
  button.unmount()
  hook.unmount()
  await vi.waitFor(() => expect(sent().slice(before)).toEqual([null]))
  unmount()
  location.hash = ''
})
