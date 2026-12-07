import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'
import { type Env, handle, LANDING_TEXT, MAX_BODY_BYTES, originAllowed } from '../src/index.js'

const KEY = 'vl_test_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const BASE = 'https://fas-mcp-staging.faslocalize.workers.dev'
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const
const MODERN = '2026-07-28'

type LimitFn = (options: { key: string }) => Promise<{ success: boolean }>
type Limiter = { limit: Mock<LimitFn> }
const allow = (): Limiter => ({ limit: vi.fn<LimitFn>(async () => ({ success: true })) })
const deny = (): Limiter => ({ limit: vi.fn<LimitFn>(async () => ({ success: false })) })

function env(overrides: Partial<Env> = {}): Env {
  return {
    FAS_API_URL: 'https://api.faslocalize.com',
    ALLOWED_HOSTS: 'fas-mcp-staging.faslocalize.workers.dev,localhost',
    ALLOWED_ORIGINS: 'localhost,app.example.com',
    RL_ANON: allow(),
    RL_KEY: allow(),
    ...overrides,
  }
}

/** Calls recorded by the fake FAS API. */
let apiCalls: { url: string; method: string; auth: string | null; body: unknown }[] = []

beforeEach(() => {
  apiCalls = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    apiCalls.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization'), body })
    const path = new URL(url).pathname
    if (path === '/v1/audit') {
      return Response.json(
        {
          rulesetVersion: '1.0.0',
          segments: [{ segmentId: 's1', verdict: 'fail', score: 0.5, issues: [{ id: 'i1', ruleId: 'R1', layer: 'L1', severity: 'error', segmentId: 's1', message: 'Use the right word' }] }],
          batch: [],
          summary: { segments: 1, issues: 1, bySeverity: { error: 1 }, mqmScore: 80, passRate: 0 },
        },
        { headers: { 'x-request-id': 'req_audit_1' } },
      )
    }
    if (path === '/v1/languages') return Response.json([{ code: 'en', name: 'English' }])
    return Response.json({ error: { code: 'not_found', message: 'nope', requestId: 'req_x' } }, { status: 404 })
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

let nextId = 1

function legacyHeaders(version: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(version === '2024-11-05' ? {} : { 'mcp-protocol-version': version }),
    ...extra,
  }
}

function post(body: unknown, headers: Record<string, string>, url = `${BASE}/mcp`): Request {
  return new Request(url, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) })
}

async function json(res: Response): Promise<any> {
  const text = await res.text()
  return JSON.parse(text)
}

async function legacyCall(version: string, method: string, params: Record<string, unknown> | undefined, extra: Record<string, string> = {}, e = env()) {
  const res = await handle(post({ jsonrpc: '2.0', id: nextId++, method, ...(params ? { params } : {}) }, legacyHeaders(version, extra)), e)
  return res
}

function modernMeta() {
  return {
    'io.modelcontextprotocol/protocolVersion': MODERN,
    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  }
}

async function modernCall(method: string, params: Record<string, unknown> = {}, extra: Record<string, string> = {}, e = env()) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': MODERN,
    'mcp-method': method,
    ...(method === 'tools/call' ? { 'mcp-name': String(params['name']) } : {}),
    ...extra,
  }
  return handle(post({ jsonrpc: '2.0', id: nextId++, method, params: { ...params, _meta: modernMeta() } }, headers), e)
}

