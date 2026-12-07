// Independent verification: attacks on audit_file's file access that the other test files do not cover.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileAccessError, loadRoots, readAllowedFile, type Roots } from '../src/files.js'

const win = process.platform === 'win32'
let base: string
let project: string
let roots: Roots

/** The 8.3 alias of `longName` in `dir` (Windows), from the `dir /x` listing; undefined when the volume has none. */
function shortNameOf(dir: string, longName: string): string | undefined {
  const out = execFileSync('cmd.exe', ['/d', '/c', 'dir', '/x', '/a', dir], { encoding: 'utf8' })
  for (const line of out.split(/\r?\n/)) {
    const m = new RegExp(String.raw`\s(\S+~\d\S*)\s+` + longName.replace(/[.-]/g, (c) => `\\${c}`) + '$').exec(line)
    if (m) return m[1]
  }
  return undefined
}

async function refusal(input: string, r: Roots = roots): Promise<string> {
  try {
    await readAllowedFile(input, r)
  } catch (err) {
    expect(err).toBeInstanceOf(FileAccessError)
    return (err as Error).message
  }
  throw new Error(`${input} was read`)
}

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'fas-mcp-verify-')))
  project = join(base, 'project')
  for (const d of [join(project, 'locales'), join(project, '.secrets'), join(project, 'config')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(project, 'locales', 'vi.json'), '{"save":"Lưu"}')
  writeFileSync(join(project, '.secrets', 'vi.json'), '{"token":"TOPSECRET"}')
  writeFileSync(join(project, 'config', 'deploy-credentials.xml'), '<x>TOPSECRET</x>')
  writeFileSync(join(project, 'config', 'api-tokens.csv'), 'k,TOPSECRET')
  // A directory link that stays INSIDE the project but lands in a dot directory (a junction needs no privilege).
  symlinkSync(join(project, '.secrets'), join(project, 'locales-link'), win ? 'junction' : 'dir')
  roots = await loadRoots({ os: process.platform, cwd: project, home: join(base, 'nohome'), rootsEnv: undefined })
})

afterAll(() => rmSync(base, { recursive: true, force: true }))

describe('verify: links inside the project', () => {
  it('a directory link to a dot directory of the same project is refused (the real path is checked too)', async () => {
    expect(await refusal('locales-link/vi.json')).toMatch(/Dotfiles/)
    expect(await refusal(join(project, 'locales-link', 'vi.json'))).toMatch(/Dotfiles/)
  })
})

describe.runIf(win)('verify: 8.3 aliases of credential-like file names', () => {
  it('a credentials file reached through its 8.3 alias is refused', async () => {
    for (const name of ['deploy-credentials.xml', 'api-tokens.csv']) {
      const alias = shortNameOf(join(project, 'config'), name)
      if (!alias) continue // 8.3 names are off on this volume: nothing to bypass
      expect(await refusal(`config\\${alias}`)).toMatch(/settings or credentials/)
    }
  })
})

describe('verify: path text', () => {
  it('refuses paths that try to leave the root through mixed separators, encodings or a second drive', async () => {
    const attempts = win
      ? ['locales/..\\..\\outside.json', 'locales%2f..%2f..%2fx.json', 'D:locales\\vi.json', '\\\\?\\' + join(project, 'locales', 'vi.json'), 'locales\\vi.json::$DATA']
      : ['locales/../../outside.json', 'locales//..//x.json', '/proc/self/root' + join(project, 'locales', 'vi.json')]
    for (const attempt of attempts) {
      // Either refused outright, or (percent signs are legal in names) simply not found: never read.
      await expect(readAllowedFile(attempt, roots), attempt).rejects.toBeInstanceOf(FileAccessError)
    }
  })
})
