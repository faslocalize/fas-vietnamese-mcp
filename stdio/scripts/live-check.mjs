#!/usr/bin/env node
// Live check of the npm package as users get it: build, `npm pack`, install the tarball into an empty folder, then
// drive the installed server over stdio with the MCP Inspector CLI against the live FAS API.
//
//   node scripts/live-check.mjs --inspector-dir=DIR     (DIR has @modelcontextprotocol/inspector installed)
//   options: --no-build (use the existing dist/)
//
// The Free QA key is read from ~/.secrets/fas-integrations-qa.json (prod.free) and handed to the Inspector as a child
// process argument (`-e FAS_API_KEY=...`, no shell); it is never printed. Only audit calls are made (no paid calls).
// Every output is checked for the key and run through the repo's leak scan.
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(dirname(fileURLToPath(import.meta.url)))
const leakScan = join(here, '..', '..', 'scripts', 'leak-scan.mjs')
const argv = process.argv.slice(2)
const opt = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const inspectorDir = opt('inspector-dir')
if (!inspectorDir) {
  console.error('live-check: pass --inspector-dir=DIR')
  process.exit(2)
}
const qa = JSON.parse(readFileSync(join(homedir(), '.secrets', 'fas-integrations-qa.json'), 'utf8'))
const FREE = qa?.prod?.free
if (!/^vl_(?:live|test)_[A-Za-z0-9]{32}$/.test(FREE ?? '')) {
  console.error('live-check: prod.free is missing from ~/.secrets/fas-integrations-qa.json')
  process.exit(2)
}
const redact = (text) => String(text).split(FREE).join('[key]')
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))

let passed = 0
let failed = 0
function check(label, ok, detail = '') {
  if (ok) {
    passed++
    console.log(`PASS ${label}`)
  } else {
    failed++
    console.log(`FAIL ${label}${detail ? `: ${redact(detail).slice(0, 500)}` : ''}`)
  }
}

const work = mkdtempSync(join(tmpdir(), 'fas-mcp-stdio-live-'))
const outputs = join(work, 'outputs')
mkdirSync(outputs)
// npm through node itself when its CLI sits next to node (no shell, so paths with spaces are safe); else the npm on PATH.
const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
const npm = (args, cwd) =>
  existsSync(npmCli)
    ? execFileSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    : execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