describe('plain HTTP', () => {
  it('GET / answers a plain-text note', async () => {
    const res = await handle(new Request(`${BASE}/`), env())
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(await res.text()).toContain('POST https://fas-mcp-staging.faslocalize.workers.dev/mcp')
    expect(LANDING_TEXT).not.toMatch(/\$\d|price/i)
    const head = await handle(new Request(`${BASE}/`, { method: 'HEAD' }), env())
    expect(head.status).toBe(200)
  })

  it('answers 404 elsewhere and 405 for GET and DELETE on /mcp', async () => {
    expect((await handle(new Request(`${BASE}/sse`), env())).status).toBe(404)
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const res = await handle(new Request(`${BASE}/mcp`, { method }), env())
      expect(res.status, method).toBe(405)
      expect(res.headers.get('allow')).toBe('POST, OPTIONS')
      expect((await json(res)).error.code).toBe(-32000)
    }
  })

  it('refuses hosts that are not listed', async () => {
    const res = await handle(post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, legacyHeaders('2025-11-25'), 'https://evil.example.com/mcp'), env())
    expect(res.status).toBe(403)
  })

  it('refuses a key in the query string without echoing it', async () => {
    for (const q of [`?key=${KEY}`, `?api_key=x`, `?token=abc`, `?x=${encodeURIComponent(`Bearer ${KEY}`)}`]) {
      const res = await handle(post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, legacyHeaders('2025-11-25'), `${BASE}/mcp${q}`), env())
      expect(res.status, q).toBe(400)
      expect(await res.text()).not.toContain(KEY)
    }
  })

  it('answers 503 when the API address is not allowed', async () => {
    const res = await handle(new Request(`${BASE}/`), env({ FAS_API_URL: 'https://attacker.example.com' }))
    expect(res.status).toBe(503)
    expect((await handle(new Request(`${BASE}/`), env({ ALLOWED_HOSTS: '' }))).status).toBe(503)
  })

  it('sets security headers', async () => {
    const res = await legacyCall('2025-11-25', 'tools/list', undefined)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })
})

describe('origin and CORS', () => {
  it('allows requests without an Origin and refuses unknown browser origins', async () => {
    expect((await legacyCall('2025-11-25', 'tools/list', undefined)).status).toBe(200)
    for (const origin of ['https://evil.example.com', 'null', 'http://app.example.com', 'https://app.example.com/path']) {
      const res = await legacyCall('2025-11-25', 'tools/list', undefined, { origin })
      expect(res.status, origin).toBe(403)
    }
  })

  it('allows listed origins with CORS headers', async () => {
    const res = await legacyCall('2025-11-25', 'tools/list', undefined, { origin: 'https://app.example.com' })
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.com')
    expect(res.headers.get('vary')).toContain('Origin')
    expect(originAllowed('http://localhost:6274', new Set(['localhost']))).toBe(true)
  })

  it('answers preflights', async () => {
    const res = await handle(
      new Request(`${BASE}/mcp`, {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, mcp-param-region, x-evil' },
      }),
      env(),
    )
    expect(res.status).toBe(204)
    const allowed = res.headers.get('access-control-allow-headers') ?? ''
    expect(allowed).toContain('authorization')
    expect(allowed).toContain('mcp-param-region')
    expect(allowed).not.toContain('x-evil')
    const bad = await handle(new Request(`${BASE}/mcp`, { method: 'OPTIONS', headers: { origin: 'https://evil.example.com' } }), env())
    expect(bad.status).toBe(403)
  })
})

describe('body limits', () => {
  it('refuses bodies over 1 MiB', async () => {
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(MAX_BODY_BYTES) } })
    const declared = await handle(post(big, { ...legacyHeaders('2025-11-25'), 'content-length': String(big.length) }), env())
    expect(declared.status).toBe(413)
    // No Content-Length: the SDK reads up to the cap and stops.
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big))
        controller.close()
      },
    })
    const undeclared = await handle(
      new Request(`${BASE}/mcp`, { method: 'POST', headers: legacyHeaders('2025-11-25'), body: stream, duplex: 'half' } as RequestInit),
      env(),
    )
    expect(undeclared.status).toBe(413)
  })

  it('refuses non-JSON bodies', async () => {
    const res = await handle(post('x=1', { ...legacyHeaders('2025-11-25'), 'content-type': 'application/x-www-form-urlencoded' }), env())
    expect(res.status).toBe(415)
  })
})

