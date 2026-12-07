// Input and output schemas of the tools. Inputs are strict (unknown keys are refused) and every string, array and
// number is bounded, so a caller cannot make the server build or forward oversized requests. Outputs describe the
// curated structured content the tools return (see shape.ts), not the raw API answers.
import * as z from 'zod'
import { COMPONENT_KINDS, LAYERS, PROFILE_IDS, SEVERITIES } from '../../../packages/client/src/index.js'

/* ------------------------------------------------------------------ limits */

export const LIMITS = Object.freeze({
  /** audit_translation: segments per call (the API takes 500; one tool call stays well below the 1 MB body cap). */
  auditSegments: 200,
  /** audit_translation: characters of one source or target text. */
  auditTextChars: 10_000,
  /** audit_translation: source + target characters of all segments. */
  auditTotalChars: 400_000,
  /** score_translation: items per call. */
  scoreItems: 20,
  /** translate_to_vietnamese: segments per call (the API's synchronous limit). */
  translateSegments: 20,
  /** translate_to_vietnamese: source characters per call (the API's synchronous limit). */
  translateSourceChars: 30_000,
  /** create_translation_job: segments per call (the API takes 2,000; larger documents need several jobs). */
  jobSegments: 500,
  /** create_translation_job: characters of one source text. */
  jobTextChars: 10_000,
  /** create_translation_job: source characters of all segments. */
  jobTotalChars: 400_000,
  /** get_translation_job: translated segments returned per page. */
  jobPageSize: 200,
  /** tm_query: texts per call. */
  tmTexts: 50,
  /** list_rules: rules per page. */
  rulesPageSize: 100,
  /** Glossary entries per call. */
  glossaryEntries: 200,
  /** Arguments of one tools/call, counted as array elements plus object members. */
  toolInputElements: 20_000,
})

/* ------------------------------------------------------------------ shared pieces */

const NO_CONTROL = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]*$/

/** A BCP-47 language tag (`_` accepted), e.g. en, zh-Hant, pt_BR. */
export const languageTag = z
  .string()
  .min(2)
  .max(35)
  .regex(/^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8}){0,4}$/, 'must be a language tag such as en, zh-Hant or pt-BR')

const segmentId = z
  .string()
  .min(1)
  .max(200)
  .regex(NO_CONTROL, 'must not contain control characters')
  .describe('Your id for the segment (1 to 200 characters), echoed in the result.')

const text = (max: number) => z.string().max(max)

export const segmentContext = z
  .strictObject({
    key: text(200).regex(NO_CONTROL).optional().describe('The string key in your project, e.g. checkout.pay_button.'),
    component: z.enum(COMPONENT_KINDS as [string, ...string[]]).optional().describe('What kind of UI or document element this is.'),
    notes: text(1000).optional().describe('Notes for the translator or reviewer.'),
    maxLength: z.number().int().min(1).max(100_000).optional().describe('Maximum length of the translation in characters.'),
    pluralCategory: z.enum(['zero', 'one', 'two', 'few', 'many', 'other']).optional(),
  })
  .describe('Optional context that sharpens the checks.')

const glossaryEntry = z.strictObject({
  source: text(200).min(1),
  target: text(200),
  dnt: z.boolean().optional().describe('Do not translate: keep the source term.'),
  caseSensitive: z.boolean().optional(),
  forbidden: z.array(text(200).min(1)).max(10).optional().describe('Translations that must not be used.'),
})

export const glossary = z.array(glossaryEntry).max(LIMITS.glossaryEntries).describe('Terms with their required translations.')

export const stylePrefs = z
  .strictObject({
    address: z.enum(['bạn', 'quý vị', 'quý khách', 'anh/chị', 'auto']).optional().describe('How to address the reader.'),
    toneMarkStyle: z.enum(['old', 'new', 'consistent']).optional().describe('Tone mark placement (hòa or hoà).'),
    titleCase: z.enum(['first-syllable', 'per-word', 'sentence', 'preserve']).optional(),
    titleCaseButtons: z.enum(['first-syllable', 'per-word', 'sentence', 'preserve']).optional(),
    unitPolicy: z.enum(['keep', 'convert']).optional(),
    numberFormat: z.enum(['vi', 'vi-dot', 'vi-space', 'intl']).optional(),
    dateFormat: z.enum(['dd/mm/yyyy', 'iso', 'long-vi']).optional(),
    region: z.enum(['north', 'south', 'neutral']).optional(),
    register: z.enum(['formal', 'neutral', 'casual', 'administrative', 'journalistic', 'academic']).optional(),
  })
  .describe('Vietnamese style preferences.')

