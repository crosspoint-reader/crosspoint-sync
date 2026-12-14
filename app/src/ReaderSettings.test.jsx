// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('./device.js', () => ({ listReaderSettings: vi.fn(), updateReaderSettings: vi.fn() }))
import ReaderSettings from './ReaderSettings.jsx'
import { listReaderSettings, updateReaderSettings } from './device.js'

const reader = { state: 'ok', base: 'http://reader', status: { device: 'X4', version: '2.0', firmwareFamily: 'crosspoint' } }
const settings = [
  { key: 'fontSize', name: 'Reader Font Size', category: 'Reader', type: 'enum', value: 1, options: ['12 pt', '14 pt'] },
  { key: 'hyphenationEnabled', name: 'Hyphenation', category: 'Reader', type: 'toggle', value: 0 },
  { key: 'koServerUrl', name: 'Sync server', category: 'Connectivity', type: 'string', value: 'https://sync.example' },
]
beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  listReaderSettings.mockResolvedValue(settings)
  updateReaderSettings.mockResolvedValue(undefined)
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('shows a connected reader settings and changes one key in guest mode', async () => {
  render(<ReaderSettings device={reader} />)
  expect(await screen.findByText('Reader Font Size')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Sync settings' })).toBeNull()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Hyphenation' }))
  await waitFor(() => expect(updateReaderSettings).toHaveBeenCalledWith('http://reader', { hyphenationEnabled: 1 }))
})

it('explains when the firmware has no settings endpoint', async () => {
  listReaderSettings.mockResolvedValue(null)
  render(<ReaderSettings device={reader} />)
  expect(await screen.findByText(/Update your reader firmware/)).toBeTruthy()
})

it('does not send a numeric value outside the reader step', async () => {
  listReaderSettings.mockResolvedValue([{ key: 'screenMargin', name: 'Screen margin', category: 'Reader', type: 'value', value: 10, min: 5, max: 40, step: 5 }])
  render(<ReaderSettings device={reader} />)
  const input = await screen.findByRole('spinbutton', { name: 'Screen margin' })
  fireEvent.change(input, { target: { value: '12' } })
  fireEvent.blur(input)
  expect(updateReaderSettings).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Save Screen margin' }))
  expect(input.value).toBe('10')
})

it('does not turn a cleared numeric field into zero', async () => {
  listReaderSettings.mockResolvedValue([{ key: 'screenMargin', name: 'Screen margin', category: 'Reader', type: 'value', value: 5, min: 0, max: 10, step: 1 }])
  render(<ReaderSettings device={reader} />)
  const input = await screen.findByRole('spinbutton', { name: 'Screen margin' })
  fireEvent.change(input, { target: { value: '' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Screen margin' }))
  expect(updateReaderSettings).not.toHaveBeenCalled()
  expect(input.value).toBe('5')
})

it('restores a text draft when the reader rejects the change', async () => {
  listReaderSettings.mockResolvedValue([{ key: 'opdsDownloadFolder', name: 'Download folder', category: 'OPDS', type: 'string', value: '/Books' }])
  updateReaderSettings.mockRejectedValueOnce(new Error('Reader rejected folder'))
  render(<ReaderSettings device={reader} />)
  const input = await screen.findByRole('textbox', { name: 'Download folder' })
  fireEvent.change(input, { target: { value: '/Other' } })
  fireEvent.blur(input)
  expect(updateReaderSettings).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Save Download folder' }))
  expect(await screen.findByText(/Reader rejected folder/)).toBeTruthy()
  expect(input.value).toBe('/Books')
})

it('clears a stale loading error after Retry succeeds', async () => {
  listReaderSettings.mockRejectedValueOnce(new Error('Reader disconnected')).mockResolvedValueOnce(settings)
  render(<ReaderSettings device={reader} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  await screen.findByText('Reader Font Size')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('blocks edits while retrying a reader settings load', async () => {
  updateReaderSettings.mockRejectedValueOnce(new Error('Write rejected'))
  render(<ReaderSettings device={reader} />)
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Hyphenation' }))
  expect(await screen.findByText(/Write rejected/)).toBeTruthy()
  let finishRetry
  listReaderSettings.mockReturnValueOnce(new Promise(resolve => { finishRetry = resolve }))
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  const checkbox = screen.getByRole('checkbox', { name: 'Hyphenation' })
  expect(checkbox.disabled).toBe(true)
  fireEvent.click(checkbox)
  expect(updateReaderSettings).toHaveBeenCalledTimes(1)
  finishRetry(settings)
  await waitFor(() => expect(checkbox.disabled).toBe(false))
})

it('reads the actual setting after an ambiguous write failure', async () => {
  const before = [{ ...settings[2] }]
  const after = [{ ...settings[2], value: 'https://new.example' }]
  listReaderSettings.mockResolvedValueOnce(before).mockResolvedValueOnce(after)
  updateReaderSettings.mockRejectedValueOnce(new Error('Write timed out'))
  render(<ReaderSettings device={reader} />)
  const input = await screen.findByRole('textbox', { name: 'Sync server' })
  fireEvent.change(input, { target: { value: 'https://new.example' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Sync server' }))
  await waitFor(() => expect(input.value).toBe('https://new.example'))
  expect(listReaderSettings).toHaveBeenCalledTimes(2)
})

it('masks credential settings while leaving URLs readable', async () => {
  listReaderSettings.mockResolvedValue([
    ...settings,
    { key: 'koPassword', name: 'KOReader password', category: 'Connectivity', type: 'string', value: 'secret' },
    { key: 'opdsPassword', name: 'OPDS password', category: 'OPDS', type: 'string', value: 'other-secret' },
  ])
  render(<ReaderSettings device={reader} />)
  expect((await screen.findByLabelText('KOReader password')).type).toBe('password')
  expect(screen.getByLabelText('OPDS password').type).toBe('password')
  expect(screen.getByRole('textbox', { name: 'Sync server' }).type).toBe('text')
})

it('hides unverified values when write and readback both fail', async () => {
  listReaderSettings.mockResolvedValueOnce(settings).mockRejectedValueOnce(new Error('Reader disconnected'))
  updateReaderSettings.mockRejectedValueOnce(new Error('Write timed out'))
  render(<ReaderSettings device={reader} />)
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Hyphenation' }))
  expect(await screen.findByText(/may have changed/)).toBeTruthy()
  expect(screen.queryByRole('checkbox', { name: 'Hyphenation' })).toBeNull()
})
