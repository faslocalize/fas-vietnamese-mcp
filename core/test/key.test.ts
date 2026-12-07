import { describe, expect, it } from 'vitest'
import { keyFromHeaders, keyFromValue } from '../src/index.js'
import { KEY, OTHER_KEY } from './support.js'

describe('keyFromHeaders', () => {
  it('reads Bearer keys, bare keys and X-API-Key', () => {
    expect(keyFromHeaders(`Bearer ${KEY}`, null)).toEqual({ status: 'ok', key: KEY })
    expect(keyFromHeaders(`bearer   ${KEY}  `, null)).toEqual({ status: 'ok', key: KEY })
    expect(keyFromHeaders(KEY, null)).toEqual({ status: 'ok', key: KEY })
    expect(keyFromHeaders(null, KEY)).toEqual({ status: 'ok', key: KEY })
    expect(keyFromHeaders(`Bearer ${KEY}`, OTHER_KEY)).toEqual({ status: 'ok', key: KEY })
  })

  it('falls back to X-API-Key when Authorization holds something else', () => {
    // e.g. a client that sent an unfilled template such as "Bearer {fas_api_key}"
    expect(keyFromHeaders('Bearer {fas_api_key}', OTHER_KEY)).toEqual({ status: 'ok', key: OTHER_KEY })
  })

  it('tells missing from malformed', () => {
    expect(keyFromHeaders(null, undefined)).toEqual({ status: 'missing' })
    expect(keyFromHeaders('   ', '')).toEqual({ status: 'missing' })
    for (const bad of ['Bearer', 'Basic dXNlcjpwYXNz', `Bearer ${KEY.toLowerCase()}`, `Bearer ${KEY}x`, `Token ${KEY}`, `${KEY} ${KEY}`, 'x'.repeat(10_000)]) {
      expect(keyFromHeaders(bad, null), bad.slice(0, 30)).toEqual({ status: 'malformed' })
    }
    expect(keyFromHeaders(`Bearer ${KEY}\r\nX-Evil: 1`, null)).toEqual({ status: 'malformed' })
  })
})

describe('keyFromValue', () => {
  it('reads FAS_API_KEY values', () => {
    expect(keyFromValue(KEY)).toEqual({ status: 'ok', key: KEY })
    expect(keyFromValue(` Bearer ${KEY}\n`)).toEqual({ status: 'ok', key: KEY })
    expect(keyFromValue(undefined)).toEqual({ status: 'missing' })
    expect(keyFromValue('')).toEqual({ status: 'missing' })
    expect(keyFromValue('vl_live_123')).toEqual({ status: 'malformed' })
  })
})
