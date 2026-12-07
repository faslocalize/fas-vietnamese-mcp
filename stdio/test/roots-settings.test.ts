// Regression: a working directory (or FAS_MCP_ROOTS entry) inside a dot or settings folder of the home directory is
// never a root, wherever that folder sits below home: a client that starts servers from its own AppData install
// folder or from ~/.config must not open the settings files there to audit_file.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileAccessError, loadRoots, readAllowedFile } from '../src/files.js'

const SEP = process.platform === 'win32' ? ';' : ':'
const REASON = /dot or settings folder of the home directory/
let base: string
let home: string

const dirs = {
  appdata: ['AppData', 'Roaming', 'SomeApp'],
  appdataDeep: ['AppData', 'Local', 'Programs', 'client', 'resources'],
  dotConfig: ['.config', 'someapp'],
  dotNested: ['code', 'tools', '.cache', 'x'],
  settingsNested: ['work', 'old-profile', 'Application Data', 'app'],
  library: ['Library', 'Application Support', 'Client'],
  nodeModules: ['code', 'app', 'node_modules', 'pkg'],
  project: ['code', 'app'],
  libraryInProject: ['code', 'library'],
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'fas-mcp-roots-')))
  home = join(base, 'home', 'ann')
  for (const parts of Object.values(dirs)) {
    const d = join(home, ...parts)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'settings.json'), '{"token":"TOPSECRET"}')
  }
})

afterAll(() => rmSync(base, { recursive: true, force: true }))

const at = (parts: string[]) => join(home, ...parts)

describe('roots inside the settings folders of home', () => {
  for (const name of ['appdata', 'appdataDeep', 'dotConfig', 'dotNested', 'settingsNested', 'library', 'nodeModules'] as const) {
    it(`refuses ${dirs[name].join('/')} as the working directory and nothing there is read`, async () => {
      const roots = await loadRoots({ os: process.platform, cwd: at(dirs[name]), home, rootsEnv: '' })
      expect(roots.roots).toEqual([])
      expect(roots.skipped[0]?.entry).toBe('working directory')
      expect(roots.skipped[0]?.reason).toMatch(REASON)
      await expect(readAllowedFile('settings.json', roots)).rejects.toBeInstanceOf(FileAccessError)
      await expect(readAllowedFile(join(at(dirs[name]), 'settings.json'), roots)).rejects.toBeInstanceOf(FileAccessError)
    })

    it(`refuses ${dirs[name].join('/')} in FAS_MCP_ROOTS`, async () => {
      const roots = await loadRoots({ os: process.platform, cwd: at(dirs.project), home, rootsEnv: [at(dirs[name])].join(SEP) })
      expect(roots.roots).toEqual([at(dirs.project)])
      expect(roots.skipped).toEqual([{ entry: at(dirs[name]), reason: expect.stringMatching(REASON) }])
    })
  }

  it('still accepts an ordinary project folder in home, including one named "library" below the first level', async () => {
    const roots = await loadRoots({
      os: process.platform,
      cwd: at(dirs.project),
      home,
      rootsEnv: [at(dirs.libraryInProject)].join(SEP),
    })
    expect(roots.roots).toEqual([at(dirs.project), at(dirs.libraryInProject)])
    expect(roots.skipped).toEqual([])
  })

  it('does not apply the rule outside home (a project under another folder with a dot in its path is a root)', async () => {
    const outside = join(base, 'srv', '.builds', 'app')
    mkdirSync(outside, { recursive: true })
    const roots = await loadRoots({ os: process.platform, cwd: outside, home, rootsEnv: '' })
    expect(roots.roots).toEqual([outside])
  })

  it('checks the POSIX and Windows path rules on the real separators', async () => {
    // Case-insensitive on Windows: "appdata" and "APPDATA" are the same folder.
    if (process.platform !== 'win32') return
    const lower = join(home, 'appdata', 'roaming', 'SomeApp')
    const roots = await loadRoots({ os: 'win32', cwd: lower, home, rootsEnv: '' })
    expect(roots.roots).toEqual([])
  })
})