describe.each(LEGACY_VERSIONS)('protocol %s (initialize handshake)', (version) => {
  it('initializes, lists tools and calls tools with JSON answers', async () => {
    const init = await legacyCall(version, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 't', version: '0' } })
    expect(init.status).toBe(200)
    expect(init.headers.get('content-type')).toMatch(/^application\/json/)
    expect(init.headers.get('mcp-session-id')).toBeNull()
    const initBody = await json(init)
    expect(initBody.result.protocolVersion).toBe(version)
    expect(initBody.result.serverInfo.name).toBe('faslocalize-vietnamese-api')

    const note = await handle(post({ jsonrpc: '2.0', method: 'notifications/initialized' }, legacyHeaders(version)), env())
    expect(note.status).toBe(202)

    const list = await json(await legacyCall(version, 'tools/list', undefined))
    expect(list.result.tools.map((t: { name: string }) => t.name)).toContain('audit_translation')
    expect(list.result.tools).toHaveLength(11)

    // No key: a tool error (HTTP 200), never a 401, and no call to the API.
    const noKey = await legacyCall(version, 'tools/call', { name: 'audit_translation', arguments: { sourceLang: 'en', segments: [{ id: 's1', source: 'Hello', target: 'Xin chào' }] } })
    expect(noKey.status).toBe(200)
    const noKeyBody = await json(noKey)
    expect(noKeyBody.result.isError).toBe(true)
    expect(noKeyBody.result.content[0].text).toMatch(/Authorization/)
    expect(apiCalls).toHaveLength(0)

    // With a key: passed through to the API.
    const withKey = await legacyCall(
      version,
      'tools/call',
      { name: 'audit_translation', arguments: { sourceLang: 'en', segments: [{ id: 's1', source: 'Hello', target: 'Xin chào' }] } },
      { authorization: `Bearer ${KEY}` },
    )
    expect(withKey.status).toBe(200)
    const withKeyBody = await json(withKey)
    expect(withKeyBody.result.isError).toBeFalsy()
    expect(withKeyBody.result.structuredContent.segments[0].issues[0].ruleId).toBe('R1')
    expect(apiCalls).toHaveLength(1)
    expect(apiCalls[0]?.url).toBe('https://api.faslocalize.com/v1/audit')
    expect(apiCalls[0]?.auth).toBe(`Bearer ${KEY}`)
  })
})

describe('protocol 2026-07-28 (per-request envelope)', () => {
  it('discovers, lists tools and calls tools', async () => {
    const discover = await modernCall('server/discover')
    expect(discover.status).toBe(200)
    expect(discover.headers.get('content-type')).toMatch(/^application\/json/)
    const discoverBody = await json(discover)
    expect(JSON.stringify(discoverBody)).toContain('faslocalize-vietnamese-api')

    const list = await modernCall('tools/list')
    expect(list.status).toBe(200)
    const listBody = await json(list)
    expect(listBody.result.tools).toHaveLength(11)

    const noKey = await json(await modernCall('tools/call', { name: 'get_usage', arguments: {} }))
    expect(noKey.result.isError).toBe(true)
    expect(noKey.result.content[0].text).toMatch(/Authorization/)

    const withKey = await modernCall(
      'tools/call',
      { name: 'audit_translation', arguments: { sourceLang: 'en', segments: [{ id: 's1', source: 'Hello', target: 'Xin chào' }] } },
      { 'x-api-key': KEY },
    )
    expect(withKey.status).toBe(200)
    const withKeyBody = await json(withKey)
    expect(withKeyBody.result.isError).toBeFalsy()
    expect(apiCalls.at(-1)?.auth).toBe(`Bearer ${KEY}`)
  })

  it('works for public tools without a key', async () => {
    const res = await json(await modernCall('tools/call', { name: 'list_languages', arguments: {} }))
    expect(res.result.isError).toBeFalsy()
    expect(apiCalls.at(-1)?.auth).toBeNull()
  })
})

