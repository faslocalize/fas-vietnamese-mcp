// Calls from this Worker to the FAS API.
//
// Every MCP user shares the Worker's outgoing address, so the API sees all keyless calls from the Worker as one caller.
// Two things keep one caller from using up that shared allowance (and from flooding the API through the Worker):
//
//   - Public routes (/v1/languages, /v1/targets, /v1/rules) are answered from a short-lived cache in the isolate.
//     Identical calls within one request (a JSON-RPC batch) share one upstream request, a fresh copy is reused by
//     every request for FRESH_MS, and a stale copy (up to STALE_MS) is served when the API refuses or fails. Only
//     plain data is shared between requests: a Worker may not hand one request's I/O (or a promise that waits on it)
//     to another.
//   - Each HTTP request to the Worker is metered: the rate-limit token it paid on arrival covers ONE upstream call.
//     Every further upstream call made while answering it (a JSON-RPC batch, a retry, a cache miss) must pay another
//     token first; when the caller is out of tokens the call is answered with a 429 without reaching the API.
//
// The cache holds only public, keyless answers: a call that carries an Authorization header is never cached.
import type { RateLimiterLike } from './config.js'

/** The fetch signature the API client uses. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/** Routes that need no key and return the same answer to everyone. */
const PUBLIC_PATHS: ReadonlySet<string> = new Set(['/v1/languages', '/v1/targets', '/v1/rules'])

/** A cached public answer is reused without asking the API for this long. */
export const FRESH_MS = 5 * 60_000
/** A cached public answer is served for this long when the API refuses or fails. */
export const STALE_MS = 60 * 60_000
/** Distinct public URLs kept per isolate (list_rules filters make the URLs vary). */
const MAX_ENTRIES = 200
/** Longest wait for a shared public fetch (the per-call timeout of the client still applies on top). */
const SHARED_TIMEOUT_MS = 20_000
/** Response headers worth keeping in the cache. */
const KEEP_HEADERS = ['content-type', 'x-request-id', 'x-ruleset-version']

interface Snapshot {
  status: number
  headers: [string, string][]
  body: string
  at: number
}

interface Store {
  entries: Map<string, Snapshot>
}

/** Upstream calls in progress for one request, by URL. */
type Pending = Map<string, Promise<Snapshot | 'limited'>>

// One store per underlying fetch function: in a Worker that is the global fetch for the life of the isolate; tests that
// replace the global fetch get a fresh, empty cache with it.
const stores = new WeakMap<object, Store>()

function storeFor(fetchImpl: object): Store {
  let store = stores.get(fetchImpl)
  if (!store) {
    store = { entries: new Map() }
    stores.set(fetchImpl, store)
  }
  return store
}

function respond(snapshot: Snapshot): Response {
  return new Response(snapshot.body, { status: snapshot.status, headers: snapshot.headers })
}

/** The answer given instead of an upstream call the caller has no token left for. */
export function limitedResponse(): Response {
  const body = {
    error: {
      code: 'rate_limited',
      message: 'Too many requests from this address through the MCP server. Wait a minute and try again.',
      retryable: false,
    },
  }
  return new Response(JSON.stringify(body), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '60' } })
}

function remember(store: Store, url: string, snapshot: Snapshot): void {
  store.entries.delete(url)
  while (store.entries.size >= MAX_ENTRIES) {
    const oldest = store.entries.keys().next().value
    if (oldest === undefined) break
    store.entries.delete(oldest)
  }
  store.entries.set(url, snapshot)
}

export interface MeterOptions {
  /** Pays one more rate-limit token for the caller; false when the caller has none left. */
  charge: () => Promise<boolean>
  /** Optional Worker-wide limit on public calls that miss the cache (one bucket for every caller). */
  publicLimiter?: RateLimiterLike | undefined
  /** Tokens already paid for this request (default 1: the token paid on arrival). */
  prepaid?: number
}

/**
 * A fetch for one HTTP request to the Worker: public routes come from the shared cache, and every upstream call beyond
 * the prepaid ones pays a token first.
 */
export function meteredFetch(options: MeterOptions): FetchLike {
  let prepaid = options.prepaid ?? 1
  const inFlight: Pending = new Map()
  const spend = async (): Promise<boolean> => {
    if (prepaid > 0) {
      prepaid--
      return true
    }
    return options.charge()
  }
  return async (input, init) => {
    const raw = (globalThis as { fetch: (input: string, init?: RequestInit) => Promise<Response> }).fetch
    const method = (init.method ?? 'GET').toUpperCase()
    const headers = new Headers(init.headers)
    let path: string
    try {
      path = new URL(input).pathname
    } catch {
      path = ''
    }
    if (method === 'GET' && !headers.has('authorization') && !headers.has('x-api-key') && PUBLIC_PATHS.has(path)) {
      return cachedPublic(raw, input, init, spend, options.publicLimiter, inFlight)
    }
    if (!(await spend())) return limitedResponse()
    return raw.call(globalThis, input, init)
  }
}

async function cachedPublic(
  raw: (input: string, init?: RequestInit) => Promise<Response>,
  url: string,
  init: RequestInit,
  spend: () => Promise<boolean>,
  publicLimiter: RateLimiterLike | undefined,
  inFlight: Pending,
): Promise<Response> {
  const store = storeFor(raw)
  const cached = store.entries.get(url)
  if (cached && Date.now() - cached.at < FRESH_MS) return respond(cached)

  let pending = inFlight.get(url)
  if (!pending) {
    pending = (async (): Promise<Snapshot | 'limited'> => {
      if (!(await spend())) return 'limited'
      if (publicLimiter) {
        try {
          if (!(await publicLimiter.limit({ key: 'public-upstream' })).success) return 'limited'
        } catch {
          // A limiter that fails lets the call through, like the per-caller limiters.
        }
      }
      // Shared by every call of this request waiting on this URL, so no single call's abort signal may cancel it.
      const { signal: _ignored, ...shared } = init
      const res = await raw.call(globalThis, url, { ...shared, signal: AbortSignal.timeout(SHARED_TIMEOUT_MS) })
      const body = await res.text()
      const kept: [string, string][] = []
      for (const name of [...KEEP_HEADERS, 'retry-after']) {
        const value = res.headers.get(name)
        if (value !== null) kept.push([name, value])
      }
      const snapshot: Snapshot = { status: res.status, headers: kept, body, at: Date.now() }
      if (res.status === 200) remember(store, url, snapshot)
      return snapshot
    })()
    inFlight.set(url, pending)
    const clear = () => {
      if (inFlight.get(url) === pending) inFlight.delete(url)
    }
    pending.then(clear, clear)
  }

  const stale = cached && Date.now() - cached.at < STALE_MS ? cached : undefined
  let result: Snapshot | 'limited'
  try {
    result = await pending
  } catch (err) {
    if (stale) return respond(stale)
    throw err
  }
  if (result === 'limited') return stale ? respond(stale) : limitedResponse()
  if (result.status !== 200 && stale) return respond(stale)
  return respond(result)
}
