// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('../nativeSheet.testing.js')).invoke }))
vi.mock('../ui.jsx', () => ({ Sheet: () => null, Card: () => null, Toggle: () => null }))
import { fire, row, setNative, sheet } from '../nativeSheet.testing.js'
import Panels from './Panels.jsx'
import { preferences } from './preferences.jsx'

beforeEach(() => setNative(true))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  setNative(false)
})
const props = { close: vi.fn(), book: { toc: [], chapters: [] }, links: [], go: vi.fn(), fonts: [], change: vi.fn(), bookmarks: [], edit: vi.fn(), duo: false }

it('changes appearance live and keeps More options below the fold', async () => {
  const prefs = preferences()
  render(<Panels {...props} panel="Appearance" prefs={prefs} />)
  await waitFor(() => expect(sheet()).toMatchObject({ title: 'Appearance', back: false }))
  expect(row('size')).toMatchObject({ kind: 'stepper', value: '20', min: 12, max: 40, step: 2 })
  expect(row('align').options[0]).toEqual({ value: 'Justify', label: 'Justify', sfSymbol: 'text.justify' })
  expect(row('paper')).toMatchObject({ value: 'Automatic', options: ['Automatic', 'White', 'Cream', 'Sand', 'Slate', 'Black'].map(value => ({ value })) })
  fire('onField', 'paper', 'Cream')
  expect(props.change).toHaveBeenLastCalledWith({ ...prefs, paper: 'Cream' })
  fire('onField', 'size', '22')
  expect(props.change).toHaveBeenLastCalledWith({ ...prefs, size: 22 })
  const ids = sheet().rows.map((r) => r.id)
  expect(row('more')).toEqual({ id: 'more', label: 'More options', fold: true })
  expect(ids.slice(ids.indexOf('more') + 1, ids.indexOf('more') + 3)).toEqual(['section-Spacing', 'line'])
  fire('onField', 'hyphens', 'false')
  expect(props.change).toHaveBeenLastCalledWith({ ...prefs, hyphens: false })
  fire('onField', 'focus', 'true')
  expect(props.change).toHaveBeenLastCalledWith({ ...prefs, focus: true })
})

it('renames and removes a bookmark on its own page', async () => {
  const mark = { id: 'm1', name: 'Old', percentage: 0.4 }
  render(<Panels {...props} panel="Bookmarks" prefs={preferences()} bookmarks={[mark]} />)
  await waitFor(() => expect(row('mark-m1')).toMatchObject({ label: 'Old', detail: '40%' }))
  fire('onRow', 'mark-m1')
  await waitFor(() => expect(row('name')).toMatchObject({ kind: 'textfield', value: 'Old' }))
  fire('onField', 'name', 'New')
  fire('onSubmit', 'save')
  expect(props.edit).toHaveBeenCalledWith({ ...mark, name: 'New' })
  fire('onRow', 'mark-m1')
  fire('onRow', 'remove')
  expect(props.edit).toHaveBeenLastCalledWith({ id: 'm1', deleted: 1 })
})

it('jumps to a chapter or a percentage, and starts each bookmark with its own name', async () => {
  const toc = [{ label: 'One' }, { label: 'Two' }]
  const view = render(<Panels {...props} panel="Contents" book={{ toc, chapters: [], ends: [0.5, 1] }} entry={toc[1]} prefs={preferences()} />)
  await waitFor(() => expect(row('toc-1')).toEqual({ id: 'toc-1', label: 'Two', sfSymbol: 'checkmark' }))
  fire('onRow', 'toc-0')
  expect(props.go).toHaveBeenLastCalledWith(toc[0])
  fire('onField', 'percent', '75')
  fire('onRow', 'percent')
  expect(props.go).toHaveBeenLastCalledWith({ index: 1, position: { percentage: 0.75 } })
  fire('onField', 'percent', '75,5')
  fire('onRow', 'percent')
  expect(props.go).toHaveBeenLastCalledWith({ index: 1, position: { percentage: 0.755 } })
  view.unmount()

  render(<Panels {...props} panel="Bookmarks" prefs={preferences()} bookmarks={[{ id: 'a', name: 'Storm' }, { id: 'b', name: 'Lamp' }]} />)
  await waitFor(() => expect(row('mark-a')).toBeTruthy())
  fire('onRow', 'mark-a')
  await waitFor(() => expect(row('name').value).toBe('Storm'))
  fire('onBack')
  await waitFor(() => expect(row('name')).toBeUndefined())
  fire('onRow', 'mark-b')
  await waitFor(() => expect(row('name').value).toBe('Lamp'))
})