export const profiles = z
  .array(z.enum(PROFILE_IDS as [string, ...string[]]))
  .max(PROFILE_IDS.length)
  .describe('Domain profiles that add rules, e.g. ui-strings, contract-legal, web-seo.')

const layers = z.array(z.enum(LAYERS as [string, ...string[]])).max(LAYERS.length)

const idempotencyKey = z
  .string()
  .regex(/^[\x21-\x7e]{8,200}$/, 'must be 8 to 200 printable ASCII characters without spaces')
  .describe(
    'Optional. Requests with the same key and the same input within 24 hours return the stored answer instead of being billed again. ' +
      'By default the key is derived from the input, so an identical repeat is not billed twice; pass a new key to force a fresh run.',
  )

export const jobId = z
  .string()
  .regex(/^job_[0-9A-HJKMNP-TV-Z]{26}$/, 'must be a job id like job_ followed by 26 characters')
  .describe('The job id returned by create_translation_job.')

/** Sum of the lengths of some strings of an array of objects. */
function totalChars<T>(items: readonly T[], pick: (item: T) => (string | undefined)[]): number {
  let n = 0
  for (const item of items) for (const s of pick(item)) n += s?.length ?? 0
  return n
}

/* ------------------------------------------------------------------ inputs */

export const emptyInput = z.strictObject({})

export const listRulesInput = z.strictObject({
  layer: layers.optional().describe('Audit layers, L0 (integrity) to L5 (compliance).'),
  profile: profiles.optional(),
  pack: z
    .array(z.enum(['legal-contract', 'regulated-product', 'marketing-brand', 'gov-admin', 'media-av', 'academic-edu']))
    .max(6)
    .optional()
    .describe('Rule packs.'),
  bucket: z.enum(['core', 'profile', 'lesson', 'integrity', 'equivalence', 'consistency']).optional(),
  detection: z.enum(['regex', 'heuristic', 'llm', 'bitext', 'checklist']).optional().describe('How the rule is checked.'),
  severity: z.enum(SEVERITIES as [string, ...string[]]).optional(),
  ruleIds: z
    .array(text(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/))
    .min(1)
    .max(50)
    .optional()
    .describe('Only these rule ids (as returned in audit issues), e.g. viet-hoa-004.'),
  detail: z.enum(['summary', 'full']).default('summary').describe('summary (default) or full (adds descriptions and examples).'),
  offset: z.number().int().min(0).max(100_000).default(0),
  limit: z.number().int().min(1).max(LIMITS.rulesPageSize).default(25),
})

const auditSegment = z.strictObject({
  id: segmentId,
  source: text(LIMITS.auditTextChars).min(1).describe('The source text.'),
  target: text(LIMITS.auditTextChars).describe('The existing translation to check.'),
  context: segmentContext.optional(),
})

export const auditInput = z
  .strictObject({
    segments: z.array(auditSegment).min(1).max(LIMITS.auditSegments).describe(`1 to ${LIMITS.auditSegments} source/target pairs.`),
    sourceLang: languageTag.default('en').describe('Language of the source texts (default en).'),
    targetLang: languageTag.default('vi').describe('Language of the translations (default vi).'),
    profiles: profiles.optional(),
    layers: layers.optional().describe('Only these layers (default: all).'),
    glossary: glossary.optional(),
    style: stylePrefs.optional(),
    maxIssuesPerSegment: z.number().int().min(1).max(100).default(20).describe('Most issues returned per segment (default 20).'),
    modelChecks: z
      .boolean()
      .default(false)
      .describe('Also run the model-judged checks (at most 50 segments). This is a paid model call; the rule checks alone are not.'),
  })
  .superRefine((input, ctx) => {
    const n = totalChars(input.segments, (s) => [s.source, s.target])
    if (n > LIMITS.auditTotalChars) {
      ctx.addIssue({ code: 'custom', path: ['segments'], message: `segments hold ${n} characters; at most ${LIMITS.auditTotalChars} per call` })
    }
    if (input.modelChecks && input.segments.length > 50) {
      ctx.addIssue({ code: 'custom', path: ['segments'], message: 'modelChecks allows at most 50 segments per call' })
    }
  })

