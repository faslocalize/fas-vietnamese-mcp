#!/usr/bin/env node
// Leak scan of one MCP package folder (or of a build output folder), for the packages' `npm run leak-scan` and builds.
//
// The repo's scripts/leak-scan.mjs scans directories only and reads everything below them, node_modules included. This
// copies the folder to a fresh temporary directory, leaving out node_modules (installed dependencies are not ours and
// are not published from here) and, with --no-maps, source maps (*.map: a build's maps quote third-party sources
// verbatim and are never served), then scans the copy. The folder's own .leakscan-allow, if any, is copied with it.
//
// Usage: node ../scripts/leak-scan-package.mjs [--no-maps] [<dir>]   (default: the working directory)
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const noMaps = args.includes('--no-maps')
const dirs = args.filter((a) => a !== '--no-maps')
if (dirs.length > 1) {
  console.error('usage: node leak-scan-package.mjs [--no-maps] [<dir>]')
  process.exit(2)
}
const source = resolve(dirs[0] ?? '.')
if (!existsSync(source) || !statSync(source).isDirectory()) {
  console.error(`leak-scan-package: not a directory: ${dirs[0] ?? '.'}`)
  process.exit(2)
}
const scanner = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'scripts', 'leak-scan.mjs')
const stage = mkdtempSync(join(tmpdir(), 'fas-leak-scan-'))
const copy = join(stage, basename(source) || 'package')
let status = 2
try {
  cpSync(source, copy, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    filter: (src) => {
      const name = basename(src)
      // node_modules is not ours; .wrangler and .git hold local state the scanner skips anyway.
      if (src !== source && (name === 'node_modules' || name === '.wrangler' || name === '.git')) return false
      if (noMaps && name.toLowerCase().endsWith('.map') && statSync(src).isFile()) return false
      return true
    },
  })
  const run = spawnSync(process.execPath, [scanner, copy], { stdio: 'inherit' })
  status = run.status ?? 2
} finally {
  rmSync(stage, { recursive: true, force: true })
}
process.exit(status)
