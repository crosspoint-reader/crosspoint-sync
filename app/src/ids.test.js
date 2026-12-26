import { createHash, webcrypto } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { sha256, uuid } from './ids.js'

afterEach(() => vi.unstubAllGlobals())

it('hashes like SHA-256, at every length around a block', () => {
  const texts = ['', 'abc', '/body/DocFragment[2]/body/p[1]/text().0', 'Grüße, 本 📖', 'x'.repeat(5000), ...Array.from({ length: 140 }, (_, n) => 'a'.repeat(n))]
  for (const text of texts) expect(sha256(text)).toBe(createHash('sha256').update(text).digest('hex'))
})

it('makes ids on plain http, where the browser has no randomUUID', () => {
  vi.stubGlobal('crypto', { getRandomValues: a => webcrypto.getRandomValues(a) })
  const ids = Array.from({ length: 200 }, uuid)
  for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  expect(new Set(ids).size).toBe(200)
})
