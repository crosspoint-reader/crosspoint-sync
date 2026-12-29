import { t, translateError } from './i18n.js'

// What a request without a connection says: in the app, then in browsers.
const RAW_CONNECTION_ERROR = /(^|: )(error sending request for url.*|error decoding response body: .*(error reading a body from connection|operation timed out).*|Failed to fetch|Load failed)$/s
export const lostConnection = (text) => RAW_CONNECTION_ERROR.test(text)
// Also translates each part of "Couldn't reach your reader: timed out" or "Not an image (text/html)".
function translated(text) {
  const whole = translateError(text)
  const [, start, mark, rest] = /^(.+?)(: | \()(.+)$/s.exec(text) ?? []
  return whole !== text || !start ? whole : translateError(start) + mark + translated(rest)
}
export function plainError(text) {
  if (!lostConnection(text)) return translated(text)
  const rest = text.replace(/^(Type)?Error: /, '').replace(RAW_CONNECTION_ERROR, '')
  return rest ? `${translated(rest)}.` : t('ui.cantConnect')
}
