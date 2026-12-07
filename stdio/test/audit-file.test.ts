import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createFasMcpServer, keyFromValue, type KeyState } from '../../core/src/index.js'
import { connect, fakeApi, KEY, type Route } from '../../core/test/support.js'
import { registerAuditFile } from '../src/audit-file.js'
import { loadRoots, type Roots } from '../src/files.js'

let base: string
let project: string
let roots: Roots

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'fas-mcp-audit-file-')))
  project = join(base, 'app')
  mkdirSync(join(project, 'locales'), { recursive: true })
  mkdirSync(join(base, 'elsewhere'), { recursive: true })
  writeFileSync(join(project, 'locales', 'en.json'), JSON.stringify({ save: 'Save', hello: 'Hello {name}', gone: 'Removed in vi' }, null, 2))
  writeFileSync(join(project, 'locales', 'vi.json'), JSON.stringify({ save: 'Lưu', hello: 'Xin chào', extra: 'Thêm' }, null, 2))
  writeFileSync(join(project, 'locales', 'only-vi.json'), JSON.stringify({ save: 'Lưu' }, null, 2))
  writeFileSync(
    join(project, 'messages.po'),
    'msgid ""\nmsgstr ""\n"Language: vi\\n"\n\nmsgid "Save"\nmsgstr "Lưu"\n\nmsgid "Open"\nmsgstr ""\n',
  )
  writeFileSync(join(base, 'elsewhere', 'vi.json'), '{"a":"b"}')
  roots = await loadRoots({ os: process.platform, cwd: project, home: join(base, 'nohome'), rootsEnv: '' })
})

afterAll(() => {
  rmSync(base, { recursive: true, force: true })
})

/** An audit answer that flags the "hello" segment, whatever ids the request used. */
const auditRoute: Route = (call) => {
  const segments = (call.body as { segments: { id: string; target: string }[] }).segments
  return {
    json: {
      rulesetVersion: '1.0.0',
      segments: segments.map((s) => ({
        segmentId: s.id,
        verdict: s.target === 'Xin chào' ? 'fail' : 'pass',
        issues:
          s.target === 'Xin chào'
            ? [{ id: 'i1', ruleId: 'L0-PH', layer: 'L0', severity: 'error', segmentId: s.id, message: 'Placeholder {name} is missing', found: 'Xin chào' }]
            : [],
      })),
      batch: [],
      summary: { segments: segments.length, issues: 1, bySeverity: { error: 1 }, mqmScore: 70 },
    },
  }
}

function setup(key: KeyState = { status: 'ok', key: KEY }) {
  const api = fakeApi({ 'POST /v1/audit': auditRoute })
  const server = createFasMcpServer({
    key,
    keySource: 'env',
    userAgent: 'faslocalize-mcp/test',
    fetch: api.fetch as never,
    extraTools: (s, context) => registerAuditFile(s, context, roots),
  })
  return { api, server }
}

