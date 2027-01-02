// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./nativeSheet.testing.js')).invoke }))
vi.mock('./api.js', () => ({ isApp: true, api: {} }))
vi.mock('./tabbar.js', () => ({ useSheet() {} }))
vi.mock('./coverCache.js', () => ({ coverBlob: async (url) => { await new Promise((r) => setTimeout(r, Number(url))); return new Blob([url]) } }))
// jsdom has no canvas: this one paints #rrggbb.
vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = () => ({
    clearRect() {}, fillRect() {},
    getImageData() { return { data: [...[1, 3, 5].map((i) => parseInt(this.fillStyle.slice(i, i + 2), 16)), 255] } },
  })
})
import { dismissed, fire, invoke, row, setNative, sheet, sheets } from './nativeSheet.testing.js'
import { plainText, useDataUrls, useNativeSheet } from './nativeSheet.js'
import { ActionSheet, SaveRecoveryToken } from './ui.jsx'

const tokens = document.documentElement.style
beforeEach(() => {
  setNative(true)
  tokens.setProperty('--color-brand-500', '#2c5240')
  tokens.setProperty('--color-stone-50', '#f6f6f8')
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  setNative(false)
})


it('presents, routes events by sheet id and dismisses on unmount', async () => {
  const onRow = vi.fn()
  const onBack = vi.fn()
  const { result, rerender, unmount } = renderHook(({ title }) => useNativeSheet('a', { title, rows: [{ id: 'x', label: 'X' }] }, { onRow, onBack }), { initialProps: { title: 'One' } })
  expect(result.current).toBe(true)
  await waitFor(() => expect(sheet()).toMatchObject({ id: 'a', title: 'One', rows: [{ id: 'x', label: 'X' }], look: { dark: false, tint: '#2c5240', background: '#f6f6f8' } }))
  rerender({ title: 'Two' })
  await waitFor(() => expect(sheet().title).toBe('Two'))
  fire('onRow', 'x', undefined, 'other')
  fire('onRow', 'x')
  fire('onBack')
  expect(onRow).toHaveBeenCalledExactlyOnceWith('x', undefined)
  expect(onBack).toHaveBeenCalledOnce()
  unmount()
  await waitFor(() => expect(dismissed()).toEqual(['a']))
})

it('replaces half an emoji, which Swift cannot read, and nothing that only looks like one', async () => {
  const { unmount } = renderHook(() => useNativeSheet('a', { title: 'cut \ud83c', rows: [{ id: 'x', label: '\\ud83c \\\ud83c 🌊' }] }))
  await waitFor(() => expect(sheet()).toMatchObject({ title: 'cut \ufffd', rows: [{ label: '\\ud83c \\\ufffd 🌊' }] }))
  unmount()
  await waitFor(() => expect(dismissed()).toEqual(['a']))
})

it('follows a switch to dark, lighter than the black page', async () => {
  tokens.setProperty('--color-surface', '#1c1c1e')
  const { unmount } = renderHook(() => useNativeSheet('d', { rows: [] }))
  await waitFor(() => expect(sheet()).toMatchObject({ look: { background: '#f6f6f8' } }))
  document.documentElement.dataset.theme = 'dark'
  await waitFor(() => expect(sheet()).toMatchObject({ look: { background: '#1c1c1e' } }))
  delete document.documentElement.dataset.theme
  unmount()
  await waitFor(() => expect(dismissed()).toEqual(['d']))
})

it('does not dismiss or reopen a sheet the user closed', async () => {
  const onDismiss = vi.fn()
  const { rerender, unmount } = renderHook(({ title }) => useNativeSheet('b', { title, rows: [] }, { onDismiss }), { initialProps: { title: 'One' } })
  await waitFor(() => expect(sheets()).toHaveLength(1))
  fire('onDismiss')
  expect(onDismiss).toHaveBeenCalledOnce()
  rerender({ title: 'Two' })
  unmount()
  await new Promise((r) => setTimeout(r))
  expect(sheets()).toHaveLength(1)
  expect(dismissed()).toEqual([])
})

it('does not reopen a closed sheet for an update that was still waiting', async () => {
  const Show = ({ title }) => { useNativeSheet('late', { title, rows: [] }); return null }
  const { rerender, unmount } = render(<Show title="One" />)
  await waitFor(() => expect(sheet()?.title).toBe('One'))
  let finish
  invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  rerender(<Show title="Two" />)
  await waitFor(() => expect(sheet().title).toBe('Two'))
  rerender(<Show title="Three" />)
  fire('onDismiss', undefined, undefined, 'late')
  unmount()
  finish()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(sheets().map((s) => s.title)).not.toContain('Three')
})

it('does not open a sheet that went away while the font loaded', async () => {
  vi.resetModules() // the font goes along with the first sheet only
  const fresh = await import('./nativeSheet.js')
  const loads = []
  vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { loads.push(() => resolve({ blob: async () => new Blob(['f']) })) })))
  const { unmount } = renderHook(() => fresh.useNativeSheet('font', { rows: [] }))
  await waitFor(() => expect(loads).toHaveLength(2))
  unmount()
  loads.forEach((load) => load())
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(sheets()).toEqual([])
  vi.unstubAllGlobals()
})

