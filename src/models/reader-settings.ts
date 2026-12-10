// Only settings with portable values and no account or network information are saved.
export const PORTABLE_READER_SETTINGS = new Set([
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
]);

export type SavedSetting = { key: string; type: 'toggle' | 'enum' | 'value'; value: number; option?: string };
export type ReaderSettingsSnapshot = { version: 1; settings: SavedSetting[] };
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const validReaderSettingsMetadata = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 80 && !/[\p{Cc}]/u.test(value);

export function validateSnapshot(input: unknown): ReaderSettingsSnapshot | null {
  if (!isObject(input) || Object.keys(input).some(k => !['version', 'settings'].includes(k)) || input.version !== 1 || !Array.isArray(input.settings) || input.settings.length > 100) return null;
  const keys = new Set<string>();
  const settings: SavedSetting[] = [];
  for (const raw of input.settings) {
    if (!isObject(raw) || typeof raw.key !== 'string' || !PORTABLE_READER_SETTINGS.has(raw.key) || keys.has(raw.key)) return null;
    if (typeof raw.type !== 'string' || !['toggle', 'enum', 'value'].includes(raw.type) || !Number.isSafeInteger(raw.value) || Number(raw.value) < 0 || Number(raw.value) > 255) return null;
    if (raw.type === 'toggle' && raw.value !== 0 && raw.value !== 1) return null;
    if (raw.type === 'enum' && (typeof raw.option !== 'string' || !raw.option || raw.option.length > 100 || /[\p{Cc}]/u.test(raw.option))) return null;
    if (raw.type !== 'enum' && raw.option !== undefined) return null;
    if (Object.keys(raw).some(k => !['key', 'type', 'value', 'option'].includes(k))) return null;
    keys.add(raw.key);
    settings.push(raw as SavedSetting);
  }
  return { version: 1, settings };
}
