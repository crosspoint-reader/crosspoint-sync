// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

const env = vi.hoisted(() => ({ isApp: false }))
vi.mock('./api.js', () => ({
  get isApp() { return env.isApp },
  showUntitled: vi.fn(() => false),
  setShowUntitled: vi.fn(),
  cached: { readingGoals: () => null },
  api: { health: vi.fn(() => Promise.resolve(null)), review: vi.fn(), setOpds: vi.fn(), opdsSources: vi.fn(), addOpdsSource: vi.fn(), removeOpdsSource: vi.fn(), candidates: vi.fn(), searchConnector: vi.fn(), exportAccount: vi.fn(), importAccount: vi.fn(), oauthBegin: vi.fn(), oauthComplete: vi.fn(), connectors: vi.fn(), linkConnector: vi.fn(), setClientId: vi.fn(), removeClientId: vi.fn(), syncConnector: vi.fn(), unlinkConnector: vi.fn(), clearData: vi.fn(), deleteAccount: vi.fn(), autoPause: vi.fn(), setAutoPause: vi.fn(), crossPaperCounts: vi.fn(), setCrossPaperCounts: vi.fn(async () => ({ include_finished: true })), profile: vi.fn(), setProfile: vi.fn(), setDisplayName: vi.fn(), recoveryToken: vi.fn(() => Promise.resolve({ token: null })), newRecoveryToken: vi.fn(), changePassword: vi.fn() },
}))
vi.mock('./shareCard.js', async (actual) => ({ ...(await actual()), saveFile: vi.fn() }))
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn() }))
vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('./nativeSheet.testing.js')).invoke }))
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }))
let deliver = null
vi.mock('@tauri-apps/plugin-deep-link', () => ({ onOpenUrl: vi.fn(async (fn) => { deliver = fn; return () => (deliver = null) }) }))

const { api, setShowUntitled } = await import('./api.js')
const { getVersion } = await import('@tauri-apps/api/app')
const { fire, row, setNative } = await import('./nativeSheet.testing.js')
const { openUrl } = await import('@tauri-apps/plugin-opener')
const { default: Settings, LinkForm, AccountTransfer, Matches, Picker } = await import('./Settings.jsx')
vi.mock('./tabbar.js', async (orig) => ({ ...(await orig()), useNativeBack: vi.fn() }))
const { useNativeBack } = await import('./tabbar.js')
vi.mock('./ui.jsx', async (orig) => ({ ...(await orig()), notify: vi.fn() }))
const { notify, OfflineContext } = await import('./ui.jsx')

const session = { server: 'https://sync.test' }
const OWN = 'abcdef0123456789abcdef0123456789'
const REDIRECT = 'https://books.example.net/connectors/spotify/callback'
const oauth = (o = {}) => ({ redirect_uri: REDIRECT, client_id: OWN, shared: false, ...o })
const spotify = { id: 'spotify', name: 'Spotify', credential_kind: 'oauth', oauth: oauth() }
const signIn = () => screen.getByRole('button', { name: 'Sign in with Spotify' })
const AUTH = 'https://accounts.spotify.com/authorize?state=s1'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  env.isApp = false
  deliver = null
})

it.each([['signed in', { ...session, username: 'reader' }], ['as a guest', null]])('manages fonts from the settings of the app only, %s', async (_, session) => {
  const props = { session, theme: ['system', vi.fn()], onSession: vi.fn(), onLogout: vi.fn() }
  const { rerender } = render(<Settings {...props} page="fonts" />)
  expect(screen.queryByText('Manage fonts')).toBeNull()
  expect(screen.queryByText('Manage Fonts')).toBeNull()
  env.isApp = true
  rerender(<Settings {...props} />)
  expect(screen.getByRole('link', { name: 'Manage fonts' }).getAttribute('href')).toBe('#/settings/fonts')
  rerender(<Settings {...props} page="fonts" />)
  expect(await screen.findByRole('heading', { name: 'Manage Fonts' })).toBeTruthy()
})

