// Settings from wrangler.jsonc (see README.md). Everything is checked here once per isolate; a bad setting makes the
// Worker answer 503 instead of running with a guess.

/** A Workers rate-limit binding (`ratelimits` in wrangler.jsonc). Declared here so the folder needs no type package. */
export interface RateLimiterLike {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

/** Bindings and variables. */
export interface Env {
  /** FAS API base URL: https://api.faslocalize.com or the dev API (nothing else is accepted). */
  FAS_API_URL?: string
  /** Hostnames this Worker answers on, comma-separated (DNS-rebinding protection). */
  ALLOWED_HOSTS?: string
  /** Browser origins (hostnames) allowed to call /mcp, comma-separated. Requests without an Origin are always allowed. */
  ALLOWED_ORIGINS?: string
  /**
   * Per-IP limit for EVERY request, with or without a key (the name is historical). Each upstream FAS API call beyond
   * the first of a request pays one more token.
   */
  RL_ANON?: RateLimiterLike
  /** Per-key limit, on top of the per-IP limit, for requests that carry a key. */
  RL_KEY?: RateLimiterLike
  /** Worker-wide limit on public (keyless) calls that miss the Worker's cache and reach the FAS API. */
  RL_PUBLIC?: RateLimiterLike
}

/**
 * The only API this Worker may talk to. Keys go nowhere else. Every environment in wrangler.jsonc uses production, so
 * the dev API is not on the list (one key destination fewer, and its host name stays out of the deployed code).
 */
export const ALLOWED_API_URLS: readonly string[] = Object.freeze(['https://api.faslocalize.com'])

export interface Config {
  apiUrl: string
  allowedHosts: ReadonlySet<string>
  allowedOrigins: ReadonlySet<string>
  anonLimiter?: RateLimiterLike
  keyLimiter?: RateLimiterLike
  publicLimiter?: RateLimiterLike
}

export type ConfigResult = { ok: true; config: Config } | { ok: false; problem: string }

const HOSTNAME = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/

function hostList(value: string | undefined, name: string): Set<string> | string {
  const out = new Set<string>()
  for (const part of (value ?? '').split(',')) {
    const host = part.trim().toLowerCase()
    if (host === '') continue
    if (!HOSTNAME.test(host)) return `${name} holds an entry that is not a hostname`
    out.add(host)
  }
  return out
}

function isLimiter(value: unknown): value is RateLimiterLike {
  return typeof (value as Partial<RateLimiterLike> | null | undefined)?.limit === 'function'
}

export function loadConfig(env: Env): ConfigResult {
  const apiUrl = (env.FAS_API_URL ?? 'https://api.faslocalize.com').trim().replace(/\/+$/, '')
  if (!ALLOWED_API_URLS.includes(apiUrl)) return { ok: false, problem: 'FAS_API_URL is not an allowed API address' }
  const allowedHosts = hostList(env.ALLOWED_HOSTS, 'ALLOWED_HOSTS')
  if (typeof allowedHosts === 'string') return { ok: false, problem: allowedHosts }
  if (allowedHosts.size === 0) return { ok: false, problem: 'ALLOWED_HOSTS is empty' }
  const allowedOrigins = hostList(env.ALLOWED_ORIGINS, 'ALLOWED_ORIGINS')
  if (typeof allowedOrigins === 'string') return { ok: false, problem: allowedOrigins }
  if (env.RL_ANON !== undefined && !isLimiter(env.RL_ANON)) return { ok: false, problem: 'RL_ANON is not a rate-limit binding' }
  if (env.RL_KEY !== undefined && !isLimiter(env.RL_KEY)) return { ok: false, problem: 'RL_KEY is not a rate-limit binding' }
  if (env.RL_PUBLIC !== undefined && !isLimiter(env.RL_PUBLIC)) return { ok: false, problem: 'RL_PUBLIC is not a rate-limit binding' }
  return {
    ok: true,
    config: {
      apiUrl,
      allowedHosts,
      allowedOrigins,
      ...(env.RL_ANON ? { anonLimiter: env.RL_ANON } : {}),
      ...(env.RL_KEY ? { keyLimiter: env.RL_KEY } : {}),
      ...(env.RL_PUBLIC ? { publicLimiter: env.RL_PUBLIC } : {}),
    },
  }
}
