// FAS Vietnamese API: remote MCP server (Cloudflare Worker).
//
// POST /mcp is MCP Streamable HTTP, stateless, answered with JSON. Every request gets a fresh server from the shared
// tool set (../../core) holding only that request's key, so nothing about one caller survives into the next request.
//
//   - Both protocol eras are served: 2026-07-28 (per-request envelope) by the SDK's handler, and the 2025-era revisions
//     (initialize handshake) by a stateless transport that answers with JSON instead of a stream.
//   - The caller's key (Authorization: Bearer vl_..., or X-API-Key) is passed to the FAS API as is. A missing or wrong
//     key is never an HTTP 401: tools/list and the public tools work without one, and a tool that needs a key answers
//     with a tool error that says how to add it.
//   - Host and Origin are checked against allowlists (DNS rebinding), bodies are capped at 1 MiB, a key in the query
//     string is refused, and every request is rate limited per IP, plus per key when it carries one.
//   - Calls to the FAS API go through ./upstream.ts: public answers are cached, and each upstream call beyond the first
//     of a request pays its own rate-limit token (a JSON-RPC batch cannot multiply one token into many API calls).
//   - Nothing here logs a key, a header, an IP address or a request body.
import { type AuthInfo, createMcpHandler, isLegacyRequest, WebStandardStreamableHTTPServerTransport } from '../../core/src/http.js'
import { createFasMcpServer, type KeyState, keyFromHeaders, safeText, SERVER_VERSION } from '../../core/src/index.js'
import { type Config, type Env, loadConfig } from './config.js'
import { type FetchLike, limitedResponse, meteredFetch } from './upstream.js'

export type { Env } from './config.js'

/** Largest request body read (1 MiB). Larger bodies are answered 413 before anything is parsed. */
export const MAX_BODY_BYTES = 1_048_576

/** Seconds a rate-limited caller is asked to wait. */
const RETRY_AFTER_SECONDS = 60

const USER_AGENT = `faslocalize-mcp-remote/${SERVER_VERSION}`

/** Request headers a browser client may send (preflight). `Mcp-Param-*` headers are allowed by prefix. */
const CORS_REQUEST_HEADERS = new Set([
  'accept',
  'authorization',
  'content-type',
  'last-event-id',
  'mcp-method',
  'mcp-name',
  'mcp-protocol-version',
  'mcp-session-id',
  'x-api-key',
])

/** Query parameters that look like credentials. A key in a URL ends up in logs and histories, so it is refused. */
const CREDENTIAL_PARAM = /^(?:api[_-]?key|apikey|key|token|access[_-]?token|auth|authorization|bearer|fas[_-]?api[_-]?key)$/i
const KEY_SHAPE = /vl_(?:live|test)_/i

export const LANDING_TEXT = [
  'FAS Vietnamese API - MCP server',
  '',
  'This address is for MCP clients, not for browsers.',
  '',
  `  Endpoint:   POST ${'{this host}'}/mcp   (Streamable HTTP, stateless)`,
  '  Key:        Authorization: Bearer <your FAS API key>',
  '              list_languages, list_targets and list_rules work without a key;',
  '              audit_translation works on the Free plan.',
  '',
  'Setup for Claude Code, Claude Desktop, VS Code, Cursor and other clients:',
  '  https://faslocalize.com/developers',
  '',
].join('\n')

interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void
}

// ---------------------------------------------------------------------------------------------------------- answers

function baseHeaders(extra: Record<string, string> = {}): Headers {
  const headers = new Headers(extra)
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Referrer-Policy', 'no-referrer')
  headers.set('X-Frame-Options', 'DENY')
  headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  if (!headers.has('Cache-Control')) headers.set('Cache-Control', 'no-store')
  return headers
}

function textResponse(status: number, text: string, extra: Record<string, string> = {}): Response {
  return new Response(text, { status, headers: baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8', ...extra }) })
}

/** A JSON-RPC error answered by the Worker itself (id null: the request was not read). */
function rpcError(status: number, message: string, extra: Record<string, string> = {}, code = -32000): Response {
  const body = JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null })
  return new Response(body, { status, headers: baseHeaders({ 'Content-Type': 'application/json', ...extra }) })
}

/** Copies an SDK response, adding the security headers and (for an allowed browser origin) CORS. */
function finish(response: Response, corsOrigin: string | undefined): Response {
  const headers = baseHeaders()
  response.headers.forEach((value, name) => {
    if (name.toLowerCase() === 'cache-control') headers.set('Cache-Control', value)
    else headers.set(name, value)
  })
  if (corsOrigin !== undefined) applyCors(headers, corsOrigin)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

function applyCors(headers: Headers, origin: string): void {
  headers.set('Access-Control-Allow-Origin', origin)
  headers.set('Access-Control-Expose-Headers', 'Mcp-Session-Id, Retry-After')
  headers.append('Vary', 'Origin')
}

// ----------------------------------------------------------------------------------------------------------- checks

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** An Origin header is allowed when it is a plain https origin (http for loopback) whose hostname is listed. */
export function originAllowed(origin: string, allowed: ReadonlySet<string>): boolean {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.origin !== origin) return false
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(host))) return false
  return allowed.has(host)
}