it('only offers the finished CrossPaper count while CrossPaper is shown, defaulting off', async () => {
  const props = { session: { ...session, username: 'reader' }, theme: ['system', vi.fn()], onSession: vi.fn(), onLogout: vi.fn() }
  const { unmount } = render(<Settings {...props} />)
  const show = screen.getByRole('switch', { name: 'Show CrossPaper' })
  const count = screen.getByRole('switch', { name: 'Count CrossPaper editions as books' })
  expect(count.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(count)
  await waitFor(() => expect(count.getAttribute('aria-checked')).toBe('true'))
  expect(api.setCrossPaperCounts).toHaveBeenCalledWith(props.session, true)
  fireEvent.click(show)
  expect(screen.queryByRole('switch', { name: 'Count CrossPaper editions as books' })).toBeNull()
  fireEvent.click(show)
  expect(screen.getByRole('switch', { name: 'Count CrossPaper editions as books' }).getAttribute('aria-checked')).toBe('true')
  unmount()
  render(<Settings {...props} />)
  expect(screen.getByRole('switch', { name: 'Count CrossPaper editions as books' }).getAttribute('aria-checked')).toBe('true')
})

describe('LinkForm', () => {
  it('never shows a token field for an unknown sign-in kind; asks to update the app', () => {
    render(<LinkForm session={session} conn={{ id: 'future', name: 'Future', credential_kind: 'magic' }} onLinked={() => {}} />)
    expect(screen.getByText('Update the CrossPoint Sync app to link Future.')).toBeTruthy()
    expect(screen.queryByPlaceholderText('Paste token')).toBeNull()
  })

  it('still shows the token field for token services', () => {
    render(<LinkForm session={session} conn={{ id: 'readwise', name: 'Readwise', credential_kind: 'token' }} onLinked={() => {}} />)
    expect(screen.getByPlaceholderText('Paste token')).toBeTruthy()
  })

  it('Spotify is a sign-in button, not a token field', () => {
    render(<LinkForm session={session} conn={spotify} onLinked={() => {}} />)
    expect(signIn()).toBeTruthy()
    expect(screen.queryByPlaceholderText('Paste token')).toBeNull()
  })

  it('web: begins on the server and sends this tab to Spotify', async () => {
    api.oauthBegin.mockResolvedValue({ authorize_url: AUTH })
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })
    render(<LinkForm session={session} conn={spotify} onLinked={() => {}} />)
    fireEvent.click(signIn())
    await waitFor(() => expect(assign).toHaveBeenCalledWith(AUTH))
    expect(api.oauthBegin).toHaveBeenCalledWith(session, 'spotify', 'web')
    vi.unstubAllGlobals()
  })

  it('app: opens the browser and finishes when the app link delivers the redirect', async () => {
    env.isApp = true
    api.oauthBegin.mockResolvedValue({ authorize_url: AUTH })
    api.oauthComplete.mockResolvedValue({ linked: true })
    const onLinked = vi.fn()
    render(<LinkForm session={session} conn={spotify} onLinked={onLinked} />)
    fireEvent.click(signIn())
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(AUTH))
    expect(api.oauthBegin).toHaveBeenCalledWith(session, 'spotify', 'app')
    await act(async () => deliver(['https://sync.test/connectors/spotify/callback?state=s1&code=c1']))
    expect(api.oauthComplete).toHaveBeenCalledWith(session, 'spotify', { state: 's1', code: 'c1', error: undefined })
    await waitFor(() => expect(onLinked).toHaveBeenCalled())
  })

  it("app: when no app link fires, notices that the callback page linked it", async () => {
    vi.useFakeTimers()
    env.isApp = true
    api.oauthBegin.mockResolvedValue({ authorize_url: AUTH })
    api.connectors.mockResolvedValueOnce({ connectors: [{ id: 'spotify', linked: false }] })
      .mockResolvedValue({ connectors: [{ id: 'spotify', linked: true }] })
    const onLinked = vi.fn()
    render(<LinkForm session={session} conn={spotify} onLinked={onLinked} />)
    await act(async () => fireEvent.click(signIn()))
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(onLinked).not.toHaveBeenCalled()
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(onLinked).toHaveBeenCalled()
    expect(api.oauthComplete).not.toHaveBeenCalled()
  })

  it('app: accepts callbacks under the server prefix, only from that server', async () => {
    env.isApp = true
    api.oauthBegin.mockResolvedValue({ authorize_url: AUTH })
    api.oauthComplete.mockResolvedValue({ linked: true })
    const prefixed = { server: 'https://sync.test/reading' }
    render(<LinkForm session={prefixed} conn={spotify} onLinked={vi.fn()} />)
    fireEvent.click(signIn())
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(AUTH))
    await act(async () => deliver(['https://other.test/reading/connectors/spotify/callback?state=s1&code=c1']))
    expect(api.oauthComplete).not.toHaveBeenCalled()
    await act(async () => deliver(['https://sync.test/reading/connectors/spotify/callback?state=s1&code=c1']))
    expect(api.oauthComplete).toHaveBeenCalledWith(prefixed, 'spotify', { state: 's1', code: 'c1', error: undefined })
  })
})