const scoreItem = z.strictObject({
  id: segmentId.optional(),
  source: text(LIMITS.auditTextChars).min(1),
  target: text(LIMITS.auditTextChars).min(1).describe('The translation to score.'),
  context: segmentContext.optional(),
})

export const scoreInput = z.strictObject({
  items: z.array(scoreItem).min(1).max(LIMITS.scoreItems).describe(`1 to ${LIMITS.scoreItems} translations to score.`),
  sourceLang: languageTag.default('en'),
  targetLang: languageTag.default('vi'),
  glossary: glossary.optional(),
  style: stylePrefs.optional(),
})

const translateSegment = z.strictObject({
  id: segmentId.optional(),
  source: text(LIMITS.translateSourceChars).min(1).describe('Text to translate.'),
  context: segmentContext.optional(),
})

export const translateInput = z
  .strictObject({
    segments: z
      .array(translateSegment)
      .min(1)
      .max(LIMITS.translateSegments)
      .describe(`1 to ${LIMITS.translateSegments} texts, at most ${LIMITS.translateSourceChars} characters in total.`),
    sourceLang: languageTag.default('en').describe('Language of the texts (default en).'),
    glossary: glossary.optional(),
    style: stylePrefs.optional(),
    profiles: profiles.optional(),
    guide: text(2000).optional().describe('A short free-text style guide.'),
    useTranslationMemory: z.boolean().default(true).describe('Reuse approved translations from your translation memory (default true).'),
    idempotencyKey: idempotencyKey.optional(),
  })
  .superRefine((input, ctx) => {
    const n = totalChars(input.segments, (s) => [s.source])
    if (n > LIMITS.translateSourceChars) {
      ctx.addIssue({
        code: 'custom',
        path: ['segments'],
        message: `segments hold ${n} source characters; at most ${LIMITS.translateSourceChars} per call (use create_translation_job for more)`,
      })
    }
  })

const jobSegment = z.strictObject({
  id: segmentId.optional(),
  source: text(LIMITS.jobTextChars).min(1),
  context: segmentContext.optional(),
})

export const createJobInput = z
  .strictObject({
    segments: z.array(jobSegment).min(1).max(LIMITS.jobSegments).describe(`1 to ${LIMITS.jobSegments} texts to translate.`),
    sourceLang: languageTag.default('en'),
    targetLang: languageTag
      .default('vi')
      .describe('vi (default), or a beta target your key is enabled for (see list_targets).'),
    glossary: glossary.optional(),
    style: stylePrefs.optional(),
    profiles: profiles.optional(),
    guide: text(2000).optional(),
    useTranslationMemory: z.boolean().default(true),
    idempotencyKey: idempotencyKey.optional(),
  })
  .superRefine((input, ctx) => {
    const n = totalChars(input.segments, (s) => [s.source])
    if (n > LIMITS.jobTotalChars) {
      ctx.addIssue({ code: 'custom', path: ['segments'], message: `segments hold ${n} characters; at most ${LIMITS.jobTotalChars} per job` })
    }
  })

export const getJobInput = z.strictObject({
  jobId,
  includeResult: z.boolean().default(true).describe('Include translated segments when the job has them (default true).'),
  offset: z.number().int().min(0).max(100_000).default(0).describe('First translated segment to return.'),
  limit: z.number().int().min(1).max(LIMITS.jobPageSize).default(100).describe('Translated segments per page.'),
})

export const cancelJobInput = z.strictObject({ jobId })

