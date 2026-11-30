// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
vi.mock('./api.js', () => ({ http: vi.fn() }))
import { acquireRunner, releaseRunner } from './pluginRunner.js'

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
