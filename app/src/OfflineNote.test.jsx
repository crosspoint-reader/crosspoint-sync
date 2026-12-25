// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { ErrorNote, OfflineContext, OfflineNote, plainError, reason } from './ui.jsx'

afterEach(cleanup)

it('says that the server can’t be reached, and that the page may be old where it can be', () => {
  const page = (offline, props) => <OfflineContext.Provider value={offline}><OfflineNote {...props} /></OfflineContext.Provider>
  const view = render(page(false))
  expect(screen.queryByRole('status')).toBeNull()
  view.rerender(page(true))
  expect(screen.getByRole('status').textContent.trim()).toBe('Can’t connect. This may be out of date.')
  view.rerender(page(false, { error: Object.assign(new Error('Failed to fetch'), { unreachable: true }) }))
  expect(screen.getByRole('alert').textContent.trim()).toBe('Can’t connect. Nothing is saved here yet.')
  view.rerender(page(true, { stale: false }))
  expect(screen.getByRole('status').textContent.trim()).toBe('Can’t reach the sync server.')
})

it('an empty page explains a missing connection and keeps the server’s own errors', () => {
  const view = render(<ErrorNote error={Object.assign(new Error('Failed to fetch'), { unreachable: true })} />)
  expect(screen.getByRole('alert').textContent).toBe('Can’t connect. Nothing is saved here yet.')
  view.rerender(<ErrorNote error={new Error('Server error 500')} />)
  expect(view.container.textContent).toBe('Server error 500')
})

it('leaves out the technical text of a lost connection after "Couldn’t load"', () => {
  expect(reason(Object.assign(new Error('error sending request for url (http://x)'), { unreachable: true }))).toBe('')
  expect(reason(new Error('Server error 500'))).toBe(' (Server error 500)')
})

it('puts a lost connection in plain words and keeps every other error', () => {
  expect(plainError('error sending request for url (https://m.gutenberg.org/ebooks.opds/)')).toBe('Can’t connect.')
  expect(plainError('TypeError: Failed to fetch')).toBe('Can’t connect.')
  expect(plainError("Couldn't reach your reader: error sending request for url (http://crosspoint.local/)")).toBe("Couldn't reach your reader.")
  expect(plainError('error decoding response body: request or response body error: error reading a body from connection: end of file before message length reached')).toBe('Can’t connect.')
  expect(plainError('error decoding response body: Invalid gzip header')).toBe('error decoding response body: Invalid gzip header')
  expect(plainError('Matched to Load failed')).toBe('Matched to Load failed') // a book title
  expect(plainError('Server error 500')).toBe('Server error 500')
  expect(plainError(undefined)).toBe(undefined)
})