function hasCredentialInQuery(url: URL): boolean {
  for (const [name, value] of url.searchParams) {
    if (CREDENTIAL_PARAM.test(name) || KEY_SHAPE.test(value) || KEY_SHAPE.test(name)) return true
  }
  return KEY_SHAPE.test(decodeURIComponentSafe(url.search))
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function isJsonContentType(value: string | null): boolean {
  return (value ?? '').split(';')[0]?.trim().toLowerCase() === 'application/json'
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Which limiter refused a token. */
type LimitVerdict = 'ok' | 'ip' | 'key'

/**
 * Pays one rate-limit token for a caller. The per-IP limit applies to EVERY request, with or without a key (a made-up
 * key in the right format would otherwise buy a fresh bucket each time); a caller with a key also pays per key. A
 * limiter that fails is logged and lets the request through.
 */
function limiterFor(config: Config, ip: string, keyId: string | undefined): () => Promise<LimitVerdict> {
  return async () => {
    try {
      if (config.anonLimiter && (await config.anonLimiter.limit({ key: `ip:${ip}` })).success !== true) return 'ip'
      if (keyId !== undefined && config.keyLimiter && (await config.keyLimiter.limit({ key: `k:${keyId}` })).success !== true) return 'key'
    } catch (err) {
      console.error(JSON.stringify({ evt: 'rate_limit_error', error: safeText(err, 200) }))
    }
    return 'ok'
  }
}

// ------------------------------------------------------------------------------------------------------------- MCP

/**
 * The key and this request's metered fetch travel from the Worker to the per-request server as AuthInfo (never derived
 * by the SDK).
 */
function authInfoFor(key: KeyState, upstream: FetchLike): AuthInfo {
  return { token: key.status === 'ok' ? key.key : '', clientId: 'fas-api-key', scopes: [], extra: { keyStatus: key.status, upstream } }
}

function keyStateOf(authInfo: AuthInfo | undefined): KeyState {
  const status = authInfo?.extra?.['keyStatus']
  if (status === 'ok' && typeof authInfo?.token === 'string' && authInfo.token !== '') return { status: 'ok', key: authInfo.token }
  return status === 'malformed' ? { status: 'malformed' } : { status: 'missing' }
}

/** This request's metered fetch. A request without one (which the Worker never builds) gets a fetch that refuses. */
function upstreamOf(authInfo: AuthInfo | undefined): FetchLike {
  const upstream = authInfo?.extra?.['upstream']
  return typeof upstream === 'function' ? (upstream as FetchLike) : async () => limitedResponse()
}

function newServer(apiUrl: string, key: KeyState, upstream: FetchLike) {
  return createFasMcpServer({ key, keySource: 'header', userAgent: USER_AGENT, baseUrl: apiUrl, fetch: upstream })
}

/** The 2026-07-28 handler, one per isolate and API address. 2025-era traffic never reaches it (see serveLegacy). */
let modern: { apiUrl: string; handler: ReturnType<typeof createMcpHandler> } | undefined

function modernHandler(apiUrl: string): ReturnType<typeof createMcpHandler> {
  if (modern?.apiUrl !== apiUrl) {
    const handler = createMcpHandler((ctx) => newServer(apiUrl, keyStateOf(ctx.authInfo), upstreamOf(ctx.authInfo)), {
      legacy: 'reject',
      responseMode: 'json',
      keepAliveMs: 0,
      maxSubscriptions: 16,
      maxRequestBodySize: MAX_BODY_BYTES,
      onerror: (err) => console.error(JSON.stringify({ evt: 'mcp_error', era: 'modern', error: safeText(err.message, 300) })),
    })
    modern = { apiUrl, handler }
  }
  return modern.handler
}

/**
 * 2025-era request: a fresh server on a stateless transport that answers with one JSON body (the SDK's own fallback
 * would answer with an event stream).
 */
async function serveLegacy(
  request: Request,
  apiUrl: string,
  key: KeyState,
  upstream: FetchLike,
  ctx: WorkerContext | undefined,
): Promise<Response> {
  const server = newServer(apiUrl, key, upstream)
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: MAX_BODY_BYTES,
  })
  await server.connect(transport)
  try {
    return await transport.handleRequest(request, { authInfo: authInfoFor(key, upstream) })
  } finally {
    const teardown = Promise.allSettled([transport.close(), server.close()])
    if (ctx) ctx.waitUntil(teardown)
    else await teardown
  }
}

// ----------------------------------------------------------------------------------------------------------- Worker

