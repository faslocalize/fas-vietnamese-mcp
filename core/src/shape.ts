// Curating API answers into the tools' structured content. Only documented, useful fields are copied, each after a
// type check (an unexpected value is left out rather than failing the output schema), so the results stay small for
// the model's context and carry no engine diagnostics. Text from the API is data; it is returned as-is in JSON.
import type {
  AuditReport,
  Issue,
  Job,
  Language,
  Rule,
  RulesResponse,
  ScoreResult,
  Target,
  TMQueryResponse,
  TranslatedSegment,
  TranslateResult,
  UsageResponse,
} from '../../../packages/client/src/index.js'
import type {
  AuditOutput,
  AuditSummaryOutput,
  IssueOutput,
  JobOutput,
  ListRulesInput,
  TranslatedSegmentOutput,
} from './schemas.js'
import { apiText, safeText } from './errors.js'

/* ------------------------------------------------------------------ type-checked readers */

type Obj = Record<string, unknown>

export const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v)
export const str = (v: unknown, max = 20_000): string | undefined => (typeof v === 'string' ? (v.length > max ? `${v.slice(0, max)}…` : v) : undefined)
export const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
export const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined)
export const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined)
/** API free text (messages, warnings, reasons) through the same hygiene as API error messages (see apiText). */
const apiStr = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? apiText(v, max) : undefined)
const safeStr = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? safeText(v, max) : undefined)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const strings = (v: unknown, max = 500): string[] => arr(v).flatMap((x) => (typeof x === 'string' ? [str(x, 500) as string] : [])).slice(0, max)

/** Copies the defined values only (so optional fields are absent rather than undefined). */
export function compact<T extends Obj>(o: T): T {
  const out: Obj = {}
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v
  return out as T
}

function numberRecord(v: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!isObj(v)) return out
  let n = 0
  for (const [k, x] of Object.entries(v)) {
    if (++n > 50) break
    const value = num(x)
    if (value !== undefined && k !== '__proto__') out[k] = value
  }
  return out
}

/* ------------------------------------------------------------------ public routes */

export function shapeLanguages(list: Language[]) {
  const languages = arr(list)
    .filter(isObj)
    .flatMap((l) => {
      const code = str(l.code, 50)
      const name = str(l.name, 200)
      if (!code || !name) return []
      return [compact({ code, name, nameVi: str(l.nameVi, 200), targets: strings(l.targets, 50) })]
    })
  return { count: languages.length, languages }
}

/** Targets without billing multipliers: pricing is on the website, and beta targets are never priced here. */
export function shapeTargets(list: Target[]) {
  const targets = arr(list)
    .filter(isObj)
    .flatMap((t) => {
      const code = str(t.code, 50)
      const name = str(t.name, 200)
      if (!code || !name) return []
      return [
        compact({
          code,
          name,
          nativeName: str(t.nativeName, 200),
          access: str(t.access, 20) ?? 'public',
          tier: str(t.tier, 5),
          calibrated: bool(t.calibrated),
          sources: strings(t.sources, 100),
        }),
      ]
    })
  return { count: targets.length, targets }
}

function citations(v: unknown, max: number) {
  return arr(v)
    .filter(isObj)
    .slice(0, max)
    .map((c) => compact({ title: str(c.title, 300), article: str(c.article, 200), url: str(c.url, 500) }))
}

export function shapeRules(resp: RulesResponse, input: ListRulesInput) {
  let rules = arr(resp.rules).filter(isObj) as unknown as Rule[]
  if (input.ruleIds) {
    const wanted = new Set(input.ruleIds.map((id) => id.toLowerCase()))
    rules = rules.filter((r) => {
      if (typeof r.id === 'string' && wanted.has(r.id.toLowerCase())) return true
      return strings(r.aliases, 20).some((a) => wanted.has(a.toLowerCase()))
    })
  }
  const total = rules.length
  const page = rules.slice(input.offset, input.offset + input.limit)
  const full = input.detail === 'full'
  const shaped = page.flatMap((r) => {
    const id = str(r.id, 100)
    if (!id) return []
    return [
      compact({
        id,
        layer: str(r.layer, 10),
        severity: str(r.severity, 20),
        bucket: str(r.bucket, 40),
        detection: str(r.detection, 40),
        title: str(r.title, 500),
        profile: str(r.profile, 60),
        pack: str(r.pack, 60),
        citations: citations(r.citations, full ? 10 : 2),
        description: full ? str(r.description, 4000) : undefined,
        tags: full ? strings(r.tags, 30) : undefined,
        examples: full ? arr(r.examples).filter(isObj).slice(0, 10).map((e) => plainRecord(e)) : undefined,
      }),
    ]
  })
  const next = input.offset + page.length
  return compact({
    rulesetVersion: str(resp.rulesetVersion, 50),
    total,
    offset: input.offset,
    returned: shaped.length,
    nextOffset: next < total ? next : undefined,
    rules: shaped,
  })
}