export const tmQueryInput = z.strictObject({
  texts: z.array(text(5000).min(1)).min(1).max(LIMITS.tmTexts).describe(`1 to ${LIMITS.tmTexts} source texts to look up.`),
  sourceLang: languageTag.default('en'),
  targetLang: languageTag.default('vi'),
  minMatch: z.number().int().min(50).max(100).default(75).describe('Lowest match score, 50 to 100 (default 75).'),
  limit: z.number().int().min(1).max(10).default(3).describe('Matches per text, 1 to 10 (default 3).'),
})

export const usageInput = z.strictObject({
  period: z
    .string()
    .regex(/^\d{4}(?:0[1-9]|1[0-2])$/, 'must look like yyyymm, e.g. 202612')
    .optional()
    .describe('A month as yyyymm (default: the current UTC month).'),
})

/* ------------------------------------------------------------------ outputs */

const requestId = z.string().optional().describe('The API request id; quote it when you contact support.')

export const languagesOutput = z.object({
  count: z.number().int(),
  languages: z.array(z.object({ code: z.string(), name: z.string(), nameVi: z.string().optional(), targets: z.array(z.string()) })),
})

export const targetsOutput = z.object({
  count: z.number().int(),
  targets: z.array(
    z.object({
      code: z.string(),
      name: z.string(),
      nativeName: z.string().optional(),
      access: z.string().describe('public, or beta (only for keys enabled for it).'),
      tier: z.string().optional(),
      calibrated: z.boolean().optional(),
      sources: z.array(z.string()),
    }),
  ),
})

const citationOut = z.object({ title: z.string().optional(), article: z.string().optional(), url: z.string().optional() })

export const rulesOutput = z.object({
  rulesetVersion: z.string().optional(),
  total: z.number().int().describe('Rules matching the filters.'),
  offset: z.number().int(),
  returned: z.number().int(),
  nextOffset: z.number().int().optional().describe('Pass as offset to get the next page.'),
  rules: z.array(
    z.object({
      id: z.string(),
      layer: z.string().optional(),
      severity: z.string().optional(),
      bucket: z.string().optional(),
      detection: z.string().optional(),
      title: z.string().optional(),
      profile: z.string().optional(),
      pack: z.string().optional(),
      citations: z.array(citationOut).optional(),
      description: z.string().optional(),
      tags: z.array(z.string()).optional(),
      examples: z.array(z.record(z.string(), z.unknown())).optional(),
    }),
  ),
})

export const issueOutput = z.object({
  ruleId: z.string(),
  severity: z.string(),
  layer: z.string().optional(),
  message: z.string(),
  messageVi: z.string().optional(),
  found: z.string().optional(),
  expected: z.string().optional(),
  suggestion: z.string().optional(),
  span: z.object({ start: z.number().int(), end: z.number().int() }).optional().describe('UTF-16 offsets in the target.'),
  autoFixable: z.boolean().optional(),
  confidence: z.number().optional(),
  citation: z.string().optional(),
})

export const auditSummaryOutput = z.object({
  segments: z.number().int(),
  issues: z.number().int(),
  bySeverity: z.record(z.string(), z.number()),
  mqmScore: z.number().optional(),
  passRate: z.number().optional(),
})

export const auditOutput = z.object({
  rulesetVersion: z.string().optional(),
  summary: auditSummaryOutput,
  segments: z.array(
    z.object({
      id: z.string(),
      verdict: z.string().optional().describe('pass, warn or fail.'),
      score: z.number().optional(),
      issueCount: z.number().int(),
      issues: z.array(issueOutput),
    }),
  ),
  crossSegmentIssues: z.array(issueOutput.extend({ segmentId: z.string().optional() })).describe('Consistency issues across segments.'),
  truncated: z.boolean().describe('True when some issues were left out (see maxIssuesPerSegment).'),
  requestId,
})

export const scoreOutput = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      confidence: z.number().describe('0 to 1, calibrated.'),
      triage: z.string().describe('AUTO (publish), QUICK (quick review) or MUST (full review).'),
      reasons: z.array(z.string()),
      failedChecks: z.array(z.object({ code: z.string(), hard: z.boolean().optional(), detail: z.string().optional() })),
    }),
  ),
  requestId,
})