describe('audit_file', () => {
  it('is listed with the core tools', async () => {
    const { server } = setup()
    const c = await connect(server)
    const list = await c.request('tools/list')
    const tools = (list.result?.['tools'] ?? []) as { name: string; annotations?: Record<string, boolean>; inputSchema: Record<string, unknown> }[]
    expect(tools.map((t) => t.name)).toHaveLength(12)
    const tool = tools.find((t) => t.name === 'audit_file')
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false })
    expect(tool?.inputSchema['additionalProperties']).toBe(false)
    await c.close()
  })

  it('audits a monolingual file against the guessed source file', async () => {
    const { api, server } = setup()
    const c = await connect(server)
    const r = await c.call('audit_file', { targetPath: 'locales/vi.json' })
    expect(r.isError).toBeFalsy()
    const out = r.structuredContent as Record<string, any>
    expect(out['targetPath']).toBe('locales/vi.json')
    expect(out['sourcePath']).toBe('locales/en.json')
    expect(out['format']).toBe('json')
    expect(out['segmentsInFile']).toBe(2)
    expect(out['issues']).toHaveLength(1)
    expect(out['issues'][0]).toMatchObject({ ruleId: 'L0-PH', key: 'hello', line: 3 })
    expect(out['missingInTarget']).toMatchObject({ count: 1, entries: [{ key: 'gone' }] })
    expect(out['extraInTarget']).toMatchObject({ count: 1, entries: [{ key: 'extra' }] })
    expect(out['summary']).toMatchObject({ segments: 2, issues: 1 })
    expect(out['requestIds']).toEqual(['req123abc'])
    // Only texts and keys go to the API, never an absolute path.
    const body = JSON.stringify(api.calls[0]?.body)
    expect(body).not.toContain(base.replace(/\\/g, '\\\\'))
    expect(body).not.toContain(base)
    expect(api.calls[0]?.headers.get('authorization')).toBe(`Bearer ${KEY}`)
    await c.close()
  })

  it('pairs a target under another root with the source next to it and names its full path', async () => {
    const other = join(base, 'other-project')
    mkdirSync(join(other, 'locales'), { recursive: true })
    writeFileSync(join(other, 'locales', 'en.json'), JSON.stringify({ save: 'Save (other)' }))
    writeFileSync(join(other, 'locales', 'vi.json'), JSON.stringify({ save: 'Lưu' }))
    const two = await loadRoots({ os: process.platform, cwd: project, home: join(base, 'nohome'), rootsEnv: other })
    const api = fakeApi({ 'POST /v1/audit': auditRoute })
    const server = createFasMcpServer({
      key: { status: 'ok', key: KEY },
      keySource: 'env',
      userAgent: 'faslocalize-mcp/test',
      fetch: api.fetch as never,
      extraTools: (s, context) => registerAuditFile(s, context, two),
    })
    const c = await connect(server)
    const r = await c.call('audit_file', { targetPath: join(other, 'locales', 'vi.json') })
    expect(r.isError).toBeFalsy()
    const out = r.structuredContent as Record<string, any>
    expect(out['sourcePath']).toBe(join(other, 'locales', 'en.json'))
    expect(out['targetPath']).toBe(join(other, 'locales', 'vi.json'))
    const sent = (api.calls[0]?.body as { segments: { source: string }[] }).segments.map((s) => s.source)
    expect(sent).toEqual(['Save (other)'])
    // The API still sees no absolute path.
    expect(JSON.stringify(api.calls[0]?.body)).not.toContain(base)
    await c.close()
  })

  it('audits a bilingual file without a source file', async () => {
    const { server } = setup()
    const c = await connect(server)
    const r = await c.call('audit_file', { targetPath: 'messages.po' })
    expect(r.isError).toBeFalsy()
    const out = r.structuredContent as Record<string, any>
    expect(out['format']).toBe('po')
    expect(out['segmentsInFile']).toBe(1)
    expect(out['untranslated']).toMatchObject({ count: 1, entries: [{ key: 'Open', reason: 'empty' }] })
    await c.close()
  })

  it('caps the segments audited', async () => {
    const { api, server } = setup()
    const c = await connect(server)
    const r = await c.call('audit_file', { targetPath: 'locales/vi.json', maxSegments: 1 })
    const out = r.structuredContent as Record<string, any>
    expect(out['segmentsAudited']).toBe(1)
    expect(out['segmentsSkipped']).toBe(1)
    expect((api.calls[0]?.body as { segments: unknown[] }).segments).toHaveLength(1)
    await c.close()
  })

  it('answers tool errors for files it may not read, without calling the API', async () => {
    const { api, server } = setup()
    const c = await connect(server)
    for (const targetPath of [join(base, 'elsewhere', 'vi.json'), '../elsewhere/vi.json', '.env', 'locales/only-vi.json']) {
      const r = await c.call('audit_file', { targetPath })
      expect(r.isError, targetPath).toBe(true)
      expect(r.content[0]?.text).not.toContain(base)
    }
    expect(api.calls).toHaveLength(0)
    await c.close()
  })

  it('needs a key', async () => {
    const { api, server } = setup(keyFromValue(undefined))
    const c = await connect(server)
    const r = await c.call('audit_file', { targetPath: 'locales/vi.json' })
    expect(r.isError).toBe(true)
    expect(r.content[0]?.text).toMatch(/FAS_API_KEY/)
    expect(api.calls).toHaveLength(0)
    await c.close()
  })

  it('validates its input', async () => {
    const { server } = setup()
    const c = await connect(server)
    for (const args of [{}, { targetPath: 'a.json', extra: 1 }, { targetPath: 'a.json', maxSegments: 0 }, { targetPath: 'a\u0000.json' }, { targetPath: 'a.json', format: 'docx' }]) {
      const r = await c.call('audit_file', args)
      expect(r.isError, JSON.stringify(args)).toBe(true)
    }
    await c.close()
  })
})
