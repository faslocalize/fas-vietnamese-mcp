// Independent verification: attacks on the remote Worker that the other test files do not cover, offline with a fake
// FAS API. Every test here passes against the code it was written for; see the commit message for the ones left out.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'
import { type Env, handle, MAX_BODY_BYTES } from '../src/index.js'

const KEY_A = 'vl_test_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const KEY_B = 'vl_live_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
const BASE = 'https://fas-mcp-staging.faslocalize.workers.dev'
const MODERN = '2026-07-28'

type LimitFn = (options: { key: string }) => Promise<{ success: boolean }>
const allow = (): { limit: Mock<LimitFn> } => ({ limit: vi.fn<LimitFn>(async () => ({ success: true })) })

function env(overrides: Partial<Env> = {}): Env {
  return {
    FAS_API_URL: 'https://api.faslocalize.com',
    ALLOWED_HOSTS: 'fas-mcp-staging.faslocalize.workers.dev',
    ALLOWED_ORIGINS: '',
    RL_ANON: allow(),
    RL_KEY: allow(),
    RL_PUBLIC: allow(),
    ...overrides,
  }
}

interface ApiCall {
  path: string
  auth: string | null
  segmentId: string | undefined
}
let apiCalls: ApiCall[] = []

beforeEach(() => {
  apiCalls = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { segments?: { id?: string }[] }) : undefined
    const segmentId = body?.segments?.[0]?.id
    apiCalls.push({ path: new URL(url).pathname, auth: headers.get('authorization'), segmentId })
    // Answer out of order, so concurrent requests really overlap inside the Worker.
    await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 15)))
    if (new URL(url).pathname === '/v1/audit') {
      return Response.json({
        rulesetVersion: '1.0.0',
        segments: [{ segmentId, verdict: 'pass', score: 1, issues: [] }],
        batch: [],
        summary: { segments: 1, issues: 0, bySeverity: {} },
      })
    }
    if (new URL(url).pathname === '/v1/languages') return Response.json([{ code: 'en', name: 'English' }])
    return Response.json({ error: { code: 'not_found', message: 'nope' } }, { status: 404 })
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const legacyHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': '2025-11-25',
  'cf-connecting-ip': '198.51.100.20',
  ...extra,
})

const modernMeta = () => ({
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'verify', version: '0.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
})

const modernHeaders = (method: string, name?: string, extra: Record<string, string> = {}): Record<string, string> => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': MODERN,
  'mcp-method': method,
  ...(name ? { 'mcp-name': name } : {}),
  'cf-connecting-ip': '198.51.100.21',
  ...extra,
})

function post(body: string, headers: Record<string, string>): Request {
  return new Request(`${BASE}/mcp`, { method: 'POST', headers, body })
}

function streamed(text: string, headers: Record<string, string>): Request {
  const bytes = new TextEncoder().encode(text)
  const stream = new ReadableStream({
    start(controller) {
      // In 64 KiB chunks, the way a slow client would send it.
      for (let i = 0; i < bytes.length; i += 65_536) controller.enqueue(bytes.subarray(i, i + 65_536))
      controller.close()
    },
  })
  return new Request(`${BASE}/mcp`, { method: 'POST', headers, body: stream, duplex: 'half' } as RequestInit)
}

function auditArgs(id: string) {
  return { segments: [{ id, source: 'Save', target: 'Lưu' }] }
}

describe('verify: body cap in the 2026-07-28 era', () => {
  it('refuses a chunked body over 1 MiB with no Content-Length, and one whose Content-Length is not a number', async () => {
    const big = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'audit_translation', arguments: auditArgs('big'), _meta: { ...modernMeta(), pad: 'x'.repeat(MAX_BODY_BYTES) } },
    })
    const chunked = await handle(streamed(big, modernHeaders('tools/call', 'audit_translation', { authorization: `Bearer ${KEY_A}` })), env())
    expect(chunked.status).toBe(413)
    const bogus = await handle(
      streamed(big, modernHeaders('tools/call', 'audit_translation', { authorization: `Bearer ${KEY_A}`, 'content-length': 'abc' })),
      env(),
    )
    expect(bogus.status).toBeGreaterThanOrEqual(400)
    expect(bogus.status).toBeLessThan(500)
    expect(apiCalls).toHaveLength(0)
  })
})