try {
  // 1. Build and pack.
  if (!argv.includes('--no-build')) execFileSync(process.execPath, [join(here, 'scripts', 'build.mjs')], { stdio: 'inherit' })
  const packDir = join(work, 'pack')
  mkdirSync(packDir)
  const packed = JSON.parse(npm(['pack', '--json', '--ignore-scripts', '--pack-destination', packDir], here))[0]
  const files = packed.files.map((f) => f.path).sort()
  check('tarball holds only dist/index.js, README.md, LICENSE, package.json', JSON.stringify(files) === JSON.stringify(['LICENSE', 'README.md', 'dist/index.js', 'package.json']), files.join(', '))
  const tarball = join(packDir, packed.filename)
  const unpacked = join(work, 'unpacked')
  mkdirSync(unpacked)
  // Relative paths: GNU tar reads "C:..." as a remote host.
  execFileSync('tar', ['-xzf', join('pack', packed.filename), '-C', 'unpacked'], { cwd: work })
  const scanPkg = spawnSync(process.execPath, [leakScan, join(unpacked, 'package')], { encoding: 'utf8' })
  check('leak scan of the unpacked tarball', scanPkg.status === 0, scanPkg.stdout + scanPkg.stderr)

  // 2. Install the tarball into an empty folder, as a user would get it from the registry.
  const install = join(work, 'install')
  mkdirSync(install)
  writeFileSync(join(install, 'package.json'), '{"private":true}')
  npm(['install', tarball, '--no-audit', '--no-fund', '--loglevel=error'], install)
  const installedBin = join(install, 'node_modules', '@faslocalize', 'mcp', 'dist', 'index.js')
  const version = execFileSync(process.execPath, [installedBin, '--version'], { encoding: 'utf8' }).trim()
  check(`installed bin reports ${pkg.version}`, version === pkg.version, version)
  const sdkCopies = readdirSync(join(install, 'node_modules', '@modelcontextprotocol'))
  check('one SDK package installed (server + its core)', sdkCopies.includes('server'), sdkCopies.join(','))

  // 3. A small project with a locale pair, and a file outside it.
  const project = join(work, 'project')
  mkdirSync(join(project, 'locales'), { recursive: true })
  writeFileSync(join(project, 'locales', 'en.json'), JSON.stringify({ save: 'Save changes', hello: 'Hello {name}', bye: 'Goodbye' }, null, 2))
  writeFileSync(join(project, 'locales', 'vi.json'), JSON.stringify({ save: 'Lưu thay đổi', hello: 'Xin chào' }, null, 2))
  writeFileSync(join(work, 'outside.json'), '{"secret":"x"}')

  const inspectorPkg = JSON.parse(readFileSync(join(inspectorDir, 'node_modules', '@modelcontextprotocol', 'inspector', 'package.json'), 'utf8'))
  const inspectorBin = resolve(inspectorDir, 'node_modules', '@modelcontextprotocol', 'inspector', inspectorPkg.bin['mcp-inspector'])
  let n = 0
  const inspector = (label, { key = false, method, tool, args } = {}) =>
    new Promise((done) => {
      const cli = [inspectorBin, '--cli', '--transport', 'stdio', '--cwd', project]
      if (key) cli.push('-e', `FAS_API_KEY=${FREE}`)
      cli.push('--method', method)
      if (tool) cli.push('--tool-name', tool, '--tool-args-json', JSON.stringify(args ?? {}))
      if (method === 'tools/list') cli.push('--strict')
      cli.push(process.execPath, installedBin)
      execFile(process.execPath, cli, { timeout: 120_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        n++
        writeFileSync(join(outputs, `${String(n).padStart(2, '0')}-${label.replace(/[^a-z0-9]+/gi, '-')}.txt`), stdout)
        if (stdout.includes(FREE) || stderr.includes(FREE)) check(`${label}: output holds no key`, false)
        let json
        try {
          json = JSON.parse(stdout)
        } catch {
          json = undefined
        }
        done({ code: error ? (error.code ?? 1) : 0, json, stdout, stderr: redact(stderr) })
      })
    })

  const list = await inspector('tools-list', { method: 'tools/list' })
  const names = (list.json?.tools ?? []).map((t) => t.name)
  check('Inspector stdio tools/list --strict: 12 tools incl. audit_file', list.code === 0 && names.length === 12 && names.includes('audit_file'), `${list.code} ${list.stderr.slice(0, 400)}`)

  const nokey = await inspector('usage-no-key', { method: 'tools/call', tool: 'get_usage', args: {} })
  check('get_usage without FAS_API_KEY: tool error naming FAS_API_KEY', nokey.json?.isError === true && /FAS_API_KEY/.test(nokey.json?.content?.[0]?.text ?? ''), nokey.stdout.slice(0, 300))

  const rules = await inspector('list-rules', { method: 'tools/call', tool: 'list_rules', args: { limit: 3 } })
  check('list_rules without a key', rules.json?.isError !== true && Array.isArray(rules.json?.structuredContent?.rules), rules.stdout.slice(0, 300))

  const audit = await inspector('audit-translation', {
    key: true,
    method: 'tools/call',
    tool: 'audit_translation',
    args: { segments: [{ id: 'hello', source: 'Hello {name}', target: 'Xin chào' }] },
  })
  const sc = audit.json?.structuredContent
  check('audit_translation with the Free key (live API)', audit.json?.isError !== true && sc?.summary?.segments === 1, `${audit.code} ${audit.stdout.slice(0, 300)} ${audit.stderr.slice(0, 200)}`)

  const file = await inspector('audit-file', { key: true, method: 'tools/call', tool: 'audit_file', args: { targetPath: 'locales/vi.json' } })
  const fsc = file.json?.structuredContent
  check(
    'audit_file locales/vi.json with the Free key (live API)',
    file.json?.isError !== true && fsc?.sourcePath === 'locales/en.json' && fsc?.segmentsAudited === 2 && fsc?.missingInTarget?.count === 1,
    `${file.code} ${file.stdout.slice(0, 400)}`,
  )
  check('audit_file reports issues with key and line', (fsc?.issues ?? []).some((i) => i.key === 'hello' && typeof i.line === 'number'), JSON.stringify(fsc?.issues ?? []).slice(0, 300))

  const escape = await inspector('audit-file-outside', { key: true, method: 'tools/call', tool: 'audit_file', args: { targetPath: '../outside.json' } })
  check('audit_file refuses a file outside the project', escape.json?.isError === true, escape.stdout.slice(0, 300))
  const dot = await inspector('audit-file-dotfile', { key: true, method: 'tools/call', tool: 'audit_file', args: { targetPath: '.env' } })
  check('audit_file refuses a dotfile', dot.json?.isError === true, dot.stdout.slice(0, 300))

  const scan = spawnSync(process.execPath, [leakScan, outputs], { encoding: 'utf8' })
  check('leak scan of every output', scan.status === 0, scan.stdout + scan.stderr)
} finally {
  rmSync(work, { recursive: true, force: true })
}
console.log(`\nlive-check @faslocalize/mcp ${pkg.version}: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
