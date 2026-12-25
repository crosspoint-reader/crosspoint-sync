// What a request without a connection says: in the app, then in browsers.
const RAW_CONNECTION_ERROR = /(^|: )(error sending request for url.*|error decoding response body: .*(error reading a body from connection|operation timed out).*|Failed to fetch|Load failed)$/s
export const lostConnection = (text) => RAW_CONNECTION_ERROR.test(text)
export function plainError(text) {
  if (!lostConnection(text)) return text
  const rest = text.replace(/^(Type)?Error: /, '').replace(RAW_CONNECTION_ERROR, '')
  return rest ? `${rest}.` : 'Can’t connect.'
}
