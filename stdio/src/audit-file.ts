// audit_file: audits a local locale file (and its source-language file) with the FAS Vietnamese API.
// Only the stdio server has it: a remote server cannot see the caller's disk.
import path from 'node:path'
import {
  type CallToolResult,
  compact,
  errorResult,
  keyRequired,
  LIMITS as CORE_LIMITS,
  type McpServer,
  okResult,
  profiles,
  safeText,
  type ServerContext,
  schemas,
  shapeAuditSummary,
  shapeIssue,
  type ToolContext,
  toolError,
  z,
} from '../../core/src/index.js'
import {
  detectFormat,
  type EntryRef,
  type FormatId,
  FORMATS,
  isBilingual,
  isParseError,
  pairFiles,
  type PairResult,
  sourcePathCandidates,
} from '../../../packages/locale-files/src/index.js'
import { type AllowedFile, FileAccessError, readAllowedFile, type Roots } from './files.js'

/**
 * How a file is named in results: relative to the working directory's root, or the full path when it lies under
 * another root (so a result never hides which project a file came from). Only the root-relative path goes to the API.
 */
function shownPath(file: AllowedFile, roots: Roots): string {
  const base = roots.base
  const sameRoot = base !== undefined && (process.platform === 'win32' ? base.toLowerCase() === file.root.toLowerCase() : base === file.root)
  return sameRoot ? file.display : file.real
}

export const AUDIT_FILE_LIMITS = Object.freeze({
  defaultSegments: 1000,
  maxSegments: 5000,
  defaultIssues: 200,
  maxIssues: 1000,
  sample: 50,
  warnings: 20,
})

const FORMAT_IDS = Object.keys(FORMATS) as [FormatId, ...FormatId[]]

const filePath = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^\u0000-\u001f\u007f]*$/, 'no control characters')

export const auditFileInput = z.strictObject({
  targetPath: filePath.describe('The translated (Vietnamese) locale file, relative to the project folder or absolute.'),
  sourcePath: filePath
    .optional()
    .describe('The source-language file. Optional for bilingual files (XLIFF, PO, .xcstrings); guessed from the target path when left out.'),
  sourceLang: schemas.auditInput.shape.sourceLang,
  targetLang: schemas.auditInput.shape.targetLang,
  format: z.enum(FORMAT_IDS).optional().describe('Force the file format instead of detecting it.'),
  includeFuzzy: z.boolean().default(false).describe('Also audit PO entries marked fuzzy.'),
  keysAsSource: z.boolean().default(false).describe('No source file: use each key as its source text (iOS style keys).'),
  profiles: profiles.optional(),
  maxSegments: z
    .number()
    .int()
    .min(1)
    .max(AUDIT_FILE_LIMITS.maxSegments)
    .default(AUDIT_FILE_LIMITS.defaultSegments)
    .describe(`Audit at most this many segments (default ${AUDIT_FILE_LIMITS.defaultSegments}); usage counts source plus target characters.`),
  maxIssues: z
    .number()
    .int()
    .min(1)
    .max(AUDIT_FILE_LIMITS.maxIssues)
    .default(AUDIT_FILE_LIMITS.defaultIssues)
    .describe(`Return at most this many issues (default ${AUDIT_FILE_LIMITS.defaultIssues}); the summary counts all of them.`),
})

export type AuditFileInput = z.output<typeof auditFileInput>

const entryOutput = z.object({ key: z.string(), line: z.number().int().optional(), reason: z.string().optional() })
const entryList = z.object({ count: z.number().int(), entries: z.array(entryOutput).describe(`At most ${AUDIT_FILE_LIMITS.sample}.`) })

export const auditFileOutput = z.object({
  targetPath: z.string(),
  sourcePath: z.string().optional(),
  format: z.string(),
  sourceLang: z.string(),
  targetLang: z.string(),
  segmentsInFile: z.number().int().describe('Translated segments found in the file.'),
  segmentsAudited: z.number().int(),
  segmentsSkipped: z.number().int().describe('Segments left out because of maxSegments.'),
  summary: schemas.auditOutput.shape.summary,
  issues: z.array(
    schemas.auditOutput.shape.segments.element.shape.issues.element.extend({
      segmentId: z.string().optional(),
      key: z.string().optional(),
      line: z.number().int().optional().describe('1-based line in the target file.'),
    }),
  ),
  issuesTruncated: z.boolean().describe('True when more issues were found than returned (see maxIssues).'),
  missingInTarget: entryList.describe('In the source file but not in the target file.'),
  untranslated: entryList.describe('In the target file without a usable translation (empty, missing or fuzzy).'),
  extraInTarget: entryList.describe('In the target file but not in the source file.'),
  warnings: z.array(z.object({ code: z.string(), message: z.string(), line: z.number().int().optional() })),
  requestIds: z.array(z.string()),
})

export type AuditFileOutput = z.output<typeof auditFileOutput>

function entries(list: readonly EntryRef[]): z.output<typeof entryList> {
  return {
    count: list.length,
    entries: list.slice(0, AUDIT_FILE_LIMITS.sample).map((e) =>
      compact({ key: safeText(e.key, 300), line: e.line, reason: e.reason }) as z.output<typeof entryOutput>,
    ),
  }
}

async function readSource(
  input: AuditFileInput,
  target: AllowedFile,
  format: FormatId | undefined,
  roots: Roots,
): Promise<AllowedFile | undefined> {
  if (input.sourcePath !== undefined) return readAllowedFile(input.sourcePath, roots)
  if (input.keysAsSource) return undefined
  if (format !== undefined && isBilingual(format)) return undefined
  // Monolingual file: try the usual source locations next to the target (vi.json -> en.json, values-vi -> values ...).
  // The candidates are relative to the TARGET's root, so they are made absolute under that root: resolved against the
  // working directory they could name a file of a different project when the target lies under FAS_MCP_ROOTS.
  for (const candidate of sourcePathCandidates(target.display, input.sourceLang, input.targetLang)) {
    try {
      return await readAllowedFile(path.join(target.root, ...candidate.split('/')), roots)
    } catch {
      // try the next one
    }
  }
  return undefined
}

