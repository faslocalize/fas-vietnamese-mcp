import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileAccessError, loadRoots, readAllowedFile, type Roots, within } from '../src/files.js'

let base: string
let project: string
let outside: string
let extra: string
let roots: Roots
let canLinkFiles = true

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'fas-mcp-files-')))
  project = join(base, 'project')
  outside = join(base, 'outside')
  extra = join(base, 'extra')
  for (const dir of [project, outside, extra, join(project, 'locales'), join(project, '.git'), join(project, 'sub', '.hidden')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'locales', 'en.json'), '{"save":"Save"}')
  writeFileSync(join(project, 'locales', 'vi.json'), '{"save":"Lưu"}')
  writeFileSync(join(project, '.env.json'), '{"secret":"x"}')
  writeFileSync(join(project, '.git', 'config.json'), '{}')
  writeFileSync(join(project, 'sub', '.hidden', 'x.json'), '{}')
  writeFileSync(join(project, 'notes.txt'), 'hello')
  writeFileSync(join(project, 'big.json'), `{"a":"${'x'.repeat(100)}"}`)
  writeFileSync(join(outside, 'other.json'), '{"token":"x"}')
  writeFileSync(join(extra, 'fr.json'), '{"save":"Enregistrer"}')
  // A directory link pointing outside the project (a junction on Windows needs no privileges).
  symlinkSync(outside, join(project, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  try {
    symlinkSync(join(outside, 'other.json'), join(project, 'linked.json'), 'file')
    symlinkSync(join(project, 'locales', 'en.json'), join(project, 'inside-link.json'), 'file')
  } catch {
    canLinkFiles = false // Windows without Developer Mode cannot create file symlinks
  }
  roots = await loadRoots({ os: process.platform, cwd: project, home: join(base, 'home-not-here'), rootsEnv: extra })
})

afterAll(() => {
  rmSync(base, { recursive: true, force: true })
})

async function refused(input: string, r: Roots = roots, os: NodeJS.Platform = process.platform): Promise<string> {
  try {
    await readAllowedFile(input, r, { os })
  } catch (err) {
    expect(err).toBeInstanceOf(FileAccessError)
    return (err as Error).message
  }
  throw new Error(`${input} was read`)
}

describe('roots', () => {
  it('uses the working directory and FAS_MCP_ROOTS', () => {
    expect(roots.roots).toEqual([project, extra])
    expect(roots.base).toBe(project)
  })

  it('skips the home directory, filesystem roots and bad entries', async () => {
    const home = await loadRoots({ os: process.platform, cwd: project, home: project, rootsEnv: '' })
    expect(home.roots).toEqual([])
    expect(home.skipped[0]?.reason).toMatch(/home/)
    const fsRoot = process.platform === 'win32' ? `${base.slice(0, 3)}` : '/'
    const top = await loadRoots({ os: process.platform, cwd: fsRoot, home: join(base, 'h'), rootsEnv: ['relative/dir', fsRoot, join(base, 'missing'), extra].join(process.platform === 'win32' ? ';' : ':') })
    expect(top.roots).toEqual([extra])
    expect(top.base).toBe(extra)
    expect(top.skipped.map((s) => s.reason)).toEqual(['it is a filesystem root', 'not an absolute local path', 'a filesystem root is too broad', 'not an existing directory'])
  })

  it('skips the home directory and every folder that contains it, as cwd and in FAS_MCP_ROOTS', async () => {
    const home = join(base, 'people', 'ann')
    mkdirSync(join(home, 'AppData'), { recursive: true })
    const parent = await loadRoots({ os: process.platform, cwd: join(base, 'people'), home, rootsEnv: [home, join(base, 'people'), extra].join(process.platform === 'win32' ? ';' : ':') })
    expect(parent.roots).toEqual([extra])
    expect(parent.skipped.map((s) => s.reason)).toEqual([
      'it is the home directory or contains it',
      'the home directory (or a folder that contains it) is too broad',
      'the home directory (or a folder that contains it) is too broad',
    ])
    // A project folder inside home is fine.
    mkdirSync(join(home, 'code', 'app'), { recursive: true })
    const inside = await loadRoots({ os: process.platform, cwd: join(home, 'code', 'app'), home, rootsEnv: '' })
    expect(inside.roots).toHaveLength(1)
  })

  it('works out containment per platform', () => {
    expect(within('win32', 'C:\\proj', 'c:\\PROJ\\a.json')).toBe('a.json')
    expect(within('win32', 'C:\\proj', 'D:\\proj\\a.json')).toBeUndefined()
    expect(within('win32', 'C:\\proj', 'C:\\proj2\\a.json')).toBeUndefined()
    expect(within('linux', '/proj', '/proj/a.json')).toBe('a.json')
    expect(within('linux', '/proj', '/Proj/a.json')).toBeUndefined()
    expect(within('linux', '/proj', '/proj/../etc/passwd')).toBeUndefined()
  })
})