it('opens an ActionSheet again when it was closed while its action ran and failed', async () => {
  let fail
  const onClose = vi.fn()
  render(<ActionSheet title="Import" actionLabel="Import" pendingLabel="Importing…" onConfirm={() => new Promise((_, reject) => { fail = reject })} onClose={onClose}>Text</ActionSheet>)
  await waitFor(() => expect(sheet()).toBeTruthy())
  fire('onSubmit', 'submit')
  fire('onDismiss')
  await act(async () => fail(new Error('No connection')))
  await waitFor(() => expect(row('error')?.label).toBe('No connection'))
  expect(onClose).not.toHaveBeenCalled()
  fire('onDismiss')
  expect(onClose).toHaveBeenCalledOnce()
})

it('stays web without native chrome', () => {
  setNative(false)
  const { result } = renderHook(() => useNativeSheet('c', { rows: [] }))
  expect(result.current).toBe(false)
  expect(invoke).not.toHaveBeenCalled()
})

it('reads plain text from strings and spans only', () => {
  expect(plainText(<><span className="block">One.</span><span className="mt-2 block">Two {'three'}.</span></>)).toBeNull()
  expect(plainText([<span key="a" className="block">One.</span>, <span key="b" className="mt-2 block">Two {'three'}.</span>])).toBe('One.\n\nTwo three.')
  expect(plainText(['Delete ', <label key="l"><input /></label>])).toBeNull()
})

it('ActionSheet sends its rows, re-renders busy and error states, and uses the same handlers', async () => {
  let fail
  const onConfirm = vi.fn().mockImplementationOnce(() => new Promise((_, reject) => { fail = reject })).mockResolvedValue(undefined)
  const onClose = vi.fn()
  render(<ActionSheet title="Rename" inputLabel="New name" initialValue="old" isValid={(v) => v !== 'old'} actionLabel="Rename" pendingLabel="Renaming…" danger onConfirm={onConfirm} onClose={onClose}>Pick a name.</ActionSheet>)
  expect(screen.queryByRole('dialog')).toBeNull()
  await waitFor(() => expect(sheet()).toBeTruthy())
  expect(sheet()).toMatchObject({ title: 'Rename', dismissible: true })
  expect(sheet().rows).toEqual([
    { id: 'text', kind: 'text', label: 'Pick a name.' },
    { id: 'value', kind: 'textfield', label: 'New name', value: 'old', disabled: false, keyboard: 'plain', focus: true },
    { id: 'submit', kind: 'submit', label: 'Rename', destructive: true, disabled: true },
    { id: 'cancel', label: 'Cancel', button: true, disabled: false },
  ])
  fire('onField', 'value', ' new ')
  await waitFor(() => expect(row('submit').disabled).toBe(false))
  fire('onSubmit', 'submit')
  await waitFor(() => expect(row('submit')).toMatchObject({ label: 'Renaming…', disabled: true }))
  expect(sheet().dismissible).toBe(false)
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith('new')
  fire('onRow', 'cancel')
  expect(onClose).not.toHaveBeenCalled()
  await act(async () => fail(new Error('Name taken')))
  await waitFor(() => expect(row('error')).toEqual({ id: 'error', kind: 'text', label: 'Name taken', destructive: true }))
  expect(row('submit')).toMatchObject({ label: 'Rename', disabled: false })
  fire('onRow', 'cancel')
  expect(onClose).toHaveBeenCalledOnce()
})

it('a Save right after the last letter sends that letter', async () => {
  const onConfirm = vi.fn().mockResolvedValue(undefined)
  render(<ActionSheet title="Rename" inputLabel="New name" actionLabel="Rename" onConfirm={onConfirm} onClose={vi.fn()} />)
  await waitFor(() => expect(sheet()).toBeTruthy())
  await act(async () => {
    for (const [on, row, value] of [['onField', 'value', 'Harbour'], ['onSubmit', 'submit']]) {
      window.dispatchEvent(new CustomEvent('crosspoint-sheet', { detail: { id: sheet().id, on, row, value } }))
    }
  })
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith('Harbour')
})

it('ActionSheet with a control in its text stays a web sheet', () => {
  render(<ActionSheet title="Import" actionLabel="Import" onConfirm={vi.fn()} onClose={vi.fn()}>Text <label><input type="checkbox" /> Replace</label></ActionSheet>)
  expect(screen.getByRole('dialog')).toBeTruthy()
  expect(sheet()).toBeUndefined()
})

it('SaveRecoveryToken cannot be closed until the toggle is on', async () => {
  const onDone = vi.fn()
  render(<SaveRecoveryToken token="xp1_abc" onDone={onDone} />)
  await waitFor(() => expect(sheet()).toBeTruthy())
  expect(sheet().dismissible).toBe(false)
  expect(row('token')).toMatchObject({ kind: 'text', label: 'xp1_abc', copyValue: 'xp1_abc' })
  expect(row('done').disabled).toBe(true)
  fire('onSubmit', 'done')
  expect(onDone).not.toHaveBeenCalled()
  fire('onField', 'saved', 'true')
  await waitFor(() => expect(row('done').disabled).toBe(false))
  fire('onSubmit', 'done')
  expect(onDone).toHaveBeenCalledOnce()
})

it('keeps every picture when they load at different times', async () => {
  const urls = ['1', '300', '301', '600']
  const { result } = renderHook(() => useDataUrls(urls))
  await waitFor(() => expect(Object.keys(result.current)).toEqual(urls), { timeout: 2000 })
})