function formatOf(display: string, bytes: Uint8Array, forced: FormatId | undefined): FormatId | undefined {
  return forced ?? detectFormat(display, bytes) ?? undefined
}

export async function runAuditFile(context: ToolContext, roots: Roots, input: AuditFileInput, signal?: AbortSignal): Promise<CallToolResult> {
  if (context.key.status !== 'ok' || context.keyedClient === undefined) {
    return keyRequired(context.key.status === 'ok' ? 'missing' : context.key.status, context.keySource)
  }
  let target
  let source
  let paired: PairResult
  try {
    target = await readAllowedFile(input.targetPath, roots)
    const format = formatOf(target.display, target.bytes, input.format)
    source = await readSource(input, target, format, roots)
    if (source === undefined && !input.keysAsSource && (format === undefined || !isBilingual(format))) {
      return toolError(
        'No source file found for this target. Pass sourcePath (the source-language file), or keysAsSource: true when the keys are the source texts.',
      )
    }
    paired = pairFiles({
      target: { path: target.display, content: target.bytes },
      ...(source ? { source: { path: source.display, content: source.bytes } } : {}),
      sourceLocale: input.sourceLang,
      targetLocale: input.targetLang,
      ...(input.format ? { format: input.format } : {}),
      includeFuzzy: input.includeFuzzy,
      keysAsSource: input.keysAsSource,
    })
  } catch (err) {
    if (err instanceof FileAccessError) return toolError(err.message)
    if (isParseError(err)) return toolError(`The file could not be read as a locale file: ${safeText(err.message, 300)}`)
    return errorResult(err)
  }

  const all = paired.segments
  const audited = all.slice(0, input.maxSegments)
  const lineOf = new Map(paired.locations.map((l) => [l.id, l]))
  const result: AuditFileOutput = {
    targetPath: shownPath(target, roots),
    ...(source ? { sourcePath: shownPath(source, roots) } : {}),
    format: paired.format,
    sourceLang: paired.sourceLocale,
    targetLang: input.targetLang,
    segmentsInFile: all.length,
    segmentsAudited: audited.length,
    segmentsSkipped: all.length - audited.length,
    summary: { segments: 0, issues: 0, bySeverity: {} },
    issues: [],
    issuesTruncated: false,
    missingInTarget: entries(paired.missingInTarget),
    untranslated: entries(paired.untranslated),
    extraInTarget: entries(paired.extraInTarget),
    warnings: paired.warnings.slice(0, AUDIT_FILE_LIMITS.warnings).map((w) =>
      compact({ code: w.code, message: safeText(w.message, 300), line: w.line }) as AuditFileOutput['warnings'][number],
    ),
    requestIds: [],
  }
  if (audited.length === 0) return okResult(result)

  try {
    const report = await context.keyedClient.auditPairs(audited, {
      sourceLang: input.sourceLang,
      targetLang: input.targetLang,
      format: paired.apiFormat,
      ...(input.profiles ? { profiles: input.profiles as never } : {}),
      maxSegmentsPerRequest: CORE_LIMITS.auditSegments,
      options: { maxIssuesPerSegment: 100 },
      ...(signal ? { signal } : {}),
    })
    let found = 0
    for (const segment of report.segments ?? []) {
      const loc = segment.segmentId === undefined ? undefined : lineOf.get(segment.segmentId)
      for (const issue of segment.issues ?? []) {
        const shaped = shapeIssue(issue)
        if (!shaped) continue
        found++
        if (result.issues.length < input.maxIssues) {
          result.issues.push(compact({ ...shaped, segmentId: segment.segmentId === undefined ? undefined : safeText(segment.segmentId, 200), key: loc ? safeText(loc.key, 300) : undefined, line: loc?.line }) as never)
        }
      }
    }
    for (const issue of report.batch ?? []) {
      const shaped = shapeIssue(issue)
      if (!shaped) continue
      found++
      if (result.issues.length < input.maxIssues) {
        const loc = issue.segmentId ? lineOf.get(issue.segmentId) : undefined
        result.issues.push(compact({ ...shaped, segmentId: issue.segmentId, key: loc?.key, line: loc?.line }) as never)
      }
    }
    result.issuesTruncated = found > result.issues.length
    result.summary = shapeAuditSummary(report, audited.length, found)
    result.requestIds = report.requestIds.slice(0, 50)
    return okResult(result)
  } catch (err) {
    return errorResult(err)
  }
}

export function registerAuditFile(server: McpServer, context: ToolContext, roots: Roots): void {
  server.registerTool(
    'audit_file',
    {
      title: 'Audit a local locale file',
      description:
        'Audit a translated locale file on this computer (JSON, ARB, PO, XLIFF, Android XML, .strings, .xcstrings, CSV) against its ' +
        'source-language file with the FAS rule set. Reports issues with the key and line, plus keys missing from the target, ' +
        'untranslated entries and extra keys. Reads only files under the working directory and FAS_MCP_ROOTS (never dotfiles); ' +
        'the texts are sent to the FAS Vietnamese API. Works on every plan, including Free; usage counts source plus target characters.',
      inputSchema: auditFileInput,
      outputSchema: auditFileOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input: AuditFileInput, ctx: ServerContext) => runAuditFile(context, roots, input, ctx.mcpReq.signal),
  )
}
