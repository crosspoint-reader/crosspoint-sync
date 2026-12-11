// Keep in sync with src/models/reader-settings.ts. This deliberately excludes
// credentials, URLs, hardware controls and installed SD-card assets.
export const PORTABLE_KEYS = new Set([
  'sleepScreen', 'sleepScreenCoverMode', 'sleepScreenCoverFilter', 'quickResumeSleepScreen',
  'hideBatteryPercentage', 'refreshFrequency', 'uiTheme', 'screenInverted',
  'fontSize', 'lineHeight', 'wordSpacing', 'characterSpacing', 'screenMargin',
  'paragraphAlignment', 'embeddedStyle', 'publisherFonts', 'focusReadingEnabled', 'hyphenationEnabled',
  'orientation',
  'extraParagraphSpacing', 'paragraphIndentSpaces', 'textAntiAliasing',
  'imageRendering', 'readerMenuStyle', 'vocabularyHistoryEnabled',
  'sleepTimeoutMinutes', 'showHiddenFiles', 'showFileExtensions',
  'libraryUseMetadata', 'libraryRecentOpenedOnly', 'removeReadBooksFromRecents',
  'moveFinishedToReadFolder', 'opdsFilenameFormat',
  'statusBarChapterPageCount', 'statusBarBookProgressPercentage',
  'statusBarProgressBar', 'statusBarProgressBarThickness', 'statusBarTitle',
  'statusBarBattery', 'xtcStatusBarMode', 'statusBarClock', 'clockFormat',
  'clockShowHeader',
])

export function makeSnapshot(settings) {
  const saved = []
  for (const item of settings) {
    if (!PORTABLE_KEYS.has(item.key) || !['enum', 'toggle', 'value'].includes(item.type) || !Number.isInteger(item.value)) continue
    if (item.type === 'enum') {
      const option = item.options?.[item.value]
      if (typeof option !== 'string' || !option) continue
      saved.push({ key: item.key, type: item.type, value: item.value, option })
    } else saved.push({ key: item.key, type: item.type, value: item.value })
  }
  return { snapshot: { version: 1, settings: saved }, omitted: settings.length - saved.length }
}

export function planSettingsApply(snapshot, target) {
  const byKey = new Map(target.map(item => [item.key, item]))
  const patch = {}
  const apply = []
  const skipped = []
  for (const saved of snapshot.settings) {
    const current = byKey.get(saved.key)
    let reason
    let value = saved.value
    if (!PORTABLE_KEYS.has(saved.key)) reason = 'Not portable'
    else if (!current) reason = 'Not available on this reader'
    else if (current.type !== saved.type) reason = 'Setting type differs'
    else if (saved.type === 'enum') {
      value = current.options?.indexOf(saved.option) ?? -1
      if (value < 0) reason = 'Choice not available on this reader'
    } else if (saved.type === 'toggle' && ![0, 1].includes(value)) reason = 'Invalid saved value'
    else if (saved.type === 'value' && (
      !Number.isInteger(value) || value < current.min || value > current.max ||
      (value - current.min) % current.step !== 0
    )) reason = 'Outside this reader’s range'
    if (!reason && current.value === value) reason = 'Already set'
    if (reason) skipped.push({ ...saved, reason })
    else {
      patch[saved.key] = value
      apply.push({ ...saved, value })
    }
  }
  return { patch, apply, skipped }
}
