// The FAS tool set, defined once for the remote and the stdio server. Every tool calls only the FAS API, through the
// shared API client, with the caller's own key; public tools need no key.
import type { CallToolResult, McpServer, ServerContext, ToolAnnotations } from '@modelcontextprotocol/server'
import type {
  AuditRequest,
  FasClient,
  JobsRequest,
  ResponseMeta,
  ScoreBatchRequest,
  TranslateRequest,
} from '../../../packages/client/src/index.js'
import { InputError, type KeySource, apiText, errorResult, keyRequired, safeText } from './errors.js'
import type { KeyState } from './key.js'
import * as s from './schemas.js'
import {
  auditSummaryOf,
  compact,
  shapeAudit,
  shapeJob,
  shapeLanguages,
  shapeRules,
  shapeScoreResults,
  shapeTargets,
  shapeTmQuery,
  shapeTranslateSegments,
  shapeUsage,
} from './shape.js'

/** What the tools need: a client for the public routes and, when the caller sent a valid key, one with the key. */
export interface ToolContext {
  publicClient: FasClient
  key: KeyState
  /** The client that carries the caller's key; undefined unless key.status is ok. */
  keyedClient: FasClient | undefined
  keySource: KeySource
}

/** The tool names, in the order tools/list returns them. */
export const CORE_TOOL_NAMES = Object.freeze([
  'list_languages',
  'list_targets',
  'list_rules',
  'audit_translation',
  'score_translation',
  'translate_to_vietnamese',
  'create_translation_job',
  'get_translation_job',
  'cancel_translation_job',
  'tm_query',
  'get_usage',
] as const)

/** Tools that work without a key. */
export const PUBLIC_TOOL_NAMES = Object.freeze(['list_languages', 'list_targets', 'list_rules'] as const)

const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }

/** A successful result: the structured content plus its JSON text, as the MCP spec recommends. */
export function okResult(structured: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured }
}

/** Per-call options for the API client: cancellation from the MCP request, and the answer's metadata. */
function callOptions(ctx: ServerContext, meta: { value?: ResponseMeta }) {
  return { signal: ctx.mcpReq.signal, onResponse: (m: ResponseMeta) => (meta.value = m) }
}

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * An Idempotency-Key derived from the caller's key and the request body, so a client that re-sends an identical
 * request (after a dropped connection, say) gets the stored answer instead of being billed twice. Mixing in the key
 * keeps two accounts that send the same text apart.
 */
export async function deriveIdempotencyKey(prefix: string, apiKey: string, body: unknown): Promise<string> {
  const data = new TextEncoder().encode(`${apiKey}\n${JSON.stringify(body)}`)
  return `${prefix}-${hex(await crypto.subtle.digest('SHA-256', data)).slice(0, 48)}`
}

function uniqueIds(ids: readonly (string | undefined)[]): string[] {
  const out = ids.map((id, i) => id ?? String(i + 1))
  const seen = new Set<string>()
  for (const id of out) {
    if (seen.has(id)) throw new InputError(`Segment ids must be unique; "${safeText(id, 100)}" appears more than once.`)
    seen.add(id)
  }
  return out
}

/** Optional fields that are only sent when given. */
function extras(input: { glossary?: unknown; style?: unknown; profiles?: unknown }) {
  return compact({ glossary: input.glossary, style: input.style, profiles: input.profiles }) as Pick<TranslateRequest, 'glossary' | 'style' | 'profiles'>
}

