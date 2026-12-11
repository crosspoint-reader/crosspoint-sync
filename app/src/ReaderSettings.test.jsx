// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

vi.mock('./device.js', () => ({ listReaderSettings: vi.fn(), updateReaderSettings: vi.fn() }))
vi.mock('./api.js', () => ({ isApp: false, api: { readerSettings: vi.fn(), saveReaderSettings: vi.fn(), deleteReaderSettings: vi.fn() } }))
import ReaderSettings from './ReaderSettings.jsx'
import { listReaderSettings, updateReaderSettings } from './device.js'
import { api } from './api.js'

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
  api.readerSettings.mockResolvedValue({ snapshot: null })
  api.saveReaderSettings.mockImplementation(async (_, payload) => ({ ...payload, saved_at: 123 }))
  api.deleteReaderSettings.mockResolvedValue({ snapshot: null })
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('shows a connected reader settings and changes one key in guest mode', async () => {
  render(<ReaderSettings device={reader} />)
  expect(await screen.findByText('Reader Font Size')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Sync settings' })).toBeNull()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Hyphenation' }))
  await waitFor(() => expect(updateReaderSettings).toHaveBeenCalledWith('http://reader', { hyphenationEnabled: 1 }))
})

it('saves a portable snapshot and requires a second tap to apply it', async () => {
  api.readerSettings.mockResolvedValue({ snapshot: { version: 1, settings: [{ key: 'fontSize', type: 'enum', value: 0, option: '12 pt' }] }, source_device: 'X3' })
  render(<ReaderSettings device={reader} session={{ username: 'me' }} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Apply saved settings' }))
  const review = await screen.findByRole('dialog', { name: 'Apply saved settings' })
  expect(review.getAttribute('aria-modal')).toBe('true')
  expect(within(review).getByText('Reader Font Size')).toBeTruthy()
  expect(within(review).getByText('14 pt → 12 pt')).toBeTruthy()
  expect(updateReaderSettings).toHaveBeenCalledTimes(0)
  fireEvent.click(await screen.findByRole('button', { name: 'Apply 1 setting' }))
  await waitFor(() => expect(updateReaderSettings).toHaveBeenCalledWith('http://reader', { fontSize: 0 }))
  fireEvent.click(screen.getByRole('button', { name: 'Sync settings' }))
  await waitFor(() => expect(api.saveReaderSettings).toHaveBeenCalled())
  expect(JSON.stringify(api.saveReaderSettings.mock.calls[0][1])).not.toContain('koServerUrl')
})

it('explains and confirms deletion of the saved copy without changing the reader', async () => {
  api.readerSettings.mockResolvedValue({ snapshot: { version: 1, settings: [{ key: 'hyphenationEnabled', type: 'toggle', value: 1 }] }, source_device: 'X3' })
  const session = { username: 'me' }
  render(<ReaderSettings device={reader} session={session} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Delete saved settings' }))
  const confirmation = screen.getByRole('dialog', { name: 'Delete saved settings' })
  expect(confirmation.getAttribute('aria-modal')).toBe('true')
  expect(within(confirmation).getByText(/Settings already on this reader stay unchanged/)).toBeTruthy()
  expect(api.deleteReaderSettings).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Delete from sync account' }))
  await waitFor(() => expect(api.deleteReaderSettings).toHaveBeenCalledWith(session))
  expect(screen.queryByRole('button', { name: 'Apply saved settings' })).toBeNull()
  expect(updateReaderSettings).not.toHaveBeenCalled()
})

it('does not add an unpreviewed setting if the reader changes before confirmation', async () => {
  api.readerSettings.mockResolvedValue({ snapshot: { version: 1, settings: [
    { key: 'fontSize', type: 'enum', value: 0, option: '12 pt' },
    { key: 'hyphenationEnabled', type: 'toggle', value: 1 },
  ] }, source_device: 'X3' })
  const initial = [{ ...settings[0] }, { ...settings[1], value: 1 }, settings[2]]
  listReaderSettings.mockResolvedValueOnce(initial).mockResolvedValueOnce(initial).mockResolvedValueOnce(settings)
  render(<ReaderSettings device={reader} session={{ username: 'me' }} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Apply saved settings' }))
  const review = await screen.findByRole('dialog', { name: 'Apply saved settings' })
  fireEvent.click(within(review).getByText('1 skipped setting'))
  expect(within(review).getByText(/hyphenationEnabled: Already set/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Apply 1 setting' }))
  await waitFor(() => expect(updateReaderSettings).toHaveBeenCalled())
  expect(updateReaderSettings).toHaveBeenCalledWith('http://reader', { fontSize: 0 })
})

it('requires another review if a previewed setting changes before confirmation', async () => {
  api.readerSettings.mockResolvedValue({ snapshot: { version: 1, settings: [{ key: 'fontSize', type: 'enum', value: 0, option: '12 pt' }] }, source_device: 'X3' })
  listReaderSettings.mockResolvedValueOnce(settings).mockResolvedValueOnce(settings)
    .mockResolvedValueOnce([{ ...settings[0], value: 0, options: ['14 pt', '12 pt'] }, ...settings.slice(1)])
  render(<ReaderSettings device={reader} session={{ username: 'me' }} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Apply saved settings' }))
  expect(within(await screen.findByRole('dialog', { name: 'Apply saved settings' })).getByText('14 pt → 12 pt')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Apply 1 setting' }))
  expect(await screen.findByText(/Reader settings changed since the preview/)).toBeTruthy()
  expect(updateReaderSettings).not.toHaveBeenCalled()
})

it('explains when the firmware has no settings endpoint', async () => {
  listReaderSettings.mockResolvedValue(null)
  render(<ReaderSettings device={reader} />)
  expect(await screen.findByText(/Update your reader firmware/)).toBeTruthy()
})

it('reports a partial firmware write after reading settings back', async () => {
  const saved = { version: 1, settings: [
    { key: 'fontSize', type: 'enum', value: 0, option: '12 pt' },
    { key: 'hyphenationEnabled', type: 'toggle', value: 1 },
  ] }
  api.readerSettings.mockResolvedValue({ snapshot: saved, source_device: 'X3' })
  listReaderSettings.mockResolvedValueOnce(settings).mockResolvedValueOnce(settings).mockResolvedValueOnce(settings)
    .mockResolvedValueOnce([{ ...settings[0], value: 0 }, settings[1], settings[2]])
  render(<ReaderSettings device={reader} session={{ username: 'me' }} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Apply saved settings' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Apply 2 settings' }))
  expect(await screen.findByText(/1 setting applied; 1 did not take effect/)).toBeTruthy()
})

it('does not send a numeric value outside the reader step', async () => {
  listReaderSettings.mockResolvedValue([{ key: 'screenMargin', name: 'Screen margin', category: 'Reader', type: 'value', value: 10, min: 5, max: 40, step: 5 }])
  render(<ReaderSettings device={reader} />)
  const input = await screen.findByRole('spinbutton', { name: 'Screen margin' })
  fireEvent.change(input, { target: { value: '12' } })
  fireEvent.blur(input)
  expect(updateReaderSettings).not.toHaveBeenCalled()
  expect(input.value).toBe('10')
})

it('does not turn a cleared numeric field into zero', async () => {
  listReaderSettings.mockResolvedValue([{ key: 'screenMargin', name: 'Screen margin', category: 'Reader', type: 'value', value: 5, min: 0, max: 10, step: 1 }])
  render(<ReaderSettings device={reader} />)
  const input = await screen.findByRole('spinbutton', { name: 'Screen margin' })
  fireEvent.change(input, { target: { value: '' } })
  fireEvent.blur(input)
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
  expect(await screen.findByText(/Reader rejected folder/)).toBeTruthy()
  expect(input.value).toBe('/Books')
})

it('warns when a write cannot be verified after the reader disconnects', async () => {
  api.readerSettings.mockResolvedValue({ snapshot: { version: 1, settings: [{ key: 'fontSize', type: 'enum', value: 0, option: '12 pt' }] }, source_device: 'X3' })
  listReaderSettings.mockResolvedValueOnce(settings).mockResolvedValueOnce(settings).mockResolvedValueOnce(settings)
    .mockRejectedValueOnce(new Error('Reader disconnected'))
  render(<ReaderSettings device={reader} session={{ username: 'me' }} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Apply saved settings' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Apply 1 setting' }))
  expect(await screen.findByText(/may have changed, but the connection was lost before verification/)).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('checkbox', { name: 'Hyphenation' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByRole('checkbox', { name: 'Hyphenation' })).toBeTruthy()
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

it('keeps a newly saved snapshot when an older account load finishes later', async () => {
  let finishLoad
  api.readerSettings.mockReturnValue(new Promise(resolve => { finishLoad = resolve }))
  render(<ReaderSettings device={reader} session={{ username: 'me' }} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Sync settings' }))
  await screen.findByText(/Saved 2 settings/)
  finishLoad({ snapshot: null })
  expect(await screen.findByRole('button', { name: 'Apply saved settings' })).toBeTruthy()
})

it('keeps a pending account load when saving fails before the account write', async () => {
  let finishLoad
  api.readerSettings.mockReturnValue(new Promise(resolve => { finishLoad = resolve }))
  listReaderSettings.mockResolvedValueOnce(settings).mockRejectedValueOnce(new Error('Reader disconnected'))
  render(<ReaderSettings device={reader} session={{ username: 'me' }} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Sync settings' }))
  expect(await screen.findByText(/Reader disconnected/)).toBeTruthy()
  finishLoad({ snapshot: { version: 1, settings: [] }, source_device: 'X3' })
  expect(await screen.findByRole('button', { name: 'Apply saved settings' })).toBeTruthy()
})

it('retries a failed account load', async () => {
  api.readerSettings.mockRejectedValueOnce(new Error('Account unavailable'))
    .mockResolvedValueOnce({ snapshot: { version: 1, settings: [] }, source_device: 'X3' })
  render(<ReaderSettings device={reader} session={{ username: 'me' }} />)
  expect(await screen.findByText(/Account unavailable/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Retry saved settings' }))
  await screen.findByRole('button', { name: 'Apply saved settings' })
  expect(api.readerSettings).toHaveBeenCalledTimes(2)
})

it('reads the actual setting after an ambiguous write failure', async () => {
  const before = [{ ...settings[2] }]
  const after = [{ ...settings[2], value: 'https://new.example' }]
  listReaderSettings.mockResolvedValueOnce(before).mockResolvedValueOnce(after)
  updateReaderSettings.mockRejectedValueOnce(new Error('Write timed out'))
  render(<ReaderSettings device={reader} />)
  const input = await screen.findByRole('textbox', { name: 'Sync server' })
  fireEvent.change(input, { target: { value: 'https://new.example' } })
  fireEvent.blur(input)
  await waitFor(() => expect(input.value).toBe('https://new.example'))
  expect(listReaderSettings).toHaveBeenCalledTimes(2)
})

it('hides unverified values when write and readback both fail', async () => {
  listReaderSettings.mockResolvedValueOnce(settings).mockRejectedValueOnce(new Error('Reader disconnected'))
  updateReaderSettings.mockRejectedValueOnce(new Error('Write timed out'))
  render(<ReaderSettings device={reader} />)
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Hyphenation' }))
  expect(await screen.findByText(/may have changed/)).toBeTruthy()
  expect(screen.queryByRole('checkbox', { name: 'Hyphenation' })).toBeNull()
})

it('shows deletion errors inside the confirmation sheet', async () => {
  api.readerSettings.mockResolvedValue({ snapshot: { version: 1, settings: [] }, source_device: 'X3' })
  api.deleteReaderSettings.mockRejectedValueOnce(new Error('Delete failed'))
  render(<ReaderSettings device={reader} session={{ username: 'me' }} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Delete saved settings' }))
  const sheet = screen.getByRole('dialog', { name: 'Delete saved settings' })
  fireEvent.click(within(sheet).getByRole('button', { name: 'Delete from sync account' }))
  expect(await within(sheet).findByText('Delete failed')).toBeTruthy()
})

it('shows apply preflight errors inside the review sheet', async () => {
  api.readerSettings.mockResolvedValue({ snapshot: { version: 1, settings: [{ key: 'fontSize', type: 'enum', value: 0, option: '12 pt' }] }, source_device: 'X3' })
  listReaderSettings.mockResolvedValueOnce(settings).mockResolvedValueOnce(settings)
    .mockRejectedValueOnce(new Error('Reader disconnected'))
  render(<ReaderSettings device={reader} session={{ username: 'me' }} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Apply saved settings' }))
  const sheet = await screen.findByRole('dialog', { name: 'Apply saved settings' })
  fireEvent.click(within(sheet).getByRole('button', { name: 'Apply 1 setting' }))
  expect(await within(sheet).findByText('Reader disconnected')).toBeTruthy()
})