describe('Spotify Client ID setup', () => {
  const setup = (o) => render(<LinkForm session={session} conn={{ ...spotify, oauth: oauth(o) }} onLinked={() => {}} />)
  const input = () => screen.getByPlaceholderText('Client ID')
  const saveButton = () => screen.getByRole('button', { name: 'Save Client ID' })

  it("shows the three steps with this server's redirect URI when there's no Client ID yet", () => {
    setup({ client_id: null })
    expect(screen.getByText('Create an app')).toBeTruthy()
    expect(screen.getByText('Add this redirect URI')).toBeTruthy()
    expect(screen.getByText('Paste the Client ID')).toBeTruthy()
    expect(screen.getByText(REDIRECT)).toBeTruthy()
    expect(screen.getByText(/needs Premium, and as the app.s owner it.s allowed in automatically/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Sign in with Spotify' })).toBeNull()
  })

  it('copies the redirect URI', async () => {
    const writeText = vi.fn().mockResolvedValue()
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    setup({ client_id: null })
    fireEvent.click(screen.getByRole('button', { name: 'Copy redirect URI' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(REDIRECT))
    vi.unstubAllGlobals()
  })

  it('checks the format before saving', () => {
    setup({ client_id: null })
    fireEvent.change(input(), { target: { value: 'nope' } })
    expect(screen.getByText('A Client ID is 32 letters and numbers.')).toBeTruthy()
    expect(saveButton().disabled).toBe(true)
    fireEvent.change(input(), { target: { value: ` ${OWN} ` } })
    expect(saveButton().disabled).toBe(false)
  })

  it('saves it, then offers sign-in with that app', async () => {
    api.setClientId.mockResolvedValue({ client_id: OWN })
    setup({ client_id: null })
    fireEvent.change(input(), { target: { value: OWN } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(signIn()).toBeTruthy())
    expect(api.setClientId).toHaveBeenCalledWith(session, 'spotify', OWN)
    expect(screen.getByText('…6789')).toBeTruthy()
  })

  it("shows Spotify's rejection, pointing at the step", async () => {
    api.setClientId.mockRejectedValue(new Error("Spotify doesn't recognize this Client ID. Copy it again from your app's Settings in the Spotify dashboard (step 3)."))
    setup({ client_id: null })
    fireEvent.change(input(), { target: { value: OWN } })
    fireEvent.click(saveButton())
    expect(await screen.findByText(/doesn't recognize this Client ID.*step 3/)).toBeTruthy()
  })

  it('can change or remove it later', async () => {
    api.removeClientId.mockResolvedValue({ client_id: null })
    setup()
    expect(screen.getByText(/INVALID_CLIENT: Invalid redirect URI/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(input()).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(screen.getByText('Create an app')).toBeTruthy()) // no shared app: back to the steps
    expect(api.removeClientId).toHaveBeenCalledWith(session, 'spotify')
  })

  it("with the server's shared app, signs in directly and offers your own as an option", () => {
    setup({ client_id: null, shared: true })
    expect(signIn()).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Use your own Spotify app' }))
    expect(screen.getByText('Create an app')).toBeTruthy()
  })
})


it('Settings provides a Library back destination for both native and HTML navigation', async () => {
  api.connectors.mockResolvedValue({ connectors: [] })
  render(<Settings session={{ ...session, username: 'reader' }} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={vi.fn()} />)
  expect(screen.getByRole('link', { name: 'Back to Library' }).getAttribute('href')).toBe('#/')
  expect(useNativeBack).toHaveBeenCalledWith('#/')
})

it('shows the recovery token and can create one', async () => {
  api.connectors.mockResolvedValue({ connectors: [] })
  api.newRecoveryToken.mockResolvedValue({ token: 'xp1_7_new' })
  render(<Settings page="account" session={{ ...session, username: 'reader' }} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Create recovery token' }))
  expect(await screen.findByText('xp1_7_new')).toBeTruthy()
  api.newRecoveryToken.mockResolvedValue({ token: 'xp1_7_newer' })
  fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
  expect(api.newRecoveryToken).toHaveBeenCalledTimes(1)
  fireEvent.click(await screen.findByRole('button', { name: 'Replace token' }))
  expect(await screen.findByText('xp1_7_newer')).toBeTruthy()
})

it('shows the new recovery token after a password change until it is saved', async () => {
  api.connectors.mockResolvedValue({ connectors: [] })
  api.changePassword.mockResolvedValue({ username: 'reader', token: 'xp1_7_after' })
  render(<Settings page="account" session={{ ...session, username: 'reader' }} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Change sync password' }))
  fireEvent.change(screen.getByPlaceholderText('New password'), { target: { value: 'secret1' } })
  fireEvent.change(screen.getByPlaceholderText(/again/i), { target: { value: 'secret1' } })
  fireEvent.submit(screen.getByPlaceholderText('New password').closest('form'))
  expect(await screen.findByText('xp1_7_after')).toBeTruthy()
  const done = screen.getByRole('button', { name: 'Done' })
  expect(done.disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox', { name: 'I saved it somewhere safe' }))
  fireEvent.click(done)
  await waitFor(() => expect(screen.queryByText('Save your new recovery token')).toBeNull())
})

it('toggles Show books without metadata on this device', async () => {
  api.connectors.mockResolvedValue({ connectors: [] })
  render(<Settings session={{ ...session, username: 'reader' }} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={vi.fn()} />)
  const toggle = screen.getByRole('switch', { name: 'Show books without metadata' })
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(toggle)
  expect(setShowUntitled).toHaveBeenCalledWith(true)
  expect(toggle.getAttribute('aria-checked')).toBe('true')
})

describe('service delivery status', () => {
  const reader = { ...session, username: 'reader' }
  const connector = (extra = {}) => ({ id: 'bookorbit', name: 'BookOrbit', linked: true,
    status: 'ok', queue: { pending: 0, dead: 0 }, ...extra })
  const renderSettings = () => render(<Settings page="services" session={reader} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={vi.fn()} />)

  it('shows queued items and saved clipping failures in Settings', async () => {
    api.connectors.mockResolvedValue({ connectors: [connector({ queue: { pending: 2, dead: 1 },
      queue_errors: [{ kind: 'clipping', count: 1, message: 'clipping has no position (update the reader firmware)' }] })] })
    renderSettings()
    expect(await screen.findByText('2 items waiting to sync · 1 item failed')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('1 clipping: clipping has no position')
  })

  it('names the books behind an error, and shows unmatched books as a note', async () => {
    api.connectors.mockResolvedValue({ connectors: [connector({ queue: { pending: 1, dead: 2 }, queue_errors: [
      { kind: 'book', count: 1, message: 'rate limited', titles: ['Piranesi'] },
      { kind: 'book', count: 4, message: 'no book match', titles: ['A', 'B', 'C', 'D'] },
    ] })] })
    renderSettings()
    expect((await screen.findByRole('alert')).textContent).toBe('1 book: rate limited (Piranesi)')
    expect(screen.getByText('4 books not found in BookOrbit (A, B, C, +1 more)')).toBeTruthy()
  })

  it('labels the queued count as items rather than books', async () => {
    const { notify } = await import('./ui.jsx')
    api.connectors.mockResolvedValue({ connectors: [connector()] })
    api.syncConnector.mockResolvedValue({ queued: 36 })
    renderSettings()
    fireEvent.click(await screen.findByRole('button', { name: 'Sync BookOrbit now' }))
    await waitFor(() => expect(notify).toHaveBeenCalledWith({ title: 'Syncing to BookOrbit', detail: '36 items queued' }))
  })

  it('refreshes pending delivery status and stops polling after the queue finishes', async () => {
    vi.useFakeTimers()
    api.connectors.mockResolvedValueOnce({ connectors: [connector({ queue: { pending: 1, dead: 0 } })] })
      .mockResolvedValue({ connectors: [connector({ queue: { pending: 0, dead: 1 },
        queue_errors: [{ kind: 'clipping', count: 1, message: 'clipping text not found' }] })] })
    await act(async () => renderSettings())
    expect(screen.getByText('1 item waiting to sync')).toBeTruthy()
    await act(async () => vi.advanceTimersByTimeAsync(5000))
    expect(screen.getByText('1 item failed')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('clipping text not found')
    await act(async () => vi.advanceTimersByTimeAsync(15000))
    expect(api.connectors).toHaveBeenCalledTimes(2)
  })
})

describe('in-app destructive confirmations', () => {
  const reader = { ...session, username: 'reader' }
  const connector = { id: 'bookorbit', name: 'BookOrbit', linked: true, status: 'ok' }
  const renderSettings = (onLogout = vi.fn(), page = 'account') => render(<Settings page={page} session={reader} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={onLogout} />)

  beforeEach(() => {
    env.isApp = true
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    vi.spyOn(window, 'prompt').mockReturnValue(null)
    api.connectors.mockResolvedValue({ connectors: [connector] })
    api.unlinkConnector.mockReset().mockResolvedValue({})
    api.clearData.mockReset().mockResolvedValue({})
    api.deleteAccount.mockReset().mockResolvedValue({})
  })

  it.each(['Cancel', 'Close'])('dismisses every confirmation with %s without requests', async (dismiss) => {
    for (const [name, page] of [['Unlink', 'services'], ['Clear reading data', 'account'], ['Delete account', 'account']]) {
      cleanup()
      renderSettings(undefined, page)
      fireEvent.click(await screen.findByRole('button', { name, exact: true }))
      const dialog = screen.getByRole('dialog')
      if (name === 'Delete account') fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'reader' } })
      fireEvent.click(within(dialog).getByRole('button', { name: dismiss }))
      expect(screen.queryByRole('dialog')).toBeNull()
    }
    expect(api.unlinkConnector).not.toHaveBeenCalled()
    expect(api.clearData).not.toHaveBeenCalled()
    expect(api.deleteAccount).not.toHaveBeenCalled()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(window.prompt).not.toHaveBeenCalled()
  })

  it('retries a failed unlink and refreshes the service list after success', async () => {
    api.unlinkConnector.mockRejectedValueOnce(new Error('Unlink failed'))
    renderSettings(undefined, 'services')
    fireEvent.click(await screen.findByRole('button', { name: 'Unlink', exact: true }))
    const dialog = screen.getByRole('dialog', { name: 'Unlink BookOrbit?' })
    expect(api.unlinkConnector).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Unlink', exact: true }))
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Unlink failed')
    expect(api.connectors).toHaveBeenCalledTimes(1)
    api.connectors.mockResolvedValue({ connectors: [{ ...connector, linked: false }] })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Unlink', exact: true }))
    await screen.findByRole('button', { name: 'Link', exact: true })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.unlinkConnector).toHaveBeenNthCalledWith(2, reader, 'bookorbit')
    expect(api.connectors).toHaveBeenCalledTimes(2)
    expect(window.confirm).not.toHaveBeenCalled()
  })

  it('clears data only after confirmation and reloads only after a successful retry', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { hash: '#/settings', reload })
    api.clearData.mockRejectedValueOnce(new Error('Clear failed'))
    renderSettings()
    fireEvent.click(screen.getByRole('button', { name: 'Clear reading data', exact: true }))
    const dialog = screen.getByRole('dialog')
    expect(api.clearData).not.toHaveBeenCalled()
    expect(dialog.textContent).toContain('Your account stays')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear reading data' }))
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Clear failed')
    expect(reload).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear reading data' }))
    await waitFor(() => expect(reload).toHaveBeenCalledOnce())
    expect(api.clearData).toHaveBeenNthCalledWith(2, reader)
    expect(location.hash).toBe('#/')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(window.confirm).not.toHaveBeenCalled()
  })

  it('requires the matching username and retains it when account deletion fails', async () => {
    api.deleteAccount.mockRejectedValueOnce(new Error('Delete failed'))
    const onLogout = vi.fn()
    renderSettings(onLogout)
    fireEvent.click(screen.getByRole('button', { name: 'Delete account', exact: true }))
    const dialog = screen.getByRole('dialog')
    const input = within(dialog).getByRole('textbox', { name: 'Username' })
    const submit = within(dialog).getByRole('button', { name: 'Delete account' })
    for (const value of ['', '   ', 'Reader', 'someone else']) {
      fireEvent.change(input, { target: { value } })
      expect(submit.disabled).toBe(true)
      fireEvent.submit(input.closest('form'))
    }
    expect(api.deleteAccount).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: ' reader ' } })
    fireEvent.click(submit)
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Delete failed')
    expect(input.value).toBe(' reader ')
    expect(onLogout).not.toHaveBeenCalled()
    fireEvent.click(submit)
    await waitFor(() => expect(onLogout).toHaveBeenCalledOnce())
    expect(api.deleteAccount).toHaveBeenNthCalledWith(2, reader)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(window.prompt).not.toHaveBeenCalled()
  })
})

describe('auto-pause setting', () => {
  const renderSettings = () => render(<Settings session={{ ...session, username: 'reader' }} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={vi.fn()} />)

  it('saves the days on blur, ignores invalid input, and turns off with the toggle', async () => {
    api.connectors.mockResolvedValue({ connectors: [] })
    api.autoPause.mockResolvedValue({ days: 30 })
    api.setAutoPause.mockResolvedValue({})
    renderSettings()
    const input = await screen.findByRole('spinbutton', { name: 'Days without progress' })
    expect(input.value).toBe('30')
    fireEvent.change(input, { target: { value: '0' } })
    fireEvent.blur(input)
    expect(input.value).toBe('30')
    fireEvent.change(input, { target: { value: '3' } })
    fireEvent.blur(input)
    await waitFor(() => expect(api.setAutoPause).toHaveBeenCalledWith(expect.anything(), 3))
    api.autoPause.mockResolvedValue({ days: 3 })
    fireEvent.click(await screen.findByRole('switch', { name: 'Auto-pause idle books' }))
    await waitFor(() => expect(api.setAutoPause).toHaveBeenLastCalledWith(expect.anything(), 0))
  })
})


describe('account migration controls', () => {
  const archive = { format: 'crosspoint-sync-account', version: 1, data: { documents: [] } }
  const reader = { ...session, username: 'reader' }
  async function choose() {
    const input = screen.getByLabelText('Account archive')
    fireEvent.change(input, { target: { files: [{ size: 100, text: async () => JSON.stringify(archive) }] } })
    return screen.findByRole('dialog')
  }
  it('exports using the shared native/browser file saver', async () => {
    const { saveFile } = await import('./shareCard.js')
    api.exportAccount.mockResolvedValue(archive)
    saveFile.mockResolvedValue({ where: 'crosspoint-sync-account.json', photos: false })
    render(<AccountTransfer session={reader} />)
    fireEvent.click(screen.getByRole('button', { name: 'Export account data' }))
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith(expect.any(Blob), 'crosspoint-sync-account.json'))
    expect(api.exportAccount).toHaveBeenCalledWith(reader)
    expect((await screen.findByRole('status')).textContent).toContain('Downloaded crosspoint-sync-account.json')
  })
  it.each(['iPhone', 'iPad'])('shows the Files location and actual filename on %s', async (device) => {
    env.isApp = true
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(device)
    const { saveFile } = await import('./shareCard.js')
    api.exportAccount.mockResolvedValue(archive)
    saveFile.mockResolvedValue({ where: '/var/mobile/Containers/Data/Application/app/Documents/crosspoint-sync-account (1).json', photos: false })
    render(<AccountTransfer session={reader} />)
    fireEvent.click(screen.getByRole('button', { name: 'Export account data' }))
    expect((await screen.findByRole('status')).textContent).toBe('Saved crosspoint-sync-account (1).json in the Files app: Browse → On My iPhone/iPad → CrossPoint.')
    expect(screen.getByRole('button', { name: 'Export account data' }).disabled).toBe(false)
    saveFile.mockRejectedValueOnce('No space left on device')
    fireEvent.click(screen.getByRole('button', { name: 'Export account data' }))
    expect((await screen.findByRole('alert')).textContent).toBe('No space left on device')
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('button', { name: 'Export account data' }).disabled).toBe(false)
  })
  it('shows the Android export folder', async () => {
    env.isApp = true
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android')
    const { saveFile } = await import('./shareCard.js')
    api.exportAccount.mockResolvedValue(archive)
    saveFile.mockResolvedValue({ where: 'Download/CrossPoint Sync/crosspoint-sync-account.json', photos: false })
    render(<AccountTransfer session={reader} />)
    fireEvent.click(screen.getByRole('button', { name: 'Export account data' }))
    expect((await screen.findByRole('status')).textContent).toBe('Saved crosspoint-sync-account.json to Downloads → CrossPoint Sync.')
  })
  it('requires confirmation, preserves the conflict error and supports explicit replacement', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { hash: '#/settings', reload })
    api.importAccount.mockReset().mockRejectedValueOnce(new Error('This account already has reading data.')).mockResolvedValue({ imported: 1 })
    render(<AccountTransfer session={reader} />)
    const dialog = await choose()
    expect(api.importAccount).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import data' }))
    expect(await within(dialog).findByRole('alert')).toBeTruthy()
    expect(api.importAccount).toHaveBeenLastCalledWith(reader, archive, 'empty')
    expect(reload).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('checkbox'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import data' }))
    await waitFor(() => expect(reload).toHaveBeenCalledOnce())
    expect(api.importAccount).toHaveBeenLastCalledWith(reader, archive, 'replace')
  })
  it('replaces existing data only with the toggle on in the native sheet', async () => {
    setNative(true)
    try {
      vi.stubGlobal('location', { hash: '#/settings', reload: vi.fn() })
      api.importAccount.mockReset().mockResolvedValue({ imported: 1 })
      render(<AccountTransfer session={reader} />)
      fireEvent.change(screen.getByLabelText('Account archive'), { target: { files: [new File([JSON.stringify(archive)], 'account.json')] } })
      await waitFor(() => expect(row('replace').on).toBe(false))
      expect(screen.queryByRole('dialog')).toBeNull()
      fire('onField', 'replace', 'true')
      await waitFor(() => expect(row('submit').destructive).toBe(true))
      fire('onSubmit', 'submit')
      await waitFor(() => expect(api.importAccount).toHaveBeenCalledWith(reader, archive, 'replace'))
    } finally { setNative(false) }
  })
  it('cancels without sending an import request', async () => {
    render(<AccountTransfer session={reader} />)
    const dialog = await choose()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(api.importAccount).not.toHaveBeenCalled()
  })
})

it('saves a display name with its case and spaces, falling back to the username when blank', async () => {
  api.connectors.mockResolvedValue({ connectors: [] })
  api.profile.mockResolvedValue({ slug: null, display_name: null })
  api.setDisplayName.mockResolvedValue({})
  render(<Settings page="account" session={{ ...session, username: 'reader' }} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={vi.fn()} />)
  const input = await screen.findByRole('textbox', { name: 'Display name' })
  expect(input.getAttribute('placeholder')).toBe('reader')
  fireEvent.change(input, { target: { value: '  Jane Q. Reader ' } })
  fireEvent.blur(input)
  await waitFor(() => expect(api.setDisplayName).toHaveBeenCalledWith(expect.anything(), 'Jane Q. Reader'))
})

it('shows a matching error and lets the reader retry the search', async () => {
  api.candidates.mockResolvedValue([])
  api.searchConnector.mockRejectedValueOnce(new Error('Readwise Reader is rate limited; try again later'))
  render(<Picker session={session} id="readwise-reader" name="Readwise Reader" book={{ document: OWN, title: 'Dawn' }} onDone={() => {}} />)
  expect((await screen.findByRole('alert')).textContent).toContain('rate limited')
  expect(screen.queryByText('No matches found.')).toBeNull()
  api.searchConnector.mockResolvedValueOnce([{ externalId: 'book', title: 'The Robots of Dawn', author: 'Isaac Asimov' }])
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  expect(await screen.findByText('The Robots of Dawn')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

describe('CrossPoint OPDS', () => {
  it('is a switch: off shows no catalogs or address, on asks the server', async () => {
    api.opdsSources.mockResolvedValue({ enabled: false, sources: [] })
    api.setOpds.mockResolvedValue({ enabled: true })
    render(<Settings session={{ ...session, username: 'me' }} theme={['system', () => {}]} />)
    const toggle = await screen.findByRole('switch', { name: 'Enable CrossPoint OPDS' })
    expect(screen.queryByText('https://sync.test/opds')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add a catalog' })).toBeNull()
    api.opdsSources.mockResolvedValue({ enabled: true, sources: [] })
    fireEvent.click(toggle)
    await waitFor(() => expect(api.setOpds).toHaveBeenCalledWith(expect.anything(), true))
    expect(await screen.findByText('https://sync.test/opds')).toBeTruthy()
  })

  it('lists the account\'s catalogs, adds one and removes one', async () => {
    api.opdsSources.mockResolvedValue({ enabled: true, sources: [{ id: 1, name: 'Home Library', url: 'https://books.test/opds', login: true }] })
    api.addOpdsSource.mockResolvedValue({})
    api.removeOpdsSource.mockResolvedValue({})
    render(<Settings session={{ ...session, username: 'me' }} theme={['system', () => {}]} />)
    expect(await screen.findByText('Home Library')).toBeTruthy()
    expect(screen.getByText('https://sync.test/opds')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Add a catalog' }))
    fireEvent.change(screen.getByLabelText('Catalog address'), { target: { value: ' https://free.test/ ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add catalog' }))
    await waitFor(() => expect(api.addOpdsSource).toHaveBeenCalledWith(expect.anything(), { url: 'https://free.test/', username: '', password: '' }))

    fireEvent.click(await screen.findByRole('button', { name: 'Remove Home Library' }))
    await waitFor(() => expect(api.removeOpdsSource).toHaveBeenCalledWith(expect.anything(), 1))
  })
})

describe('Readwise', () => {
  const user = { ...session, username: 'reader' }
  const conns = (...linked) => ({ connectors: [['readwise-reader', 'Readwise Reader'], ['readwise-books', 'Readwise Books']]
    .map(([id, name]) => ({ id, name, credential_kind: 'token', linked: linked.includes(id), status: linked.includes(id) ? 'ok' : null })) })
  const show = (...linked) => {
    api.connectors.mockResolvedValue(conns(...linked))
    api.linkConnector.mockResolvedValue({})
    api.unlinkConnector.mockResolvedValue({})
    render(<Settings page="services" session={user} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={vi.fn()} />)
  }
  const toggle = (name) => screen.findByRole('switch', { name })

  it('links once, then switches its services with the saved token', async () => {
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Link' })) // one entry, not three
    expect(screen.queryByRole('switch', { name: 'Readwise Books' })).toBeNull()
    cleanup()
    show('readwise-reader')
    fireEvent.click(await toggle('Readwise Books'))
    await waitFor(() => expect(api.linkConnector).toHaveBeenCalledWith(user, 'readwise-books'))
    expect(api.unlinkConnector).not.toHaveBeenCalled()
  })

  it('keeps matches when one is switched off, and asks before the last one', async () => {
    show('readwise-reader', 'readwise-books')
    fireEvent.click(await toggle('Readwise Books'))
    await waitFor(() => expect(api.unlinkConnector).toHaveBeenCalledWith(user, 'readwise-books', true))
    cleanup()
    api.unlinkConnector.mockClear()
    show('readwise-books')
    fireEvent.click(await toggle('Readwise Books'))
    await screen.findByText('Unlink Readwise?')
    expect(api.unlinkConnector).not.toHaveBeenCalled()
  })

  it('syncs everything that is on with one button, and has one way to the matches', async () => {
    show('readwise-reader', 'readwise-books')
    api.syncConnector.mockImplementation(async (_s, id) => ({ queued: id === 'readwise-books' ? 2 : 1 }))
    fireEvent.click(await screen.findByRole('button', { name: 'Sync Readwise now' }))
    await waitFor(() => expect(notify).toHaveBeenCalledWith({ title: 'Syncing to Readwise', detail: '3 items queued' }))
    expect(screen.queryByRole('button', { name: 'Sync Readwise Books now' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Readwise matches' }).getAttribute('href')).toBe('#/settings/readwise-reader')
    cleanup()
    api.review.mockResolvedValue([])
    render(<Matches session={user} id="readwise-reader" />)
    expect((await screen.findByRole('link', { name: 'Readwise Books' })).getAttribute('href')).toBe('#/settings/readwise-books')
    expect(screen.getByRole('heading', { name: 'Readwise matches' })).toBeTruthy()
  })

  it('keeps separate entries with a server that has no Readwise Books', async () => {
    api.connectors.mockResolvedValue({ connectors: conns('readwise-reader').connectors.slice(0, 1) })
    render(<Settings page="services" session={user} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={vi.fn()} />)
    await screen.findByText('Readwise Reader')
    expect(screen.queryByRole('switch', { name: 'Readwise Reader' })).toBeNull()
  })
})

it('says on the matches page that there is no connection', async () => {
  api.connectors.mockResolvedValue({ connectors: [] })
  api.review.mockRejectedValue(Object.assign(new Error('Can’t connect.'), { unreachable: true }))
  render(<Matches session={session} id="hardcover" />)
  expect((await screen.findByRole('alert')).textContent).toBe('Can’t connect. Nothing is saved here yet.')
})

it('says on the matches page that saved matches may be old', async () => {
  api.connectors.mockResolvedValue({ connectors: [] })
  api.review.mockResolvedValue([])
  render(<OfflineContext.Provider value><Matches session={session} id="hardcover" /></OfflineContext.Provider>)
  expect(await screen.findByText(/This may be out of date/)).toBeTruthy()
})

describe('Versions', () => {
  const user = { ...session, username: 'reader' }

  it('shows the server version on the web without reading the native app version', async () => {
    api.health.mockResolvedValueOnce({ status: 'ok', version: '0.5.1' })
    render(<Settings session={user} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={vi.fn()} />)
    await screen.findByText('Server Version 0.5.1')
    expect(getVersion).not.toHaveBeenCalled()
  })

  it('shows both app and server versions in the native app', async () => {
    env.isApp = true
    getVersion.mockResolvedValueOnce('0.1.4')
    api.health.mockResolvedValueOnce({ status: 'ok', version: '0.5.1' })
    render(<Settings session={user} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={vi.fn()} />)
    await screen.findByText('App Version 0.1.4, Server Version 0.5.1')
  })

  it('shows only the app version for a guest in the native app', async () => {
    env.isApp = true
    getVersion.mockResolvedValueOnce('0.1.4')
    render(<Settings session={null} theme={['system', vi.fn()]} onSignIn={vi.fn()} />)
    await screen.findByText('App Version 0.1.4')
    expect(api.health).not.toHaveBeenCalled()
  })

  it('shows nothing for a guest on the web and when the server check fails', async () => {
    const { unmount } = render(<Settings session={null} theme={['system', vi.fn()]} onSignIn={vi.fn()} />)
    expect(screen.queryByText(/Version/)).toBeNull()
    expect(api.health).not.toHaveBeenCalled()
    expect(getVersion).not.toHaveBeenCalled()
    unmount()

    let rejectHealth
    api.health.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectHealth = reject }))
    render(<Settings session={user} theme={['system', vi.fn()]} onSession={vi.fn()} onLogout={vi.fn()} />)
    await waitFor(() => expect(api.health).toHaveBeenCalledWith(user.server))
    await act(async () => { rejectHealth(new Error('offline')) })
    expect(screen.queryByText(/Version/)).toBeNull()
  })
})
