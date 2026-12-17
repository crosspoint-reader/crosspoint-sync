// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import parseTweet from 'twitter-text/dist/parseTweet.js'
import ShareSheet from './ShareSheet.jsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('copies and prefills a multiline Markdown clipping independently of the image', async () => {
  const markdown = '> First line\n>\n> Second line\n\n— The Book, The Author'
  const open = vi.spyOn(window, 'open').mockImplementation(() => null)
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { userAgent: 'iPhone', clipboard: { writeText } })
  const view = render(
    <ShareSheet
      clipping
      heading="Share clipping"
      meta={{ quote: 'First line\r\n\r\nSecond line', title: 'The Book', author: 'The Author' }}
      render={() => new Promise(() => {})}
      renderKey="clip"
      onClose={() => {}}
    />,
  )

  const existingPlatforms = ['X', 'Bluesky', 'Threads', 'LinkedIn', 'Reddit']
  for (const name of existingPlatforms) {
    expect(view.getByRole('button', { name, exact: true })).toBeTruthy()
  }
  expect(view.queryByRole('button', { name: 'Instagram' })).toBeNull()
  expect(view.getByText(/open a draft with the clipping text and copy the image/)).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Text' }))
  expect(view.queryByRole('button', { name: 'Instagram' })).toBeNull()
  for (const name of existingPlatforms) {
    expect(view.getByRole('button', { name, exact: true })).toBeTruthy()
  }
  fireEvent.click(view.getByRole('button', { name: 'Copy Markdown' }))
  await view.findByText('Markdown copied to the clipboard.')
  expect(writeText).toHaveBeenCalledWith(markdown)

  fireEvent.click(view.getByRole('button', { name: 'Micro.blog' }))
  await waitFor(() => expect(open).toHaveBeenCalledWith(
    `https://micro.blog/post?bookmarklet=true&text=${encodeURIComponent(markdown)}`, '_blank', 'noopener',
  ))
  fireEvent.click(view.getByRole('button', { name: 'Mastodon' }))
  await waitFor(() => expect(open).toHaveBeenCalledWith(
    `https://share.joinmastodon.org/#text=${encodeURIComponent(markdown)}`, '_blank', 'noopener',
  ))
})

