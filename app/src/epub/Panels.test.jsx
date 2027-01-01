// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('../ui.jsx', () => ({ filesOnly: () => undefined, Sheet: ({ children }) => <div>{children}</div> }))
import Panels from './Panels.jsx'

afterEach(cleanup)

it('uses the latest synced bookmark name when Rename opens', () => {
  const props = { panel: 'Bookmarks', close: vi.fn(), book: {}, links: [], go: vi.fn(),
    prefs: {}, fonts: [], change: vi.fn(), edit: vi.fn(), duo: false }
  const mark = { id: 'bookmark', name: 'Old name', percentage: 0.4 }
  const view = render(<Panels {...props} bookmarks={[mark]} />)
  view.rerender(<Panels {...props} bookmarks={[{ ...mark, name: 'Synced name' }]} />)
  fireEvent.click(screen.getByRole('button', { name: 'Rename bookmark' }))
  expect(screen.getByRole('textbox', { name: 'Bookmark name' }).value).toBe('Synced name')
})