describe('verify: keys never cross between concurrent requests', () => {
  it('each upstream call carries the key of the request that caused it, in both protocol eras', async () => {
    const plan = Array.from({ length: 24 }, (_, i) => ({ i, who: (['A', 'B', 'none'] as const)[i % 3], modern: i % 2 === 0 }))
    const results = await Promise.all(
      plan.map(async ({ i, who, modern }) => {
        const auth: Record<string, string> = who === 'A' ? { authorization: `Bearer ${KEY_A}` } : who === 'B' ? { 'x-api-key': KEY_B } : {}
        const id = `req-${i}-${who}`
        const body = modern
          ? { jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'audit_translation', arguments: auditArgs(id), _meta: modernMeta() } }
          : { jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'audit_translation', arguments: auditArgs(id) } }
        const headers = modern ? modernHeaders('tools/call', 'audit_translation', auth) : legacyHeaders(auth)
        const res = await handle(post(JSON.stringify(body), headers), env())
        return { who, id, status: res.status, text: await res.text() }
      }),
    )
    for (const r of results) {
      expect(r.status).toBe(200)
      if (r.who === 'none') expect(r.text).toMatch(/needs a FAS API key/)
      else expect(r.text).toContain(r.id)
      // A response never carries either key.
      expect(r.text).not.toContain(KEY_A)
      expect(r.text).not.toContain(KEY_B)
    }
    // Keyless requests made no upstream call; every keyed one made exactly one, with its own key.
    expect(apiCalls).toHaveLength(16)
    for (const call of apiCalls) {
      const who = call.segmentId?.split('-')[2]
      expect(call.auth).toBe(who === 'A' ? `Bearer ${KEY_A}` : `Bearer ${KEY_B}`)
    }
  })
})

describe('verify: deeply nested JSON', () => {
  const deep = (depth: number): string => `${'['.repeat(depth)}${']'.repeat(depth)}`

  it('answers nesting 100,000 levels deep in the tool arguments with an error, without an upstream call or a 500', async () => {
    const body = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"audit_translation","arguments":{"segments":${deep(100_000)}}}}`
    const res = await handle(post(body, legacyHeaders({ authorization: `Bearer ${KEY_A}` })), env())
    expect(res.status).toBeLessThan(500)
    const text = await res.text()
    expect(text).toMatch(/"isError":true|"error"/)
    expect(apiCalls).toHaveLength(0)
  })

  it('answers nesting 100,000 levels deep in _meta (2026-07-28 envelope) without a 500', async () => {
    const body = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"audit_translation","arguments":{"segments":[{"id":"d","source":"Save","target":"Lưu"}]},"_meta":{"io.modelcontextprotocol/protocolVersion":"${MODERN}","io.modelcontextprotocol/clientInfo":{"name":"v","version":"0"},"io.modelcontextprotocol/clientCapabilities":{},"x":${deep(100_000)}}}}`
    const res = await handle(post(body, modernHeaders('tools/call', 'audit_translation', { authorization: `Bearer ${KEY_A}` })), env())
    expect(res.status).toBeLessThan(500)
    expect(apiCalls.length).toBeLessThanOrEqual(1)
  })
})

describe('verify: JSON-RPC batch amplification (2025 era)', () => {
  it('a body of ~1 MiB made of tools/list requests does not make the Worker build a response many times larger', async () => {
    const one = { jsonrpc: '2.0', id: 0, method: 'tools/list' }
    const n = Math.floor(MAX_BODY_BYTES / (JSON.stringify(one).length + 6))
    const batch = JSON.stringify(Array.from({ length: n }, (_, i) => ({ ...one, id: i })))
    expect(batch.length).toBeLessThanOrEqual(MAX_BODY_BYTES)
    const res = await handle(post(batch, legacyHeaders({ 'mcp-protocol-version': '2025-03-26' })), env())
    const text = await res.text()
    // A Worker has 128 MB of memory: an answer far beyond the request size is a cheap way to exhaust it.
    expect(text.length).toBeLessThanOrEqual(16 * MAX_BODY_BYTES)
    // The largest batch accepted (100 tools/list, under 5 KB) stays bounded too, and costs one rate-limit token.
    const e = env()
    const hundred = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ ...one, id: i })))
    const ok = await handle(post(hundred, legacyHeaders({ 'mcp-protocol-version': '2025-03-26' })), e)
    const okText = await ok.text()
    expect(okText.length).toBeLessThanOrEqual(16 * MAX_BODY_BYTES)
    expect((e.RL_ANON as { limit: Mock<LimitFn> }).limit.mock.calls.length).toBe(1)
    expect(apiCalls).toHaveLength(0)
  })
})

describe('verify: requests cannot be held open', () => {
  it('subscriptions/listen in the 2026-07-28 era is answered (or refused) within 5 seconds', async () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'subscriptions/listen',
      params: { notifications: { toolsListChanged: true, resourceSubscriptions: ['file:///x'] }, _meta: modernMeta() },
    })
    const answered = handle(post(body, modernHeaders('subscriptions/listen')), env()).then(async (res) => ({ status: res.status, text: await res.text() }))
    const timeout = new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 5_000))
    const outcome = await Promise.race([answered, timeout])
    expect(outcome).not.toBe('hung')
  })
})

describe('verify: host header tricks', () => {
  it('refuses the allowed host with a trailing dot, an IP literal or userinfo-like text', async () => {
    for (const url of [
      'https://fas-mcp-staging.faslocalize.workers.dev./mcp',
      'https://104.16.0.1/mcp',
      'https://fas-mcp-staging.faslocalize.workers.dev.evil.example/mcp',
    ]) {
      const res = await handle(new Request(url, { method: 'POST', headers: legacyHeaders(), body: '{}' }), env())
      expect(res.status, url).toBe(403)
    }
  })
})
