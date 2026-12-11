import { describe, expect, it } from 'vitest'
import { makeSnapshot, planSettingsApply } from './readerSettings.js'

const setting = (key, type, value, extra = {}) => ({ key, type, value, name: key, category: 'Reader', ...extra })

describe('reader settings compatibility', () => {
  it('saves and applies the move finished books setting on another reader', () => {
    const source = makeSnapshot([setting('moveFinishedToReadFolder', 'toggle', 1)])
    expect(source.snapshot.settings).toEqual([{ key: 'moveFinishedToReadFolder', type: 'toggle', value: 1 }])
    expect(source.omitted).toBe(0)
    const target = [setting('moveFinishedToReadFolder', 'toggle', 0)]
    expect(planSettingsApply(source.snapshot, target).patch).toEqual({ moveFinishedToReadFolder: 1 })
  })

  it('carries portable library, display, system, and OPDS preferences', () => {
    const source = makeSnapshot([
      setting('libraryUseMetadata', 'toggle', 1),
      setting('showFileExtensions', 'toggle', 1),
      setting('sleepTimeoutMinutes', 'value', 15),
      setting('statusBarBattery', 'toggle', 1),
      setting('opdsFilenameFormat', 'enum', 1, { options: ['Author — Title', 'Title — Author'] }),
    ])
    expect(source.omitted).toBe(0)
    const target = [
      setting('libraryUseMetadata', 'toggle', 0),
      setting('showFileExtensions', 'toggle', 0),
      setting('sleepTimeoutMinutes', 'value', 10, { min: 1, max: 60, step: 1 }),
      setting('statusBarBattery', 'toggle', 0),
      setting('opdsFilenameFormat', 'enum', 0, { options: ['Author — Title', 'Title — Author'] }),
    ]
    expect(planSettingsApply(source.snapshot, target).patch).toEqual({
      libraryUseMetadata: 1, showFileExtensions: 1, sleepTimeoutMinutes: 15,
      statusBarBattery: 1, opdsFilenameFormat: 1,
    })
  })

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