/** A small plain copy of a JSON object with string, number and boolean values only. */
function plainRecord(o: Obj): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  let n = 0
  for (const [k, v] of Object.entries(o)) {
    if (++n > 20 || k === '__proto__') break
    if (typeof v === 'string') out[k] = str(v, 1000)
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v
  }
  return out
}

/* ------------------------------------------------------------------ audit */

export function shapeIssue(i: Issue): IssueOutput | undefined {
  if (!isObj(i)) return undefined
  const ruleId = str(i.ruleId, 100)
  const message = str(i.message, 2000)
  if (!ruleId || message === undefined) return undefined
  const span = isObj(i.span) && int(i.span.start) !== undefined && int(i.span.end) !== undefined
    ? { start: int(i.span.start) as number, end: int(i.span.end) as number }
    : undefined
  const first = arr(i.citations).find(isObj)
  const citation = first ? [str(first.title, 300), str(first.article, 200)].filter(Boolean).join(', ') || undefined : undefined
  return compact({
    ruleId,
    severity: str(i.severity, 20) ?? 'info',
    layer: str(i.layer, 10),
    message,
    messageVi: str(i.messageVi, 2000),
    found: str(i.found, 2000),
    expected: str(i.expected, 2000),
    suggestion: str(i.suggestion, 2000),
    span,
    autoFixable: bool(i.autoFixable),
    confidence: num(i.confidence),
    citation,
  })
}

export function shapeAuditSummary(report: AuditReport | undefined, segmentCount: number, issueCount: number): AuditSummaryOutput {
  const s = isObj(report?.summary) ? (report?.summary as Obj) : {}
  return compact({
    segments: int(s.segments) ?? segmentCount,
    issues: int(s.issues) ?? issueCount,
    bySeverity: numberRecord(s.bySeverity),
    mqmScore: num(s.mqmScore),
    passRate: num(s.passRate),
  })
}

/** Total issues returned at most, so one audit cannot flood the model's context. */
const MAX_ISSUES_TOTAL = 1000

export function shapeAudit(report: AuditReport, maxIssuesPerSegment: number, requestId?: string): AuditOutput {
  let truncated = false
  let budget = MAX_ISSUES_TOTAL
  let issueCount = 0
  const segments = arr(report.segments)
    .filter(isObj)
    .map((seg, index) => {
      const all = arr(seg.issues).map((i) => shapeIssue(i as Issue)).filter((i): i is IssueOutput => i !== undefined)
      issueCount += all.length
      const keep = Math.min(all.length, maxIssuesPerSegment, budget)
      if (keep < all.length) truncated = true
      budget -= keep
      return compact({
        id: str(seg.segmentId, 300) ?? String(index),
        verdict: str(seg.verdict, 20),
        score: num(seg.score),
        issueCount: all.length,
        issues: all.slice(0, keep),
      })
    })
  const batchAll: (IssueOutput & { segmentId?: string })[] = []
  for (const i of arr(report.batch)) {
    const shaped = shapeIssue(i as Issue)
    if (shaped && isObj(i)) batchAll.push(compact({ ...shaped, segmentId: str(i.segmentId, 300) }))
  }
  const keepBatch = Math.min(batchAll.length, Math.max(budget, 0), 200)
  if (keepBatch < batchAll.length) truncated = true
  return compact({
    rulesetVersion: str(report.rulesetVersion, 50),
    summary: shapeAuditSummary(report, segments.length, issueCount + batchAll.length),
    segments,
    crossSegmentIssues: batchAll.slice(0, keepBatch),
    truncated,
    requestId,
  })
}

/* ------------------------------------------------------------------ score */

export function shapeScoreResults(results: ScoreResult[], ids: string[]) {
  return arr(results)
    .filter(isObj)
    .map((r, index) => {
      const failedChecks = arr(r.prefilters)
        .filter(isObj)
        .filter((p) => p.passed === false)
        .slice(0, 20)
        .map((p) => compact({ code: str(p.code, 100) ?? 'check', hard: bool(p.hard), detail: str(p.detail, 500) }))
      return {
        id: str(r.segmentId, 300) ?? ids[index] ?? String(index),
        confidence: num(r.confidence) ?? 0,
        triage: str(r.triage, 20) ?? 'MUST',
        reasons: strings(r.reasons, 20),
        failedChecks,
      }
    })
}

/* ------------------------------------------------------------------ translate and jobs */

export function shapeTranslatedSegment(s: TranslatedSegment, index: number, includeSource: boolean): TranslatedSegmentOutput {
  const o: Obj = isObj(s) ? (s as Obj) : {}
  const meta = isObj(o.meta) ? o.meta : {}
  const score = isObj(o.score) ? o.score : undefined
  return compact({
    id: str(o.id, 300) ?? String(index),
    source: includeSource ? str(o.source) : undefined,
    target: str(o.target) ?? '',
    fromTranslationMemory: o.tier === 'tm' ? true : undefined,
    requiresHuman: meta.requiresHuman === true ? true : undefined,
    translationFailed: meta.translationFailed === true ? true : undefined,
    confidence: score ? num(score.confidence) : undefined,
    triage: score ? str(score.triage, 20) : undefined,
  })
}