it('includes a clipping note in shared Markdown only when selected', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { userAgent: 'iPhone', clipboard: { writeText } })
  const view = render(<ShareSheet clipping heading="Share clipping"
    meta={{ quote: 'A line', title: 'The Book', note: 'My note' }}
    render={() => new Promise(() => {})} renderKey="clip" onClose={() => {}} />)
  const choice = within(view.getByRole('group', { name: 'Share content' }))
  expect(choice.getByRole('button', { name: 'Clipping' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(view.getByRole('button', { name: 'Text' }))
  expect(view.getByRole('textbox', { name: 'Markdown preview' }).value).toBe('> A line\n\n— The Book')
  fireEvent.click(choice.getByRole('button', { name: 'Clipping + note' }))
  expect(view.getByRole('textbox', { name: 'Markdown preview' }).value).toBe('> A line\n\n— The Book\n\nMy note')
  expect(choice.getByRole('button', { name: 'Clipping + note' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(view.getByRole('button', { name: 'Copy Markdown' }))
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('> A line\n\n— The Book\n\nMy note'))
  fireEvent.click(choice.getByRole('button', { name: 'Clipping' }))
  expect(view.getByRole('textbox', { name: 'Markdown preview' }).value).toBe('> A line\n\n— The Book')
})

it('rerenders the image with the note when Include note is selected', async () => {
  const renderCard = vi.fn(() => new Promise(() => {}))
  const view = render(<ShareSheet clipping heading="Share clipping"
    meta={{ quote: 'A line', title: 'The Book', note: 'My note' }}
    render={renderCard} renderKey="clip" onClose={() => {}} />)
  expect(renderCard).toHaveBeenCalledWith(expect.objectContaining({ note: undefined }))
  fireEvent.click(within(view.getByRole('group', { name: 'Share content' })).getByRole('button', { name: 'Clipping + note' }))
  await waitFor(() => expect(renderCard).toHaveBeenLastCalledWith(expect.objectContaining({ note: 'My note' })))
})

it('groups the note choice below the image preview', async () => {
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:clipping' }
    static revokeObjectURL() {}
  })
  const view = render(<ShareSheet clipping heading="Share clipping"
    meta={{ quote: 'A line', title: 'The Book', note: 'My note' }}
    render={async () => new Blob(['image'], { type: 'image/png' })} renderKey="clip" onClose={() => {}} />)
  const image = await view.findByRole('img', { name: 'Share card preview' })
  const choice = view.getByRole('group', { name: 'Share content' })
  const helper = view.getByText('Long notes may be shortened on the image.')
  expect(image.compareDocumentPosition(choice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(choice.parentElement.contains(helper)).toBe(true)
})

it('opens named destinations directly and reserves the native chooser for Share', async () => {
  const open = vi.spyOn(window, 'open').mockImplementation(() => null)
  const share = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { userAgent: 'iPhone', share, canShare: () => true })
  const view = render(
    <ShareSheet
      clipping
      heading="Share clipping"
      meta={{ quote: 'A line', title: 'The Book' }}
      render={() => new Promise(() => {})}
      renderKey="clip"
      onClose={() => {}}
    />,
  )

  fireEvent.click(view.getByRole('button', { name: 'Text' }))
  const markdown = '> A line\n\n— The Book'
  for (const name of ['Mastodon', 'Micro.blog']) {
    const button = view.getByRole('button', { name })
    fireEvent.click(button)
    await waitFor(() => expect(button.disabled).toBe(false))
  }
  expect(open).toHaveBeenNthCalledWith(1, `https://share.joinmastodon.org/#text=${encodeURIComponent(markdown)}`, '_blank', 'noopener')
  expect(open).toHaveBeenNthCalledWith(2, `https://micro.blog/post?bookmarklet=true&text=${encodeURIComponent(markdown)}`, '_blank', 'noopener')
  expect(share).not.toHaveBeenCalled()

  fireEvent.click(view.getByRole('button', { name: 'Share text', exact: true }))
  await waitFor(() => expect(share).toHaveBeenCalledExactlyOnceWith({ text: markdown }))
})

it('fits Bluesky drafts within 300 graphemes and keeps the full clipboard text', async () => {
  const open = vi.spyOn(window, 'open').mockImplementation(() => null)
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { userAgent: 'iPhone', clipboard: { writeText } })
  const emoji = '🧑🏽‍🚀'
  const quote = emoji.repeat(310)
  const attribution = '\n\n— The Book, The Author'
  const view = render(
    <ShareSheet
      clipping
      heading="Share clipping"
      meta={{ quote, title: 'The Book', author: 'The Author' }}
      render={() => new Promise(() => {})}
      renderKey="clip"
      onClose={() => {}}
    />,
  )

  fireEvent.click(view.getByRole('button', { name: 'Text' }))
  fireEvent.click(view.getByRole('button', { name: 'Copy Markdown' }))
  await view.findByText('Markdown copied to the clipboard.')
  expect(writeText).toHaveBeenCalledWith(`> ${quote}${attribution}`)

  fireEvent.click(view.getByRole('button', { name: 'Bluesky' }))
  const [[url]] = open.mock.calls
  const draft = `> ${emoji.repeat(300 - attribution.length - 3)}…${attribution}`
  expect(new URL(url).searchParams.get('text')).toBe(draft)
})

it('counts X draft text with weighted CJK, emoji, and URLs', async () => {
  const open = vi.spyOn(window, 'open').mockImplementation(() => null)
  const link = `https://example.com/${'a'.repeat(70)}`
  const quote = `🧑🏽‍🚀 ${link} ${'本'.repeat(140)}`
  const view = render(
    <ShareSheet
      clipping
      heading="Share clipping"
      meta={{ quote, title: 'The Book', author: 'The Author' }}
      render={() => new Promise(() => {})}
      renderKey="clip"
      onClose={() => {}}
    />,
  )

  fireEvent.click(view.getByRole('button', { name: 'Text' }))
  fireEvent.click(view.getByRole('button', { name: 'X', exact: true }))
  const [[url]] = open.mock.calls
  const draft = new URL(url).searchParams.get('text')
  expect(draft).toContain(`🧑🏽‍🚀 ${link} `)
  expect(draft.endsWith('…\n\n— The Book, The Author')).toBe(true)
  expect(parseTweet(draft).weightedLength).toBeLessThanOrEqual(280)
})

it('shares only the image file from the mobile image preview', async () => {
  const share = vi.fn().mockResolvedValue(undefined)
  const destination = { opener: window, location: { replace: vi.fn() }, closed: false }
  const open = vi.spyOn(window, 'open').mockReturnValue(destination)
  const writeText = vi.fn().mockResolvedValue(undefined)
  let finishCopy
  const write = vi.fn(() => new Promise((resolve) => { finishCopy = resolve }))
  vi.stubGlobal('ClipboardItem', class {
    constructor(parts) { this.parts = parts }
  })
  vi.stubGlobal('navigator', { userAgent: 'iPhone', share, canShare: () => true, clipboard: { write, writeText } })
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:clipping' }
    static revokeObjectURL() {}
  })
  const view = render(
    <ShareSheet
      clipping
      heading="Share clipping"
      meta={{ quote: 'A line', title: 'The Book' }}
      render={async () => new Blob(['image data'], { type: 'image/png' })}
      renderKey="clip"
      onClose={() => {}}
    />,
  )

  fireEvent.click(await view.findByRole('button', { name: 'Share image', exact: true }))
  await waitFor(() => expect(share).toHaveBeenCalledExactlyOnceWith({
    files: [expect.objectContaining({ name: 'clipping.png', type: 'image/png' })],
  }))

  const mastodon = view.getByRole('button', { name: 'Mastodon' })
  await waitFor(() => expect(mastodon.disabled).toBe(false))
  fireEvent.click(mastodon)
  expect(open).toHaveBeenCalledExactlyOnceWith('', '_blank')
  expect(destination.opener).toBeNull()
  expect(destination.location.replace).not.toHaveBeenCalled()
  finishCopy()
  const markdown = '> A line\n\n— The Book'
  await waitFor(() => expect(destination.location.replace).toHaveBeenCalledWith(
    `https://share.joinmastodon.org/#text=${encodeURIComponent(markdown)}`,
  ))
  expect(write).toHaveBeenCalledExactlyOnceWith([{ parts: { 'image/png': expect.any(Blob) } }])
  expect(writeText).toHaveBeenCalledTimes(1)
  expect(writeText).toHaveBeenLastCalledWith('“A line”\n— The Book')
})
