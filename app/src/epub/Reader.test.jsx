// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

const back = vi.hoisted(() => { window.CrossPointReader = { configure() {} }; return {} })
vi.mock('@tauri-apps/api/app', () => ({ onBackButtonPress: async press => { back.press = press; return { unregister() {} } } }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('../tabbar.js', () => ({ useNativeButton() {}, useSheet() {} }))
import { invoke } from '@tauri-apps/api/core'
import Reader from './Reader.jsx'

beforeEach(() => { HTMLDialogElement.prototype.showModal = HTMLDialogElement.prototype.close = () => {} })
afterEach(() => { cleanup(); delete back.press })

it.each([
  ['is loading', () => new Promise(() => {}), 'Opening book…'],
  ['cannot be opened', async () => { throw Error('Not a book') }, 'Not a book'],
])('closes on Android back while a book %s', async (_, read, text) => {
  invoke.mockImplementation(read)
  const onClose = vi.fn()
  render(<Reader file={{ name: 'Book.epub' }} onClose={onClose} />)
  await screen.findByText(text)
  expect(back.press).toBeDefined()
  back.press()
  expect(onClose).toHaveBeenCalledOnce()
})