const translatedSegment = z.object({
  id: z.string(),
  source: z.string().optional(),
  target: z.string(),
  fromTranslationMemory: z.boolean().optional(),
  requiresHuman: z.boolean().optional().describe('Route this segment to a human reviewer.'),
  translationFailed: z.boolean().optional().describe('This segment failed: its target is empty and it was not billed.'),
  confidence: z.number().optional(),
  triage: z.string().optional(),
})

export const translateOutput = z.object({
  segments: z.array(translatedSegment),
  stats: z.object({
    billedChars: z.number().int().optional().describe('Characters this request was metered as.'),
    tmReused: z.number().int().optional(),
    failed: z.number().int().optional(),
  }),
  audit: auditSummaryOutput.optional().describe('Summary of the rule checks run on the translations.'),
  replayed: z.boolean().describe('True when the stored answer of an identical earlier request was returned (not billed again).'),
  warning: z.string().optional(),
  requestId,
})

const jobProgress = z.object({
  done: z.number().int().optional(),
  total: z.number().int().optional(),
  percent: z.number().optional(),
})

export const jobOutput = z.object({
  jobId: z.string(),
  kind: z.string().optional(),
  status: z.string().describe('queued, running, succeeded, failed or cancelled.'),
  progress: jobProgress,
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  sourceLang: z.string().optional(),
  targetLang: z.string().optional(),
  partial: z.boolean().optional().describe('The job ended early; result holds only the finished segments.'),
  refundedChars: z.number().int().optional(),
  blocked: z.object({ reason: z.string().optional(), since: z.string().optional(), failsAt: z.string().optional() }).optional(),
  error: z.object({ code: z.string().optional(), message: z.string().optional() }).optional(),
  warnings: z.array(z.string()).optional(),
  pollAfterSeconds: z.number().int().optional().describe('Wait about this long before polling again.'),
  result: z
    .object({
      total: z.number().int(),
      offset: z.number().int(),
      returned: z.number().int(),
      nextOffset: z.number().int().optional(),
      segments: z.array(translatedSegment),
      audit: auditSummaryOutput.optional(),
    })
    .optional(),
  replayed: z.boolean().optional(),
  requestId,
})

export const tmQueryOutput = z.object({
  results: z.array(
    z.object({
      text: z.string(),
      matches: z.array(
        z.object({
          score: z.number().optional(),
          kind: z.string().optional(),
          source: z.string().optional(),
          target: z.string().optional(),
          quality: z.string().optional(),
        }),
      ),
    }),
  ),
  scanned: z.number().int().optional(),
  truncated: z.boolean().optional(),
  requestId,
})

const usageCounters = z.object({
  requests: z.number().optional(),
  segments: z.number().optional(),
  charsIn: z.number().optional(),
  charsOut: z.number().optional(),
})

export const usageOutput = z.object({
  plan: z.string().optional(),
  period: z.string().optional(),
  monthlyCharLimit: z.number().nullable().optional().describe('null when unlimited.'),
  remainingChars: z.number().nullable().optional().describe('null when unlimited.'),
  resetsAt: z.string().optional(),
  usage: usageCounters.extend({ byEndpoint: z.record(z.string(), usageCounters).optional() }).optional(),
  previous: usageCounters.optional(),
  requestId,
})

export type ListRulesInput = z.output<typeof listRulesInput>
export type AuditInput = z.output<typeof auditInput>
export type ScoreInput = z.output<typeof scoreInput>
export type TranslateInput = z.output<typeof translateInput>
export type CreateJobInput = z.output<typeof createJobInput>
export type GetJobInput = z.output<typeof getJobInput>
export type TmQueryInput = z.output<typeof tmQueryInput>
export type UsageInput = z.output<typeof usageInput>
export type IssueOutput = z.output<typeof issueOutput>
export type AuditOutput = z.output<typeof auditOutput>
export type AuditSummaryOutput = z.output<typeof auditSummaryOutput>
export type TranslatedSegmentOutput = z.output<typeof translatedSegment>
export type JobOutput = z.output<typeof jobOutput>
