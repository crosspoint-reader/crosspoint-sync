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
  fireEvent.click(screen.getByRole('switch', { name: 'Hyphenation' }))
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
  fireEvent.click(await screen.findByRole('switch', { name: 'Hyphenation' }))
  expect(await screen.findByText(/Write rejected/)).toBeTruthy()
  let finishRetry
  listReaderSettings.mockReturnValueOnce(new Promise(resolve => { finishRetry = resolve }))
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  const checkbox = screen.getByRole('switch', { name: 'Hyphenation' })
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
  fireEvent.click(screen.getByRole('button', { name: /Connectivity/ }))
  expect(screen.getByRole('textbox', { name: 'Sync server' }).type).toBe('text')
})

it('uses hasPassword for new credential keys and never puts a stored password in the field', async () => {
  listReaderSettings.mockResolvedValue([
    { key: 'futureSecret', name: 'Future secret', category: 'Account', type: 'string', value: null, hasPassword: true },
    { key: 'koPassword', name: 'KOReader password', category: 'Account', type: 'string', value: 'old-secret' },
  ])
  render(<ReaderSettings device={reader} />)
  expect((await screen.findByLabelText('Future secret')).type).toBe('password')
  expect(screen.getByLabelText('Future secret').value).toBe('')
  expect(screen.getByLabelText('KOReader password').value).toBe('')
  expect(screen.getByLabelText('Future secret').placeholder).toBe('Enter new value')
  expect(screen.getByRole('button', { name: 'Clear Future secret' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Clear KOReader password' })).toBeTruthy()
  expect(screen.getAllByText('Set')).toHaveLength(2)
})

it('saves a password from hasPassword readback without offering an empty Save', async () => {
  const before = { key: 'futureSecret', name: 'Future secret', category: 'Account', type: 'string', value: null, hasPassword: false }
  listReaderSettings.mockResolvedValueOnce([before]).mockResolvedValueOnce([{ ...before, hasPassword: true }])
  render(<ReaderSettings device={reader} />)
  const input = await screen.findByLabelText('Future secret')
  fireEvent.change(input, { target: { value: 'x' } })
  fireEvent.change(input, { target: { value: '' } })
  expect(screen.queryByRole('button', { name: 'Save Future secret' })).toBeNull()
  fireEvent.change(input, { target: { value: 'new-secret' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Future secret' }))
  await waitFor(() => expect(updateReaderSettings).toHaveBeenCalledWith('http://reader', { futureSecret: 'new-secret' }))
  expect(await screen.findByText('Reader setting updated')).toBeTruthy()
  expect(screen.getByLabelText('Future secret').value).toBe('')
  expect(screen.getByText('Set')).toBeTruthy()
})

it('does not claim a password update succeeded after an ambiguous write', async () => {
  const setting = { key: 'futureSecret', name: 'Future secret', category: 'Account', type: 'string', value: null, hasPassword: true }
  listReaderSettings.mockResolvedValue([setting])
  updateReaderSettings.mockRejectedValueOnce(new Error('Write timed out'))
  render(<ReaderSettings device={reader} />)
  fireEvent.change(await screen.findByLabelText('Future secret'), { target: { value: 'replacement' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Future secret' }))
  expect(await screen.findByText('Write timed out')).toBeTruthy()
  expect(screen.queryByText('Reader setting updated')).toBeNull()
})

it('requires confirmation to clear a stored password', async () => {
  const before = { key: 'futureSecret', name: 'Future secret', category: 'Account', type: 'string', value: null, hasPassword: true }
  listReaderSettings.mockResolvedValueOnce([before]).mockResolvedValueOnce([{ ...before, hasPassword: false }])
  render(<ReaderSettings device={reader} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Clear Future secret' }))
  expect(screen.getByText('Remove the stored value from this reader?')).toBeTruthy()
  expect(updateReaderSettings).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Confirm clear' }))
  await waitFor(() => expect(updateReaderSettings).toHaveBeenCalledWith('http://reader', { futureSecret: '' }))
  expect(await screen.findByText('Not set')).toBeTruthy()
})

it('omits settings without a category because those are for plugins', async () => {
  listReaderSettings.mockResolvedValue([...settings, { key: 'pluginSetting', name: 'Plugin setting', type: 'toggle', value: 1 }])
  render(<ReaderSettings device={reader} />)
  await screen.findByText('Reader Font Size')
  expect(screen.queryByText('Plugin setting')).toBeNull()
})

it('hides unverified values when write and readback both fail', async () => {
  listReaderSettings.mockResolvedValueOnce(settings).mockRejectedValueOnce(new Error('Reader disconnected'))
  updateReaderSettings.mockRejectedValueOnce(new Error('Write timed out'))
  render(<ReaderSettings device={reader} />)
  fireEvent.click(await screen.findByRole('switch', { name: 'Hyphenation' }))
  expect(await screen.findByText(/may have changed/)).toBeTruthy()
  expect(screen.queryByRole('switch', { name: 'Hyphenation' })).toBeNull()
})

it('searches names and categories without losing a draft or changing the open groups', async () => {
  render(<ReaderSettings device={reader} />)
  const search = await screen.findByRole('searchbox')
  const filter = value => fireEvent.change(search, { target: { value } })
  expect(screen.queryByRole('textbox')).toBeNull()
  filter(' SERVER ')
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'draft' } })
  filter('draft')
  expect(screen.getByText('No matching settings.')).toBeTruthy()
  filter('connectivity')
  expect(screen.getByRole('textbox').value).toBe('draft')
  filter('')
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Connectivity/ }))
  expect(screen.getByRole('textbox').value).toBe('draft')
  expect(updateReaderSettings).not.toHaveBeenCalled()
})
