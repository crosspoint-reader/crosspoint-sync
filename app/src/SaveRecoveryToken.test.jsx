// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SaveRecoveryToken } from './ui.jsx'

afterEach(() => vi.unstubAllGlobals())

it('says in the dialog whether the token was copied', async () => {
  const writeText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce()
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  render(<SaveRecoveryToken token="xp1_abc" onDone={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain("Couldn't copy"))
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Copied.'))
})
