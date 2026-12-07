// Independent verification: attacks on the shared tool set that the other test files do not cover. The fake API plays
// a hostile or broken upstream.
import { describe, expect, it } from 'vitest'
import { createFasMcpServer, keyFromValue } from '../src/index.js'
import { KEY, OTHER_KEY, connect, fakeApi, type Route } from './support.js'

const UA = 'faslocalize-mcp-verify/1.0.0'
const AUDIT_ARGS = { segments: [{ id: 'a', source: 'Hello', target: 'Xin chào' }] }

function server(routes: Record<string, Route>) {
  const api = fakeApi(routes)
  const mcp = createFasMcpServer({ key: keyFromValue(KEY), keySource: 'header', userAgent: UA, fetch: api.fetch })
  return { api, mcp }
}

const KEY_SHAPED = /vl(?:_|%5f)(?:live|test)(?:_|%5f)[0-9a-z]{8,}/i

describe('verify: disguised keys in API error answers', () => {
  it('redacts keys split by invisible characters, percent-encoded, lower-cased or behind ANSI codes, in every field shown', async () => {
    const tail = OTHER_KEY.slice(8)
    const disguised = [
      `vl_live_${tail.slice(0, 16)}​${tail.slice(16)}`,
      `vl%5Flive%5F${tail}`,
      OTHER_KEY.toLowerCase(),
      `\u001b[31m${KEY}\u001b[0m`,
      `Bearer%20${KEY}`,
    ]
    for (const secret of disguised) {
      const { mcp } = server({
        'POST /v1/audit': () => ({
          status: 400,
          json: { error: { code: 'invalid_request', message: `bad key ${secret}`, details: { field: `segments.${secret}` } }, request_id: 'reqVerify1' },
        }),
      })
      const c = await connect(mcp)
      const r = await c.call('audit_translation', AUDIT_ARGS)
      const text = JSON.stringify(r)
      expect(r.isError, secret).toBe(true)
      expect(text, secret).not.toMatch(KEY_SHAPED)
      expect(text, secret).not.toContain(tail)
      expect(text, secret).not.toContain(KEY.slice(8))
      await c.close()
    }
  })
})

describe('verify: prototype pollution through API answers', () => {
  it('a usage answer with __proto__ and constructor members pollutes nothing and keeps its shape', async () => {
    const hostile =
      '{"plan":"pro","period":"202612","usage":{"requests":1,"byEndpoint":{"__proto__":{"polluted":1,"requests":9},"constructor":{"requests":2},"audit":{"requests":3}}},' +
      '"__proto__":{"polluted":1},"summary":{"bySeverity":{"__proto__":{"polluted":1}}}}'
    const { mcp } = server({ 'GET /v1/usage': () => ({ text: hostile, headers: { 'content-type': 'application/json' } }) })
    const c = await connect(mcp)
    const r = await c.call('get_usage', {})
    expect(r.isError).toBeFalsy()
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    expect(Object.prototype).not.toHaveProperty('polluted')
    const usage = r.structuredContent?.['usage'] as { byEndpoint?: Record<string, unknown> } | undefined
    expect(Object.keys(usage?.byEndpoint ?? {})).not.toContain('__proto__')
    expect(usage?.byEndpoint?.['audit']).toEqual({ requests: 3 })
    await c.close()
  })
})

describe('verify: job ids cannot steer the request path', () => {
  it('refuses job ids with encoded slashes, dots, unicode look-alikes or a query, without calling the API', async () => {
    const { api, mcp } = server({})
    const c = await connect(mcp)
    const valid = `job_01H${'Z'.repeat(23)}`
    for (const jobId of [
      `${valid}/../usage`,
      `${valid}%2F..%2Fusage`,
      `${valid}?result=false`,
      `${valid}#x`,
      `job_01H${'Z'.repeat(22)}Ｚ`, // fullwidth Z
      `job_01H${'Z'.repeat(22)}Ζ`, // Greek capital Zeta
      ` ${valid}`,
      `${valid}\n`,
    ]) {
      for (const tool of ['get_translation_job', 'cancel_translation_job']) {
        const r = await c.call(tool, { jobId })
        expect(r.isError, `${tool} ${JSON.stringify(jobId)}`).toBe(true)
      }
    }
    expect(api.calls).toHaveLength(0)
    await c.close()
  })
})
