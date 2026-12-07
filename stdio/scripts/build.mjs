#!/usr/bin/env node
// Builds dist/index.js: one ES module with the shared tool set (../core), the API client and the locale-file parsers
// bundled in. The MCP SDK and zod stay external (they are this package's only dependencies, pinned exactly), so npm
// installs one copy of each. The output is then checked: only allowed imports, and the repo's leak scan.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(dirname(fileURLToPath(import.meta.url)))
const dist = join(here, 'dist')
const outfile = join(dist, 'index.js')
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))

rmSync(dist, { recursive: true, force: true })
mkdirSync(dist, { recursive: true })

await build({
  absWorkingDir: here,
  entryPoints: [join(here, 'src', 'index.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  external: ['@modelcontextprotocol/server', '@modelcontextprotocol/server/*', 'zod', 'zod/*'],
  banner: { js: `#!/usr/bin/env node\n// ${pkg.name} ${pkg.version} - MIT License, Copyright (c) 2026 FAS Localize. https://faslocalize.com/developers` },
  legalComments: 'none',
  sourcemap: false,
  minify: false,
  charset: 'utf8',
  logLevel: 'warning',
})
chmodSync(outfile, 0o755)

// Every bare import must be a Node built-in or a declared dependency.
const code = readFileSync(outfile, 'utf8')
const deps = new Set(Object.keys(pkg.dependencies ?? {}))
const bad = []
const specs = [
  ...[...code.matchAll(/^(?:import|export)\s[^;]*?\sfrom\s*["']([^"']+)["']/gm)].map((m) => m[1]),
  ...[...code.matchAll(/^import\s*["']([^"']+)["']/gm)].map((m) => m[1]),
  ...[...code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]),
  ...[...code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]),
]
for (const spec of specs) {
  if (spec.startsWith('node:')) continue
  if (spec.startsWith('.') || spec.startsWith('/')) {
    bad.push(spec)
    continue
  }
  const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
  if (!deps.has(name)) bad.push(spec)
}
if (bad.length > 0) {
  console.error(`build: dist imports undeclared packages: ${[...new Set(bad)].join(', ')}`)
  process.exit(1)
}
if (!code.includes(`"${pkg.version}"`) && !code.includes(`'${pkg.version}'`)) {
  console.error('build: the bundled server version does not match package.json')
  process.exit(1)
}

const scan = spawnSync(process.execPath, [join(here, '..', '..', 'scripts', 'leak-scan.mjs'), dist], { stdio: 'inherit' })
if (scan.status !== 0) process.exit(1)
console.log(`build: ${outfile.slice(here.length + 1)} (${Math.round(code.length / 1024)} KiB)`)