describe('keys and rate limits', () => {
  it('treats a malformed key as no key and never echoes it', async () => {
    const secretish = 'Bearer not-a-fas-key-but-secret-ish'
    const res = await legacyCall('2025-11-25', 'tools/call', { name: 'get_usage', arguments: {} }, { authorization: secretish })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain('not-a-fas-key-but')
    expect(JSON.parse(text).result.isError).toBe(true)
  })

  it('limits callers without a key per IP', async () => {
    const e = env({ RL_ANON: deny() })
    const res = await legacyCall('2025-11-25', 'tools/list', undefined, { 'cf-connecting-ip': '203.0.113.9' }, e)
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('60')
    expect((e.RL_ANON as unknown as Limiter).limit).toHaveBeenCalledWith({ key: 'ip:203.0.113.9' })
    // A key does not lift the per-IP limit (a made-up key in the right format would otherwise buy a fresh bucket).
    const keyed = await legacyCall('2025-11-25', 'tools/list', undefined, { authorization: `Bearer ${KEY}`, 'cf-connecting-ip': '203.0.113.9' }, e)
    expect(keyed.status).toBe(429)
  })

  it('counts a caller with a key per IP and per key', async () => {
    const e = env()
    const keyed = await legacyCall('2025-11-25', 'tools/list', undefined, { authorization: `Bearer ${KEY}`, 'cf-connecting-ip': '203.0.113.9' }, e)
    expect(keyed.status).toBe(200)
    expect((e.RL_ANON as unknown as Limiter).limit).toHaveBeenCalledWith({ key: 'ip:203.0.113.9' })
    const keyCall = (e.RL_KEY as unknown as Limiter).limit.mock.calls[0]?.[0] as { key: string }
    expect(keyCall.key).toMatch(/^k:[0-9a-f]{32}$/)
    expect(keyCall.key).not.toContain(KEY.slice(8))
  })

  it('charges one more token for every upstream call after the first of a request', async () => {
    let left = 3
    const e = env({ RL_ANON: { limit: vi.fn<LimitFn>(async () => ({ success: left-- > 0 })) } })
    const batch = Array.from({ length: 6 }, (_, i) => ({
      jsonrpc: '2.0',
      id: 100 + i,
      method: 'tools/call',
      params: { name: 'audit_translation', arguments: { sourceLang: 'en', segments: [{ id: 's1', source: `Hello ${i}`, target: 'Xin chào' }] } },
    }))
    const res = await handle(post(batch, legacyHeaders('2025-03-26', { authorization: `Bearer ${KEY}` })), e)
    expect(res.status).toBe(200)
    const answers = (await json(res)) as { result: { isError?: boolean; content: { text: string }[] } }[]
    // One token on arrival plus two more: three audits reach the API, the other three are refused without a call.
    expect(apiCalls.filter((c) => c.url.endsWith('/v1/audit'))).toHaveLength(3)
    expect(answers.filter((a) => a.result.isError === true)).toHaveLength(3)
    expect(answers.find((a) => a.result.isError)?.result.content[0]?.text).toMatch(/rate_limited/)
  })

  it('answers public tools from a shared cache', async () => {
    const e = env()
    for (let i = 0; i < 3; i++) {
      const res = await json(await legacyCall('2025-11-25', 'tools/call', { name: 'list_languages', arguments: {} }, {}, e))
      expect(res.result.isError).toBeFalsy()
    }
    expect(apiCalls.filter((c) => c.url.endsWith('/v1/languages'))).toHaveLength(1)
  })

  it('serves a stale public answer when the API refuses, and words a keyless 429 without "API key"', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      let failing = false
      let calls = 0
      vi.stubGlobal('fetch', async () => {
        calls++
        if (failing) return Response.json({ error: { code: 'rate_limited', message: 'Too many requests for this API key' } }, { status: 429 })
        return Response.json([{ code: 'en', name: 'English' }])
      })
      const e = env()
      const call = async () => json(await legacyCall('2025-11-25', 'tools/call', { name: 'list_languages', arguments: {} }, {}, e))
      expect((await call()).result.isError).toBeFalsy()
      vi.setSystemTime(Date.now() + 10 * 60_000) // past fresh, still within stale
      failing = true
      const stale = await call()
      expect(stale.result.isError).toBeFalsy()
      expect(stale.result.structuredContent.languages[0].code).toBe('en')
      vi.setSystemTime(Date.now() + 2 * 3_600_000) // past stale
      const refused = await call()
      expect(refused.result.isError).toBe(true)
      expect(refused.result.content[0].text).toMatch(/rate_limited/)
      expect(refused.result.content[0].text).not.toContain('for this API key')
      expect(calls).toBeGreaterThanOrEqual(3)
    } finally {
      vi.useRealTimers()
    }
  })


  it('limits callers with a key per key', async () => {
    const res = await legacyCall('2025-11-25', 'tools/list', undefined, { authorization: `Bearer ${KEY}` }, env({ RL_KEY: deny() }))
    expect(res.status).toBe(429)
  })

  it('lets the request through when a limiter fails', async () => {
    const broken = { limit: vi.fn(async () => Promise.reject(new Error('down'))) }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await legacyCall('2025-11-25', 'tools/list', undefined, {}, env({ RL_ANON: broken }))
    expect(res.status).toBe(200)
    expect(spy).toHaveBeenCalled()
  })
})
