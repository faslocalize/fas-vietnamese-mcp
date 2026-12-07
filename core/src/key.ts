// Reading the caller's FAS API key. The key is only ever checked against the documented format and handed to the API
// client; it is never logged, echoed in a message or put in a URL.
import { isValidApiKey } from '../../../packages/client/src/index.js'

/** `ok`: a key in the documented format. `missing`: none was sent. `malformed`: something was sent but it is not a key. */
export type KeyStatus = 'ok' | 'missing' | 'malformed'

export type KeyState = { status: 'ok'; key: string } | { status: 'missing' } | { status: 'malformed' }

/** Header values longer than this are not looked at (a key with its scheme is 47 characters). */
const MAX_HEADER_LENGTH = 512

/** One value: `vl_live_…`, `vl_test_…` or `Bearer vl_…` (any case of the scheme, surrounding spaces ignored). */
function keyFrom(value: string): string | undefined {
  if (value.length > MAX_HEADER_LENGTH) return undefined
  const text = value.trim()
  const bearer = /^bearer[ \t]+(\S+)$/i.exec(text)
  const candidate = bearer ? bearer[1] : text
  return candidate !== undefined && isValidApiKey(candidate) ? candidate : undefined
}

/**
 * The key from HTTP request headers: `Authorization: Bearer <key>` (a bare key in Authorization works too), else
 * `X-API-Key: <key>`. A header that is present but holds no valid key makes the state `malformed`.
 */
export function keyFromHeaders(authorization: string | null | undefined, xApiKey: string | null | undefined): KeyState {
  const present = [authorization, xApiKey].filter((v): v is string => typeof v === 'string' && v.trim() !== '')
  for (const value of present) {
    const key = keyFrom(value)
    if (key !== undefined) return { status: 'ok', key }
  }
  return present.length > 0 ? { status: 'malformed' } : { status: 'missing' }
}

/** The key from one value, such as the FAS_API_KEY environment variable (`vl_…` or `Bearer vl_…`). */
export function keyFromValue(value: string | null | undefined): KeyState {
  if (typeof value !== 'string' || value.trim() === '') return { status: 'missing' }
  const key = keyFrom(value)
  return key === undefined ? { status: 'malformed' } : { status: 'ok', key }
}