function auditSummaryOf(result: TranslateResult | undefined): AuditSummaryOutput | undefined {
  const audit = result?.audit
  if (!isObj(audit)) return undefined
  const segs = arr(audit.segments).filter(isObj)
  const issues = segs.reduce((n, s) => n + arr(s.issues).length, 0) + arr(audit.batch).length
  return shapeAuditSummary(audit as AuditReport, segs.length, issues)
}

export function shapeTranslateSegments(result: TranslateResult): TranslatedSegmentOutput[] {
  return arr(result.segments).map((s, i) => shapeTranslatedSegment(s as TranslatedSegment, i, false))
}

export { auditSummaryOf }

export function shapeJob(job: Job, page?: { offset: number; limit: number }, extra?: { requestId?: string; replayed?: boolean; retryAfter?: number }): JobOutput {
  const p = isObj(job.progress) ? job.progress : {}
  const blocked = isObj(job.blocked)
    ? compact({ reason: apiStr(job.blocked.reason, 40), since: str(job.blocked.since, 40), failsAt: str(job.blocked.failsAt, 40) })
    : undefined
  // A job's error and warnings are API text like an error body's message: redacted, stripped of control and bidi
  // characters, and reworded (apiText) the same way errorResult treats API errors.
  const error = isObj(job.error) ? compact({ code: safeStr(job.error.code, 60), message: apiStr(job.error.message, 2000) }) : undefined
  let result: JobOutput['result']
  if (page && isObj(job.result)) {
    const all = arr(job.result.segments)
    const slice = all.slice(page.offset, page.offset + page.limit)
    const next = page.offset + slice.length
    result = compact({
      total: all.length,
      offset: page.offset,
      returned: slice.length,
      nextOffset: next < all.length ? next : undefined,
      segments: slice.map((s, i) => shapeTranslatedSegment(s as TranslatedSegment, page.offset + i, false)),
      audit: auditSummaryOf(job.result),
    })
  }
  const terminal = job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled'
  return compact({
    jobId: str(job.jobId, 100) ?? '',
    kind: str(job.kind, 30),
    status: str(job.status, 30) ?? 'queued',
    progress: compact({ done: int(p.done), total: int(p.total), percent: num(p.percent) }),
    createdAt: str(job.createdAt, 40),
    updatedAt: str(job.updatedAt, 40),
    sourceLang: str(job.sourceLang, 40),
    targetLang: str(job.targetLang, 40),
    partial: bool(job.partial),
    refundedChars: int(job.refundedChars),
    blocked,
    error,
    warnings: Array.isArray(job.warnings) ? strings(job.warnings, 20).map((w) => apiText(w, 500)) : undefined,
    pollAfterSeconds: terminal ? undefined : Math.min(Math.max(extra?.retryAfter ?? 5, 2), 300),
    result,
    replayed: extra?.replayed,
    requestId: extra?.requestId,
  })
}

/* ------------------------------------------------------------------ translation memory and usage */

export function shapeTmQuery(resp: TMQueryResponse, texts: string[], requestId?: string) {
  const results = arr(resp.results)
    .filter(isObj)
    .map((r, index) => ({
      text: str(r.text, 5000) ?? texts[index] ?? '',
      matches: arr(r.matches)
        .filter(isObj)
        .slice(0, 10)
        .map((m) => {
          const entry = isObj(m.entry) ? m.entry : {}
          return compact({
            score: num(m.score) ?? num(m.match),
            kind: str(m.kind, 20),
            source: str(entry.source, 5000),
            target: str(entry.target, 5000),
            quality: str(entry.quality, 20),
          })
        }),
    }))
  return compact({ results, scanned: int(resp.scanned), truncated: bool(resp.truncated), requestId })
}

function counters(v: unknown) {
  if (!isObj(v)) return undefined
  return compact({ requests: num(v.requests), segments: num(v.segments), charsIn: num(v.charsIn), charsOut: num(v.charsOut) })
}

/** Usage without the tenant name and without cost figures (those are internal to the service). */
export function shapeUsage(resp: UsageResponse, requestId?: string) {
  const usage = isObj(resp.usage) ? resp.usage : undefined
  let byEndpoint: Record<string, NonNullable<ReturnType<typeof counters>>> | undefined
  if (usage && isObj(usage.byEndpoint)) {
    byEndpoint = {}
    let n = 0
    for (const [k, v] of Object.entries(usage.byEndpoint)) {
      if (++n > 30 || k === '__proto__') break
      const c = counters(v)
      if (c) byEndpoint[str(k, 100) as string] = c
    }
  }
  const nullableNum = (v: unknown): number | null | undefined => (v === null ? null : num(v))
  return compact({
    plan: str(resp.plan, 30),
    period: str(resp.period, 10),
    monthlyCharLimit: nullableNum(resp.monthlyCharLimit),
    remainingChars: nullableNum(resp.remainingChars),
    resetsAt: str(resp.resetsAt, 40),
    usage: usage ? compact({ ...counters(usage), byEndpoint }) : undefined,
    previous: counters(resp.previous),
    requestId,
  })
}
