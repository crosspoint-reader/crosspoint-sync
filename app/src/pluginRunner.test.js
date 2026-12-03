// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
vi.mock('./api.js', () => ({ http: vi.fn() }))
import { acquireRunner, releaseRunner } from './pluginRunner.js'

it('isolates plugin scripts and removes the shared frame if it navigates', () => {
  acquireRunner('http://reader')
  acquireRunner('http://reader')
  const [frame] = document.querySelectorAll('iframe')
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
  expect(frame.srcdoc).toContain("default-src 'none'")
  releaseRunner('http://reader')
  frame.dispatchEvent(new Event('load'))
  expect(frame.isConnected).toBe(true)
  frame.dispatchEvent(new Event('load'))
  expect(frame.isConnected).toBe(false)
  releaseRunner('http://reader')
})
