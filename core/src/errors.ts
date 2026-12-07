// Tool errors. Every failure reaches the MCP client as a tool result with `isError: true` (never as an HTTP 401 or a
// protocol error), carrying the API's message and request id and never the key.
import type { CallToolResult } from '@modelcontextprotocol/server'
import { isFasApiError, redactSecrets } from '../../../packages/client/src/index.js'
import { DOCS_URL, SIGNUP_URL } from './version.js'

/** How the server gets its key: a request header (remote) or the FAS_API_KEY environment variable (stdio). */
export type KeySource = 'header' | 'env'

/** Strips control, bidi and invisible characters and anything shaped like a key, then caps the length. */
export function safeText(value: unknown, max = 500): string {
  let text: string
  try {
    text = typeof value === 'string' ? value : String(value)
  } catch {
    text = '[unprintable]'
  }
  text = redactSecrets(text).replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029\p{Cf}]/gu, '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** A tool error result: one text block. */
export function toolError(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/** The tool needs a key and the request carried none, or one that is not in the documented format. */
export function keyRequired(status: 'missing' | 'malformed', source: KeySource): CallToolResult {
  const how =
    source === 'header'
      ? 'Send it in the Authorization header as "Bearer vl_live_..." (or "Bearer vl_test_...").'
      : 'Set the FAS_API_KEY environment variable in your MCP client configuration to your key (vl_live_... or vl_test_...).'
  const what =
    status === 'missing'
      ? 'This tool needs a FAS API key.'
      : 'The FAS API key that was sent is not valid: a key is vl_live_ or vl_test_ followed by 32 characters.'
  return toolError(
    `${what} ${how} The Free plan includes audits; get a key at ${SIGNUP_URL} (docs: ${DOCS_URL}). ` +
      'list_languages, list_targets and list_rules work without a key.',
  )
}

/** Extra advice for API error codes a person can act on. */
function hintFor(code: string, retryAfter: number | undefined): string | undefined {
  switch (code) {
    case 'unauthorized':
      return `Check that the API key is correct and active (${DOCS_URL}).`
    case 'forbidden_scope':
      return `Your plan does not include this operation. The Free plan includes audits only; see ${DOCS_URL} for plans.`
    case 'quota_exceeded':
      return `The account's monthly quota or spend cap is reached; get_usage shows the usage. Plans and top-ups: ${DOCS_URL}.`
    case 'language_not_enabled':
      return 'This target language is in beta and is not enabled for your key; list_targets shows the targets.'
    case 'rate_limited':
      return retryAfter !== undefined ? `Too many requests: try again in ${retryAfter} s.` : 'Too many requests: try again shortly.'
    case 'payload_too_large':
      return 'Send fewer or shorter segments, or use create_translation_job for large documents.'
    default:
      return undefined
  }
}

/**
 * API text in the words of this server. The API's messages can name internals that MCP clients have no use for (the
 * engine's own name, or `llm`, the API option behind modelChecks): those are rewritten before any text reaches a
 * client or a model's context.
 */
export function apiText(value: unknown, max = 500): string {
  return safeText(
    safeText(value, 4000)
      .replace(/\bvi[-_ ]?localize(?:[-_][a-z0-9]+)*\b/gi, 'the FAS Vietnamese API')
      .replace(/\b(?:options\.)?llm\b/gi, 'modelChecks'),
    max,
  )
}

export interface ErrorResultOptions {
  /** The call carried no key (a public tool): a rate limit is then the API's limit for keyless calls, not a key's. */
  keyless?: boolean
}

/**
 * A tool error result for any failure of a tool handler. API errors keep their code and request id (show the request id
 * when you contact support) and their message in this server's words (see apiText); other failures get a generic
 * message. Every text is redacted.
 */
export function errorResult(err: unknown, options: ErrorResultOptions = {}): CallToolResult {
  if (isFasApiError(err)) {
    const code = safeText(err.code, 60)
    const message =
      options.keyless && code === 'rate_limited' && /\bkey\b/i.test(String(err.message))
        ? "Too many keyless requests reached the FAS API's public routes. Try again in a minute."
        : apiText(err.message)
    const lines = [`FAS API error: ${message}`, `Code: ${code}${err.status ? ` (HTTP ${err.status})` : ''}`]
    if (err.requestId) lines.push(`Request id: ${safeText(err.requestId, 200)}`)
    const field = err.details?.field
    if (typeof field === 'string' && field !== '') lines.push(`Field: ${apiText(field, 200)}`)
    const hint = hintFor(code, err.retryAfter)
    if (hint) lines.push(hint)
    else if (err.retryable) lines.push('This may work if you try again later.')
    return toolError(lines.join('\n'))
  }
  if (err instanceof InputError) return toolError(err.message)
  return toolError('The tool failed unexpectedly while calling the FAS API. Try again; if it keeps failing, contact business@faslocalize.com.')
}

/** A problem with the tool arguments found by the handler (beyond what the input schema checks). */
export class InputError extends Error {
  constructor(message: string) {
    super(safeText(message, 1000))
    this.name = 'InputError'
  }
}
