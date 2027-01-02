// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('../nativeSheet.testing.js')).invoke }))
vi.mock('../ui.jsx', () => ({ filesOnly: () => undefined, Sheet: () => null, Card: () => null, Toggle: () => null }))
vi.mock('./preferences.jsx', async original => ({ ...await original(), fontLabels: vi.fn() }))
import { fire, row, setNative, sheet } from '../nativeSheet.testing.js'
import Panels from './Panels.jsx'
import { fontLabels, preferences } from './preferences.jsx'
import { saves } from '../fonts/saved.js'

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

it('picks font files from the sheet, also the same ones twice', async () => {
  const addFonts = vi.fn(), picked = vi.spyOn(HTMLInputElement.prototype, 'click')
  const panels = added => <Panels {...props} panel="Appearance" prefs={preferences()} added={added} addFonts={addFonts} />
  const { rerender } = render(panels({}))
  await waitFor(() => expect(row('family').options.at(-1)).toMatchObject({ value: '/add-font', label: 'Add your own font', action: true }))
  fire('onRow', '/add-font')
  expect(picked).toHaveBeenCalledTimes(1)
  picked.mockRestore()
  const file = new File(['x'], 'Bookerly.ttf')
  for (const times of [1, 2]) {
    fireEvent.change(document.querySelector('input[type=file]'), { target: { files: [file] } })
    expect(addFonts).toHaveBeenCalledTimes(times)
  }
  expect(addFonts).toHaveBeenLastCalledWith([file])
  rerender(panels({ error: 'Could not save this font.' }))
  await waitFor(() => expect(row('error')).toMatchObject({ label: 'Could not save this font.', destructive: true }))
})

it('shows that a font is being saved, and picks no other meanwhile', async () => {
  const picked = vi.spyOn(HTMLInputElement.prototype, 'click')
  render(<Panels {...props} panel="Appearance" prefs={preferences()} added={{ adding: true }} />)
  await waitFor(() => expect(row('family').options.at(-1)).toMatchObject({ label: 'Adding your font', sfSymbol: 'hourglass', disabled: true }))
  fire('onRow', '/add-font')
  expect(picked).not.toHaveBeenCalled()
  picked.mockRestore()
})

it('draws the names again after another font was saved under the same name', () => {
  const panels = () => <Panels {...props} fonts={['Lora']} panel="Appearance" prefs={preferences()} />
  const { rerender } = render(panels())
  fontLabels.mockClear()
  rerender(panels())
  expect(fontLabels).not.toHaveBeenCalled()
  saves.Lora = 1
  rerender(panels())
  expect(fontLabels).toHaveBeenCalledTimes(1)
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

it('goes to a search result by its place, and nowhere when it is gone', async () => {
  const hit = (from, match) => ({ index: 0, from, to: from, position: { progress: from, percentage: 0.1 }, label: 'One', before: 'a ', match, after: ' b\ud83c' })
  const search = { query: 'w', setQuery: vi.fn(), message: '1 result', hits: [hit('x.1', 'wave')], opened: { current: 'x.2' }, focus: true }
  const view = render(<Panels {...props} panel="Search" prefs={preferences()} search={search} />)
  await waitFor(() => expect(row('hit-x.1')).toMatchObject({ parts: ['a ', 'wave', ' b\ufffd'], detail: 'One · 10%' }))
  expect(row('query')).toMatchObject({ value: 'w', focus: true })
  fire('onField', 'query', 'wa')
  expect(search.setQuery).toHaveBeenCalledWith('wa')
  props.go.mockClear()
  view.rerender(<Panels {...props} panel="Search" prefs={preferences()} search={{ ...search, hits: [hit('x.2', 'whale')] }} />)
  await waitFor(() => expect(row('hit-x.2').show).toBe(true)) // opened before
  fire('onRow', 'hit-x.1')
  expect(props.go).not.toHaveBeenCalled()
  fire('onRow', 'hit-x.2')
  expect(props.go).toHaveBeenCalledWith(expect.objectContaining({ found: expect.objectContaining({ match: 'whale' }) }))
})

it('jumps to a chapter or a percentage, and starts each bookmark with its own name', async () => {
  const toc = [{ label: 'One', level: 0 }, { label: 'Two', level: 1 }]
  const view = render(<Panels {...props} panel="Contents" book={{ toc, chapters: [], ends: [0.5, 1] }} entry={toc[1]} prefs={preferences()} />)
  await waitFor(() => expect(row('toc-1')).toEqual({ id: 'toc-1', label: 'Two', indent: 20, sfSymbol: 'checkmark' }))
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
