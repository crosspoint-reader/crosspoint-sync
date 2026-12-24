// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'

vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./nativeSheet.testing.js')).invoke }))
vi.mock('./tabbar.js', () => ({ useSheet() {} }))
import { fire, row, setNative, sheet } from './nativeSheet.testing.js'
import ShareSheet from './ShareSheet.jsx'

beforeEach(() => {
  setNative(true)
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:card' }
    static revokeObjectURL() {}
  })
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  setNative(false)
})
const card = async () => new Blob(['image'], { type: 'image/png' })

it('shares a clipping from the native sheet, as an image or as text', async () => {
  const share = vi.fn().mockResolvedValue(undefined)
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { userAgent: 'iPhone', share, canShare: () => true, clipboard: { writeText } })
  const onClose = vi.fn()
  const view = render(<ShareSheet clipping heading="Share clipping" meta={{ quote: 'A line', title: 'The Book', note: 'My note' }}
    render={card} renderKey="clip" onClose={onClose} />)
  await waitFor(() => expect(row('card').image).toMatch(/^data:image\/png/))
  expect(view.container.innerHTML).toBe('')
  expect(row('share').label).toBe('Share image')
  fire('onSubmit', 'share')
  await waitFor(() => expect(share).toHaveBeenCalledWith({ files: [expect.objectContaining({ name: 'clipping.png' })] }))

  fire('onField', 'format', 'Text')
  fire('onField', 'note', 'true')
  await waitFor(() => expect(row('markdown')?.value).toBe('> A line\n\nMy note\n\n— The Book'))
  expect(row('markdown').label).toBe('Markdown preview')
  fire('onRow', 'copy-markdown')
  await waitFor(() => expect(row('status').label).toBe('Markdown copied to the clipboard.'))
  expect(writeText).toHaveBeenCalledWith('> A line\n\nMy note\n\n— The Book')
  fire('onDismiss')
  expect(onClose).toHaveBeenCalled()
})

it("passes a card's own controls through", async () => {
  const onField = vi.fn()
  render(<ShareSheet heading="Share your stats" meta={{ title: 'Year' }} render={card} renderKey="year" onClose={() => {}}
    controls={{ rows: [{ id: 'period', kind: 'segmented', label: '', value: 'year', options: [] }], onField }} />)
  await waitFor(() => expect(sheet()?.rows[0].id).toBe('period'))
  fire('onField', 'period', 'week')
  expect(onField).toHaveBeenCalledWith('period', 'week')
})