describe('readAllowedFile', () => {
  it('reads locale files under a root, relative or absolute', async () => {
    const rel = await readAllowedFile('locales/vi.json', roots)
    expect(rel.display).toBe('locales/vi.json')
    expect(new TextDecoder().decode(rel.bytes)).toBe('{"save":"Lưu"}')
    const abs = await readAllowedFile(join(extra, 'fr.json'), roots)
    expect(abs.display).toBe('fr.json')
  })

  it('refuses paths outside the roots', async () => {
    expect(await refused(join(outside, 'other.json'))).toMatch(/outside/)
    expect(await refused('../outside/other.json')).toMatch(/"\." and "\.\."/)
    expect(await refused('locales/../../outside/other.json')).toMatch(/"\." and "\.\."/)
  })

  it('refuses links that lead outside', async () => {
    expect(await refused('escape/other.json')).toMatch(/links to a place outside/)
    if (canLinkFiles) {
      expect(await refused('linked.json')).toMatch(/links to a place outside/)
      expect((await readAllowedFile('inside-link.json', roots)).display).toBe('locales/en.json')
    }
  })

  it('refuses dotfiles and dot directories', async () => {
    for (const p of ['.env.json', '.git/config.json', 'sub/.hidden/x.json']) expect(await refused(p), p).toMatch(/Dotfiles/)
  })

  it('refuses settings folders and credential-like file names below a root', async () => {
    mkdirSync(join(project, 'AppData', 'Roaming', 'Claude'), { recursive: true })
    writeFileSync(join(project, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'), '{}')
    mkdirSync(join(project, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(project, 'node_modules', 'pkg', 'en.json'), '{}')
    for (const name of ['claude_desktop_config.json', 'credentials.json', 'service-account-prod.json', 'client_secret_123.json', 'app-secrets.json', 'mcp.json', 'tokens.json']) {
      writeFileSync(join(project, 'locales', name), '{}')
      expect(await refused(`locales/${name}`), name).toMatch(/look like settings or credentials/)
    }
    expect(await refused('AppData/Roaming/Claude/claude_desktop_config.json')).toMatch(/settings and dependency folders/)
    expect(await refused('node_modules/pkg/en.json')).toMatch(/settings and dependency folders/)
    // Locale namespaces named after features are still read.
    for (const name of ['auth.json', 'settings.json', 'keys.json']) {
      writeFileSync(join(project, 'locales', name), '{}')
      expect((await readAllowedFile(`locales/${name}`, roots)).display).toBe(`locales/${name}`)
    }
  })

  it('refuses a hard link (a second name for a file that may live elsewhere)', async () => {
    let linked = true
    try {
      linkSync(join(outside, 'other.json'), join(project, 'locales', 'hard.json'))
    } catch {
      linked = false // a file system without hard links
    }
    if (linked) expect(await refused('locales/hard.json')).toMatch(/hard link/)
  })

  it('refuses other file types, missing files and large files', async () => {
    expect(await refused('notes.txt')).toMatch(/Only locale files/)
    expect(await refused('locales/missing.json')).toMatch(/does not exist/)
    expect(await refused('locales')).toMatch(/Only locale files/)
    await expect(readAllowedFile('big.json', roots, { maxBytes: 50 })).rejects.toThrow(/larger than/)
  })

  it('refuses odd path text before touching the disk', async () => {
    for (const p of ['', ' ', 'a\u0000.json', 'a\u202e.json', '~/x.json', 'file:///etc/x.json', 'x'.repeat(1100)]) {
      expect(await refused(p), JSON.stringify(p.slice(0, 20))).toBeTruthy()
    }
    for (const p of ['\\\\server\\share\\x.json', '//server/share/x.json', '\\\\?\\C:\\x.json', '\\\\.\\COM1', 'vi.json:stream', 'locales\\vi.json::$DATA', 'C:vi.json', 'CON.json', 'locales\\nul', 'vi.json.', 'vi.json ']) {
      expect(await refused(p, roots, 'win32'), p).toBeTruthy()
    }
  })

  it('says so when there is no root', async () => {
    expect(await refused('vi.json', { roots: [], base: undefined, skipped: [] })).toMatch(/No folder/)
  })
})