function corsPreflight(request: Request, corsOrigin: string | undefined): Response {
  const headers = baseHeaders({ Allow: 'POST, OPTIONS' })
  if (corsOrigin !== undefined) {
    applyCors(headers, corsOrigin)
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS')
    const asked = (request.headers.get('access-control-request-headers') ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h !== '' && (CORS_REQUEST_HEADERS.has(h) || /^mcp-param-[a-z0-9-]{1,64}$/.test(h)))
    headers.set('Access-Control-Allow-Headers', [...new Set([...CORS_REQUEST_HEADERS, ...asked])].join(', '))
    headers.set('Access-Control-Max-Age', '600')
  }
  return new Response(null, { status: 204, headers })
}

export async function handle(request: Request, env: Env, ctx?: WorkerContext): Promise<Response> {
  const loaded = loadConfig(env)
  if (!loaded.ok) {
    console.error(JSON.stringify({ evt: 'config_error', problem: loaded.problem }))
    return textResponse(503, 'This MCP server is not configured.\n')
  }
  const config = loaded.config
  const url = new URL(request.url)

  if (!config.allowedHosts.has(url.hostname.toLowerCase())) return rpcError(403, 'Forbidden: host not allowed.')
  if (hasCredentialInQuery(url)) {
    return rpcError(400, 'Do not put an API key in the URL. Send it in the Authorization header: "Authorization: Bearer <key>".')
  }

  const method = request.method.toUpperCase()
  if (url.pathname === '/' || url.pathname === '/robots.txt') {
    if (method !== 'GET' && method !== 'HEAD') return textResponse(405, 'Method not allowed.\n', { Allow: 'GET, HEAD' })
    const text = url.pathname === '/' ? LANDING_TEXT.replace('{this host}', `https://${url.host}`) : 'User-agent: *\nDisallow: /\n'
    return textResponse(200, method === 'HEAD' ? '' : text, { 'Cache-Control': 'public, max-age=3600' })
  }
  if (url.pathname !== '/mcp') return textResponse(404, 'Not found. The MCP endpoint is /mcp.\n')

  const origin = request.headers.get('origin')
  let corsOrigin: string | undefined
  if (origin !== null && origin !== '') {
    if (!originAllowed(origin, config.allowedOrigins)) return rpcError(403, 'Forbidden: origin not allowed.')
    corsOrigin = origin
  }

  if (method === 'OPTIONS') return corsPreflight(request, corsOrigin)
  if (method !== 'POST') {
    // Stateless: no session stream to open (GET) and no session to end (DELETE).
    return finish(rpcError(405, 'Method not allowed. This server is stateless: send JSON-RPC with POST.', { Allow: 'POST, OPTIONS' }), corsOrigin)
  }
  const length = Number(request.headers.get('content-length') ?? '0')
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
    return finish(rpcError(413, `Request body too large (limit ${MAX_BODY_BYTES} bytes).`), corsOrigin)
  }
  if (!isJsonContentType(request.headers.get('content-type'))) {
    return finish(rpcError(415, 'Unsupported Media Type: Content-Type must be application/json.'), corsOrigin)
  }

  const key = keyFromHeaders(request.headers.get('authorization'), request.headers.get('x-api-key'))
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  const keyId = key.status === 'ok' ? (await sha256Hex(`fas-mcp-rl\n${key.key}`)).slice(0, 32) : undefined
  const pay = limiterFor(config, ip, keyId)
  const verdict = await pay()
  if (verdict !== 'ok') {
    const message =
      verdict === 'key'
        ? 'Too many requests for this key. Wait a minute and try again.'
        : key.status === 'ok'
          ? 'Too many requests from this address. Wait a minute and try again.'
          : 'Too many requests without an API key from this address. Wait a minute, or add your key: https://faslocalize.com/developers'
    return finish(rpcError(429, message, { 'Retry-After': String(RETRY_AFTER_SECONDS) }), corsOrigin)
  }
  // The token just paid covers one upstream call; every further one (batches, retries, cache misses) pays its own.
  const upstream = meteredFetch({ charge: async () => (await pay()) === 'ok', publicLimiter: config.publicLimiter })

  try {
    const legacy = await isLegacyRequest(request, undefined, { maxRequestBodySize: MAX_BODY_BYTES })
    const response = legacy
      ? await serveLegacy(request, config.apiUrl, key, upstream, ctx)
      : await modernHandler(config.apiUrl).fetch(request, { authInfo: authInfoFor(key, upstream) })
    return finish(response, corsOrigin)
  } catch (err) {
    console.error(JSON.stringify({ evt: 'mcp_error', error: safeText(err instanceof Error ? err.message : err, 300) }))
    return finish(rpcError(500, 'Internal error.', {}, -32603), corsOrigin)
  }
}

export default {
  fetch(request: Request, env: Env, ctx: WorkerContext): Promise<Response> {
    return handle(request, env, ctx)
  },
}
