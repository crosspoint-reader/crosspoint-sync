import { describe, expect, it } from 'vitest'
import { makeSnapshot, planSettingsApply } from './readerSettings.js'

const setting = (key, type, value, extra = {}) => ({ key, type, value, name: key, category: 'Reader', ...extra })

describe('reader settings compatibility', () => {
  it('saves only portable settings and source enum labels', () => {
    const result = makeSnapshot([
      setting('fontSize', 'enum', 1, { options: ['12 pt', '14 pt'] }),
      setting('hyphenationEnabled', 'toggle', 1),
      setting('koServerUrl', 'string', 'https://private.example'),
      setting('shortPwrBtn', 'enum', 2, { options: ['Off', 'Sleep', 'Refresh'] }),
    ])
    expect(result.snapshot.settings).toEqual([
      { key: 'fontSize', type: 'enum', value: 1, option: '14 pt' },
      { key: 'hyphenationEnabled', type: 'toggle', value: 1 },
    ])
    expect(result.omitted).toBe(2)
  })

  it('maps enum labels to the target index and skips incompatible values', () => {
    const source = makeSnapshot([
      setting('fontSize', 'enum', 1, { options: ['12 pt', '14 pt'] }),
      setting('screenMargin', 'value', 35),
      setting('hyphenationEnabled', 'toggle', 1),
    ]).snapshot
    const target = [
      setting('fontSize', 'enum', 0, { options: ['14 pt', '12 pt'] }),
      setting('screenMargin', 'value', 10, { min: 5, max: 20, step: 5 }),
    ]
    const result = planSettingsApply(source, target)
    expect(result.patch).toEqual({})
    expect(result.apply).toEqual([])
    expect(result.skipped.map(x => x.key)).toEqual(['fontSize', 'screenMargin', 'hyphenationEnabled'])
    expect(result.skipped[0].reason).toBe('Already set')
  })

  it('applies a reordered choice when the target differs', () => {
    const source = { version: 1, settings: [{ key: 'fontSize', type: 'enum', value: 0, option: '14 pt' }] }
    const result = planSettingsApply(source, [setting('fontSize', 'enum', 0, { options: ['12 pt', '14 pt'] })])
    expect(result.patch).toEqual({ fontSize: 1 })
    expect(result.apply[0].key).toBe('fontSize')
  })
})
