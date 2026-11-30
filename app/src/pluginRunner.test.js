// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
vi.mock('./api.js', () => ({ http: vi.fn() }))
import { acquireRunner, releaseRunner, RUNNER_CSP, RUNNER_HTML } from './pluginRunner.js'

const frames = () => document.querySelectorAll('iframe[title="CrossPoint plugin runner"]')

it('keeps one host per reader, so switching readers leaves a running job alone', () => {
  acquireRunner('http://a')
  const a = frames()[0]
  acquireRunner('http://b')
  expect(frames()).toHaveLength(2)
  expect(a.isConnected).toBe(true)
  releaseRunner('http://b')
  expect([...frames()]).toEqual([a])
  acquireRunner('http://a')
  releaseRunner('http://a')
  expect(a.isConnected).toBe(true)
  releaseRunner('http://a')
  expect(frames()).toHaveLength(0)
  releaseRunner('http://a')
  expect(frames()).toHaveLength(0)
})

it('gives the frame no network of its own', () => {
  expect(RUNNER_HTML).toContain(`http-equiv="Content-Security-Policy" content="${RUNNER_CSP}"`)
  expect(RUNNER_CSP).toMatch(/default-src 'none'/)
  expect(RUNNER_CSP).not.toMatch(/connect-src|https?:/)
  expect(RUNNER_HTML).not.toContain('location.reload')
})

it('drops the frame and its bridge when it navigates away', () => {
  acquireRunner('http://a')
  const frame = frames()[0]
  frame.dispatchEvent(new Event('load'))
  expect(frame.isConnected).toBe(true)
  frame.dispatchEvent(new Event('load'))
  expect(frame.isConnected).toBe(false)
  releaseRunner('http://a')
  expect(frames()).toHaveLength(0)
})
