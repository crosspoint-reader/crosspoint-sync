// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
vi.mock('./api.js', () => ({ isApp: false, api: { readingGoals: vi.fn(), setReadingGoal: vi.fn(), removeReadingGoal: vi.fn() }, cached: { readingGoals: () => null } }))
const { api } = await import('./api.js')
const { default: ReadingGoals, ReadingGoalCard } = await import('./ReadingGoals.jsx')
const session = { server: 'https://sync.test', username: 'reader' }
const year = new Date().getFullYear()
beforeEach(() => { vi.resetAllMocks(); api.readingGoals.mockResolvedValue({ year, goals: [] }) })
afterEach(cleanup)

it('keeps goal cards absent until a target is selected for the current year', () => {
  const { container, rerender } = render(<ReadingGoalCard goals={{ goals: [] }} />)
  expect(container.textContent).toBe('')
  rerender(<ReadingGoalCard goals={{ goals: [{ year: year - 1, target: 12, completed: 8 }] }} />)
  expect(container.textContent).toBe('')
  rerender(<ReadingGoalCard goals={{ goals: [{ year, target: 12, completed: 15 }] }} />)
  expect(screen.getByText('15 of 12 books')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Edit reading goal' })).toBeTruthy()
  expect(screen.getByText('Goal reached')).toBeTruthy()
  expect(screen.queryByRole('progressbar')).toBeNull()
  rerender(<ReadingGoalCard goals={{ goals: [{ year, target: 12, completed: 8 }] }} />)
  expect(screen.queryByText('Goal reached')).toBeNull()
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('8')
  expect(screen.getByText('4 more books to reach your goal')).toBeTruthy()
  rerender(<ReadingGoalCard goals={{ goals: [{ year, target: 12, completed: 11 }] }} />)
  expect(screen.getByText('1 more book to reach your goal')).toBeTruthy()
})

it('refreshes goal progress when the CrossPaper count preference changes', async () => {
  api.readingGoals.mockResolvedValueOnce({ year, goals: [{ year, target: 12, completed: 2 }] })
    .mockResolvedValueOnce({ year, goals: [{ year, target: 12, completed: 1 }] })
  render(<ReadingGoals session={session} />)
  await screen.findByText('2 of 12 books finished')
  fireEvent(window, new Event('crosspoint-goals-changed'))
  await screen.findByText('1 of 12 books finished')
})

it('saves an explicit target, retains it on failed writes, and removes it', async () => {
  const { rerender } = render(<ReadingGoals session={session} />)
  const target = await screen.findByLabelText('Books to finish')
  expect(target.value).toBe('')
  // Leaving the field saves; there is no button.
  expect(screen.queryByRole('button')).toBeNull()
  fireEvent.blur(target)
  fireEvent.change(target, { target: { value: '0' } })
  fireEvent.blur(target)
  expect(api.setReadingGoal).not.toHaveBeenCalled()
  fireEvent.change(target, { target: { value: '24' } })
  api.setReadingGoal.mockResolvedValue({ year, goals: [{ year, target: 24, completed: 3 }] })
  fireEvent.blur(target)
  await screen.findByText('3 of 24 books finished')
  expect(api.setReadingGoal).toHaveBeenCalledWith(session, year, 24)
  api.setReadingGoal.mockRejectedValue(new Error('Offline'))
  fireEvent.change(screen.getByLabelText('Books to finish'), { target: { value: '30' } })
  fireEvent.blur(screen.getByLabelText('Books to finish'))
  await screen.findByRole('alert')
  expect(screen.getByText('3 of 24 books finished')).toBeTruthy()
  // Emptying the field removes the goal.
  api.removeReadingGoal.mockResolvedValue({ year, goals: [] })
  fireEvent.change(screen.getByLabelText('Books to finish'), { target: { value: '' } })
  fireEvent.blur(screen.getByLabelText('Books to finish'))
  await waitFor(() => expect(screen.queryByText('3 of 24 books finished')).toBeNull())
  expect(api.removeReadingGoal).toHaveBeenCalledWith(session, year)
  expect(screen.getByLabelText('Books to finish').value).toBe('')
  rerender(<ReadingGoals session={{ ...session, username: 'other' }} />)
  await waitFor(() => expect(screen.getByLabelText('Books to finish').value).toBe(''))
})

it('explains old-server availability only in goal settings', async () => {
  api.readingGoals.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }))
  render(<ReadingGoals session={session} />)
  expect(await screen.findByText(/server does not support reading goals/)).toBeTruthy()
  expect(screen.queryByLabelText('Books to finish')).toBeNull()
})


it('refreshes the mounted editor on return and replaces a locally saved goal only after success', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  try {
    const { unmount } = render(<ReadingGoals session={session} />)
    const input = await screen.findByLabelText('Books to finish')
    fireEvent.change(input, { target: { value: '24' } })
    api.setReadingGoal.mockResolvedValue({ year, goals: [{ year, target: 24, completed: 3 }] })
    fireEvent.blur(input)
    await screen.findByText('3 of 24 books finished')
    const initialReads = api.readingGoals.mock.calls.length
    visibility.mockReturnValue('hidden')
    fireEvent(document, new Event('visibilitychange'))
    expect(api.readingGoals).toHaveBeenCalledTimes(initialReads)
    let rejectRefresh
    api.readingGoals.mockReturnValueOnce(new Promise((_, reject) => { rejectRefresh = reject }))
    visibility.mockReturnValue('visible')
    fireEvent(document, new Event('visibilitychange'))
    await waitFor(() => expect(api.readingGoals).toHaveBeenCalledTimes(initialReads + 1))
    expect(input.value).toBe('24')
    await act(async () => { rejectRefresh(new Error('Offline')) })
    expect(input.value).toBe('24')
    expect(screen.getByText('3 of 24 books finished')).toBeTruthy()
    api.readingGoals.mockResolvedValueOnce({ year, goals: [{ year, target: 36, completed: 5 }] })
    fireEvent(document, new Event('visibilitychange'))
    await screen.findByText('5 of 36 books finished')
    expect(input.value).toBe('36')
    const finalReads = api.readingGoals.mock.calls.length
    unmount()
    fireEvent(document, new Event('visibilitychange'))
    expect(api.readingGoals).toHaveBeenCalledTimes(finalReads)
  } finally { visibility.mockRestore() }
})