export function registerCoreTools(server: McpServer, tc: ToolContext): void {
  /** Runs a keyed tool: a missing or malformed key becomes a tool error that says how to send one. */
  const keyed =
    <I>(run: (client: FasClient, input: I, ctx: ServerContext) => Promise<CallToolResult>) =>
    async (input: I, ctx: ServerContext): Promise<CallToolResult> => {
      if (tc.key.status !== 'ok' || tc.keyedClient === undefined) return keyRequired(tc.key.status === 'ok' ? 'missing' : tc.key.status, tc.keySource)
      try {
        return await run(tc.keyedClient, input, ctx)
      } catch (err) {
        return errorResult(err)
      }
    }
  const open =
    <I>(run: (client: FasClient, input: I, ctx: ServerContext) => Promise<CallToolResult>) =>
    async (input: I, ctx: ServerContext): Promise<CallToolResult> => {
      try {
        return await run(tc.publicClient, input, ctx)
      } catch (err) {
        return errorResult(err, { keyless: true })
      }
    }

  server.registerTool(
    'list_languages',
    {
      title: 'List source languages',
      description: 'List the source languages the FAS Vietnamese API translates and audits from. No API key needed.',
      inputSchema: s.emptyInput,
      outputSchema: s.languagesOutput,
      annotations: READ_ONLY,
    },
    open(async (client, _input: Record<string, never>, ctx) => okResult(shapeLanguages(await client.languages({ signal: ctx.mcpReq.signal })))),
  )

  server.registerTool(
    'list_targets',
    {
      title: 'List target languages',
      description:
        'List the target languages. Vietnamese is generally available; the other targets are in beta and only work for API keys ' +
        'enabled for them. Each target lists the source languages it accepts. No API key needed.',
      inputSchema: s.emptyInput,
      outputSchema: s.targetsOutput,
      annotations: READ_ONLY,
    },
    open(async (client, _input: Record<string, never>, ctx) => okResult(shapeTargets(await client.targets({ signal: ctx.mcpReq.signal })))),
  )

  server.registerTool(
    'list_rules',
    {
      title: 'Browse the rule catalogue',
      description:
        'Browse the public catalogue of Vietnamese standards rules and checks that audits apply, with their citations. Filter by ' +
        'layer, profile, pack, bucket, detection method or severity, or look up the rule ids found in audit results. Results are ' +
        'paged (limit, offset). No API key needed.',
      inputSchema: s.listRulesInput,
      outputSchema: s.rulesOutput,
      annotations: READ_ONLY,
    },
    open(async (client, input: s.ListRulesInput, ctx) => {
      const resp = await client.rules({
        signal: ctx.mcpReq.signal,
        layer: input.layer as never,
        profile: input.profile as never,
        pack: input.pack,
        bucket: input.bucket,
        detection: input.detection,
        severity: input.severity as never,
      })
      return okResult(shapeRules(resp, input))
    }),
  )

  server.registerTool(
    'audit_translation',
    {
      title: 'Audit translations into Vietnamese',
      description:
        'Check existing translations into Vietnamese against the FAS rule set: diacritics and spelling, placeholders and markup, ' +
        'numbers and dates, terminology, punctuation, capitalisation, length and consistency. Returns a verdict and the issues of ' +
        'each segment with rule ids, severity, the text found and a suggestion. Works on every plan, including Free; usage counts ' +
        'source plus target characters. Up to 200 segments per call.',
      inputSchema: s.auditInput,
      outputSchema: s.auditOutput,
      annotations: READ_ONLY,
    },
    keyed(async (client, input: s.AuditInput, ctx) => {
      const ids = uniqueIds(input.segments.map((seg) => seg.id))
      const body: AuditRequest = {
        sourceLang: input.sourceLang,
        targetLang: input.targetLang,
        segments: input.segments.map((seg, i) => compact({ id: ids[i] as string, source: seg.source, target: seg.target, context: seg.context as never })),
        ...extras(input),
        options: compact({
          layers: input.layers as never,
          maxIssuesPerSegment: input.maxIssuesPerSegment,
          llm: input.modelChecks ? true : undefined,
        }),
      }
      const meta: { value?: ResponseMeta } = {}
      const report = await client.audit(body, callOptions(ctx, meta))
      return okResult(shapeAudit(report, input.maxIssuesPerSegment, meta.value?.requestId))
    }),
  )

  server.registerTool(
    'score_translation',
    {
      title: 'Score translations',
      description:
        'Score translations into Vietnamese: a calibrated confidence from 0 to 1 and a review lane per item (AUTO: publish, QUICK: ' +
        'quick review, MUST: full review), with the reasons and any failed checks. Needs a plan that includes scoring. Up to 20 items per call.',
      inputSchema: s.scoreInput,
      outputSchema: s.scoreOutput,
      annotations: READ_ONLY,
    },
    keyed(async (client, input: s.ScoreInput, ctx) => {
      const ids = uniqueIds(input.items.map((item) => item.id))
      const body: ScoreBatchRequest = {
        sourceLang: input.sourceLang,
        targetLang: input.targetLang,
        items: input.items.map((item, i) => ({
          segment: compact({ id: ids[i] as string, source: item.source, target: item.target, context: item.context as never }),
        })),
        ...compact({ glossary: input.glossary, style: input.style as never }),
      }
      const meta: { value?: ResponseMeta } = {}
      const resp = await client.score(body, callOptions(ctx, meta))
      const results = 'results' in resp && Array.isArray(resp.results) ? resp.results : [resp as never]
      return okResult(compact({ results: shapeScoreResults(results, ids), requestId: meta.value?.requestId }))
    }),
  )

  server.registerTool(
    'translate_to_vietnamese',
    {
      title: 'Translate into Vietnamese',
      description:
        'Translate up to 20 texts into Vietnamese in one call (at most 30,000 source characters), with an optional glossary, ' +
        'style settings and translation memory; every translation is checked by the rule set and flagged when it needs a human ' +
        'reviewer. Needs a paid plan. An identical request repeated within 24 hours returns the stored answer and is not billed ' +
        'again. For larger documents use create_translation_job.',
      inputSchema: s.translateInput,
      outputSchema: s.translateOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    keyed(async (client, input: s.TranslateInput, ctx) => {
      const ids = uniqueIds(input.segments.map((seg) => seg.id))
      const body: TranslateRequest = {
        sourceLang: input.sourceLang,
        targetLang: 'vi',
        segments: input.segments.map((seg, i) => compact({ id: ids[i] as string, source: seg.source, context: seg.context as never })),
        ...extras(input),
        options: compact({ guide: input.guide }),
        tm: { use: input.useTranslationMemory },
      }
      const idempotencyKey = input.idempotencyKey ?? (await deriveIdempotencyKey('mcp-tr', tc.key.status === 'ok' ? tc.key.key : '', body))
      const meta: { value?: ResponseMeta } = {}
      const resp = await client.translate(body, { ...callOptions(ctx, meta), idempotencyKey })
      const segments = shapeTranslateSegments(resp)
      const stats = typeof resp.stats === 'object' && resp.stats !== null ? resp.stats : {}
      return okResult(
        compact({
          segments,
          stats: compact({
            billedChars: Number.isSafeInteger(stats.billedChars) ? stats.billedChars : undefined,
            tmReused: Number.isSafeInteger(stats.tmReused) ? stats.tmReused : undefined,
            failed: Number.isSafeInteger(stats.failed) ? stats.failed : undefined,
          }),
          audit: auditSummaryOf(resp),
          replayed: meta.value?.idempotentReplayed === true,
          warning: meta.value?.warning ? apiText(meta.value.warning, 500) : undefined,
          requestId: meta.value?.requestId,
        }),
      )
    }),
  )

  server.registerTool(
    'create_translation_job',
    {
      title: 'Start a translation job',
      description:
        'Start an asynchronous translation job for up to 500 texts. Returns a job id at once; poll get_translation_job for progress ' +
        'and the translations. Source characters are charged when the job is created; a job that is cancelled or fails gives back ' +
        'the characters it did not translate. Needs a paid plan. An identical request repeated within 24 hours returns the same job.',
      inputSchema: s.createJobInput,
      outputSchema: s.jobOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    keyed(async (client, input: s.CreateJobInput, ctx) => {
      const ids = uniqueIds(input.segments.map((seg) => seg.id))
      const body: JobsRequest = {
        sourceLang: input.sourceLang,
        targetLang: input.targetLang,
        segments: input.segments.map((seg, i) => compact({ id: ids[i] as string, source: seg.source, context: seg.context as never })),
        ...extras(input),
        options: compact({ guide: input.guide }),
        tm: { use: input.useTranslationMemory },
      }
      const idempotencyKey = input.idempotencyKey ?? (await deriveIdempotencyKey('mcp-job', tc.key.status === 'ok' ? tc.key.key : '', body))
      const meta: { value?: ResponseMeta } = {}
      const job = await client.createJob(body as TranslateRequest & { targetLangs?: undefined }, { ...callOptions(ctx, meta), idempotencyKey })
      return okResult(
        shapeJob(job, undefined, { requestId: meta.value?.requestId, replayed: meta.value?.idempotentReplayed === true, retryAfter: meta.value?.retryAfter }),
      )
    }),
  )

  server.registerTool(
    'get_translation_job',
    {
      title: 'Get a translation job',
      description:
        'Get the status and progress of a translation job and, once it has finished parts, a page of its translated segments ' +
        '(offset, limit). pollAfterSeconds says when to look again while the job runs.',
      inputSchema: s.getJobInput,
      outputSchema: s.jobOutput,
      annotations: READ_ONLY,
    },
    keyed(async (client, input: s.GetJobInput, ctx) => {
      const meta: { value?: ResponseMeta } = {}
      const job = await client.getJob(input.jobId, { ...callOptions(ctx, meta), result: input.includeResult })
      const page = input.includeResult ? { offset: input.offset, limit: input.limit } : undefined
      return okResult(shapeJob(job, page, { requestId: meta.value?.requestId, retryAfter: meta.value?.retryAfter }))
    }),
  )

  server.registerTool(
    'cancel_translation_job',
    {
      title: 'Cancel a translation job',
      description:
        'Cancel a translation job. Segments already translated are kept (get_translation_job returns them) and the characters of ' +
        'the rest are given back. Cancelling a job that has already ended changes nothing.',
      inputSchema: s.cancelJobInput,
      outputSchema: s.jobOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    keyed(async (client, input: { jobId: string }, ctx) => {
      const meta: { value?: ResponseMeta } = {}
      const job = await client.cancelJob(input.jobId, callOptions(ctx, meta))
      return okResult(shapeJob(job, undefined, { requestId: meta.value?.requestId }))
    }),
  )

  server.registerTool(
    'tm_query',
    {
      title: 'Search the translation memory',
      description:
        "Look up source texts in your account's translation memory and return the best matches (score 50 to 100, where 100 is " +
        'the same source) with their stored translations. Up to 50 texts per call.',
      inputSchema: s.tmQueryInput,
      outputSchema: s.tmQueryOutput,
      annotations: READ_ONLY,
    },
    keyed(async (client, input: s.TmQueryInput, ctx) => {
      const meta: { value?: ResponseMeta } = {}
      const resp = await client.tmQuery(
        { sourceLang: input.sourceLang, targetLang: input.targetLang, texts: input.texts, minMatch: input.minMatch, limit: input.limit },
        callOptions(ctx, meta),
      )
      return okResult(shapeTmQuery(resp, input.texts, meta.value?.requestId))
    }),
  )

  server.registerTool(
    'get_usage',
    {
      title: 'Show usage',
      description: "Show your plan, this month's usage (or another month's), the characters left and when the quota resets.",
      inputSchema: s.usageInput,
      outputSchema: s.usageOutput,
      annotations: READ_ONLY,
    },
    keyed(async (client, input: s.UsageInput, ctx) => {
      const meta: { value?: ResponseMeta } = {}
      const resp = await client.usage({ ...callOptions(ctx, meta), period: input.period })
      return okResult(shapeUsage(resp, meta.value?.requestId))
    }),
  )
}
