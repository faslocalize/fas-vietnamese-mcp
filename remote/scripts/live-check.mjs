#!/usr/bin/env node
// Live checks against the STAGING MCP Worker:
//   1. raw JSON-RPC over curl for every protocol revision the server speaks (2024-11-05, 2025-03-26, 2025-06-18,
//      2025-11-25 with the initialize handshake; 2026-07-28 with the per-request envelope),
//   2. the HTTP edges (405, 403 origin, 400 key in URL, 413, 415, landing page),
//   3. the MCP Inspector CLI (tools/list --strict, and tools/call audit_translation in both protocol eras).
//
//   node scripts/live-check.mjs --inspector-dir=DIR            free checks only (DIR has @modelcontextprotocol/inspector installed)
//   node scripts/live-check.mjs --inspector-dir=DIR --paid     ... + ONE tiny translate and ONE tiny job (created, then cancelled)
//   options: --url=https://...   (default the staging Worker)   --skip-inspector
//
// QA keys are read from ~/.secrets/fas-integrations-qa.json (prod.free, and prod.pro for --paid). A key only ever goes
// to curl in a config on stdin (`curl -K -`) or to the Inspector as an argument of a child process started without a
// shell; it is never printed. Every answer is checked for the keys and run through the repo's leak scan.
import { execFile, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(dirname(fileURLToPath(import.meta.url)))
const leakScan = join(here, '..', '..', 'scripts', 'leak-scan.mjs')
const argv = process.argv.slice(2)
const opt = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const BASE = (opt('url') ?? 'https://fas-mcp-staging.faslocalize.workers.dev').replace(/\/+$/, '')
const MCP = `${BASE}/mcp`
const paid = argv.includes('--paid')
const inspectorDir = opt('inspector-dir')
const skipInspector = argv.includes('--skip-inspector')

if (!/^https:\/\/[a-z0-9.-]+$/.test(BASE)) {
  console.error('live-check: --url must be an https origin')
  process.exit(2)
}

const KEY_RE = /^vl_(?:live|test)_[A-Za-z0-9]{32}$/
const qa = JSON.parse(readFileSync(join(homedir(), '.secrets', 'fas-integrations-qa.json'), 'utf8'))
const FREE = qa?.prod?.free
const PRO = qa?.prod?.pro
if (!KEY_RE.test(FREE ?? '') || (paid && !KEY_RE.test(PRO ?? ''))) {
  console.error('live-check: ~/.secrets/fas-integrations-qa.json is missing a prod key')
  process.exit(2)
}
const SECRETS = [FREE, PRO].filter((k) => typeof k === 'string' && k.length > 0)
const redact = (text) => SECRETS.reduce((t, k) => t.split(k).join('[key]'), String(text))

const work = mkdtempSync(join(tmpdir(), 'fas-mcp-live-'))
const bodiesDir = mkdtempSync(join(tmpdir(), 'fas-mcp-bodies-'))
const q = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
let n = 0
let passed = 0
let failed = 0

function check(label, ok, detail = '') {
  if (ok) {
    passed++
    console.log(`PASS ${label}`)
  } else {
    failed++
    console.log(`FAIL ${label}${detail ? `: ${redact(detail).slice(0, 400)}` : ''}`)
  }
}

/** One HTTP request through curl. `key` goes in the Authorization header via the stdin config. */
function request(label, { method = 'POST', url = MCP, body, rawBodyFile, headers = {}, key } = {}) {
  n++
  const outFile = join(work, `res-${n}.body`)
  const headFile = join(work, `res-${n}.headers`)
  const lines = [`url = ${q(url)}`, `request = ${q(method)}`, 'silent', 'show-error', `output = ${q(outFile)}`, `dump-header = ${q(headFile)}`, 'write-out = "%{http_code}"', 'max-time = 90']
  if (key) lines.push(`header = ${q(`Authorization: Bearer ${key}`)}`)
  for (const [k, v] of Object.entries(headers)) lines.push(`header = ${q(`${k}: ${v}`)}`)
  if (body !== undefined || rawBodyFile) {
    const file = rawBodyFile ?? join(work, `req-${n}.json`)
    if (!rawBodyFile) writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body))
    lines.push(`data-binary = ${q(`@${file}`)}`)
  }
  return new Promise((resolvePromise, reject) => {
    const child = spawn('curl', ['-K', '-'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('close', () => {
      let text = ''
      let rawHeaders = ''
      try {
        text = readFileSync(outFile, 'utf8')
        rawHeaders = readFileSync(headFile, 'utf8')
      } catch {
        // curl failed before it wrote anything
      }
      const headerMap = {}
      for (const line of rawHeaders.split(/\r?\n/)) {
        const i = line.indexOf(':')
        if (i > 0) headerMap[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
      }
      writeFileSync(join(bodiesDir, `${String(n).padStart(3, '0')}-${label.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.txt`), text)
      for (const secret of SECRETS) if (text.includes(secret) || rawHeaders.includes(secret)) check(`${label}: answer holds no key`, false, 'a key came back')
      let json
      try {
        json = JSON.parse(text)
      } catch {
        json = undefined
      }
      resolvePromise({ status: Number(out.trim()), headers: headerMap, text, json, curlError: err.trim() })
    })
    child.stdin.end(`${lines.join('\n')}\n`)
  })
}

const ACCEPT = 'application/json, text/event-stream'
let id = 1

function legacy(version, method, params, { key, extra = {} } = {}) {
  const headers = { 'Content-Type': 'application/json', Accept: ACCEPT, ...extra }
  if (version !== '2024-11-05') headers['MCP-Protocol-Version'] = version
  const isNote = method.startsWith('notifications/')
  const body = { jsonrpc: '2.0', ...(isNote ? {} : { id: id++ }), method, ...(params ? { params } : {}) }
  return request(`${version} ${method}${params?.name ? ` ${params.name}` : ''}${key ? ' (key)' : ''}`, { body, headers, key })
}

const MODERN = '2026-07-28'
function modern(method, params = {}, { key } = {}) {
  const headers = { 'Content-Type': 'application/json', Accept: ACCEPT, 'MCP-Protocol-Version': MODERN, 'Mcp-Method': method }
  if (method === 'tools/call') headers['Mcp-Name'] = params.name
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': MODERN,
    'io.modelcontextprotocol/clientInfo': { name: 'fas-live-check', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  }
  const body = { jsonrpc: '2.0', id: id++, method, params: { ...params, _meta } }
  return request(`${MODERN} ${method}${params.name ? ` ${params.name}` : ''}${key ? ' (key)' : ''}`, { body, headers, key })
}

const AUDIT_ARGS = {
  sourceLang: 'en',
  segments: [{ id: 'save', source: 'Save changes', target: 'Lưu thay đổi' }, { id: 'hello', source: 'Hello {name}', target: 'Xin chào' }],
}
const isJson = (r) => /^application\/json/.test(r.headers['content-type'] ?? '')

async function rawFlows() {
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
    const init = await legacy(version, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'fas-live-check', version: '1.0.0' } })
    check(`${version} initialize: 200 JSON`, init.status === 200 && isJson(init), `${init.status} ${init.headers['content-type']}`)
    check(`${version} initialize: version echoed`, init.json?.result?.protocolVersion === version, init.text.slice(0, 200))
    check(`${version} initialize: stateless (no session id)`, init.headers['mcp-session-id'] === undefined)
    const note = await legacy(version, 'notifications/initialized')
    check(`${version} notifications/initialized: 202`, note.status === 202, String(note.status))
    const list = await legacy(version, 'tools/list')
    check(`${version} tools/list without a key: 11 tools`, list.status === 200 && list.json?.result?.tools?.length === 11, list.text.slice(0, 200))
    const pub = await legacy(version, 'tools/call', { name: 'list_targets', arguments: {} })
    check(`${version} list_targets without a key`, pub.json?.result?.isError !== true && Array.isArray(pub.json?.result?.structuredContent?.targets), pub.text.slice(0, 200))
    check(`${version} list_targets: no prices`, !/cost/i.test(pub.text))
    const nokey = await legacy(version, 'tools/call', { name: 'audit_translation', arguments: AUDIT_ARGS })
    check(
      `${version} audit_translation without a key: HTTP 200 + tool error`,
      nokey.status === 200 && nokey.json?.result?.isError === true && /Authorization/.test(nokey.json?.result?.content?.[0]?.text ?? ''),
      `${nokey.status} ${nokey.text.slice(0, 200)}`,
    )
    const audit = await legacy(version, 'tools/call', { name: 'audit_translation', arguments: AUDIT_ARGS }, { key: FREE })
    const sc = audit.json?.result?.structuredContent
    check(`${version} audit_translation with the Free key`, audit.json?.result?.isError !== true && sc?.summary?.segments === 2, audit.text.slice(0, 300))
  }

  const discover = await modern('server/discover')
  check(`${MODERN} server/discover: 200 JSON`, discover.status === 200 && isJson(discover) && /faslocalize-vietnamese-api/.test(discover.text), `${discover.status} ${discover.text.slice(0, 200)}`)
  const list = await modern('tools/list')
  check(`${MODERN} tools/list: 11 tools`, list.json?.result?.tools?.length === 11, list.text.slice(0, 200))
  const nokey = await modern('tools/call', { name: 'get_usage', arguments: {} })
  check(`${MODERN} get_usage without a key: tool error`, nokey.status === 200 && nokey.json?.result?.isError === true, nokey.text.slice(0, 200))
  const audit = await modern('tools/call', { name: 'audit_translation', arguments: AUDIT_ARGS }, { key: FREE })
  check(`${MODERN} audit_translation with the Free key`, audit.json?.result?.isError !== true && audit.json?.result?.structuredContent?.summary?.segments === 2, audit.text.slice(0, 300))
  const usage = await modern('tools/call', { name: 'get_usage', arguments: {} }, { key: FREE })
  check(`${MODERN} get_usage with the Free key`, usage.json?.result?.isError !== true && !/tenant|costUsd/i.test(usage.text), usage.text.slice(0, 300))
  const scope = await modern('tools/call', { name: 'translate_to_vietnamese', arguments: { sourceLang: 'en', segments: [{ id: 'a', source: 'Save' }] } }, { key: FREE })
  const scopeText = scope.json?.result?.content?.[0]?.text ?? ''
  check(`${MODERN} translate with the Free key: scope tool error with request id`, scope.json?.result?.isError === true && /Request id:/.test(scopeText), scopeText.slice(0, 300))
  const badVersion = await request('unsupported protocol version', {
    body: { jsonrpc: '2.0', id: id++, method: 'tools/list' },
    headers: { 'Content-Type': 'application/json', Accept: ACCEPT, 'MCP-Protocol-Version': '1999-01-01' },
  })
  check('unsupported MCP-Protocol-Version: 400', badVersion.status === 400, `${badVersion.status} ${badVersion.text.slice(0, 200)}`)
}

async function edges() {
  const landing = await request('landing', { method: 'GET', url: `${BASE}/` })
  check('GET /: 200 text/plain', landing.status === 200 && /^text\/plain/.test(landing.headers['content-type'] ?? '') && landing.text.includes('/mcp'))
  for (const method of ['GET', 'DELETE']) {
    const r = await request(`${method} /mcp`, { method })
    check(`${method} /mcp: 405`, r.status === 405, String(r.status))
  }
  const origin = await request('foreign origin', { body: { jsonrpc: '2.0', id: id++, method: 'tools/list' }, headers: { 'Content-Type': 'application/json', Accept: ACCEPT, Origin: 'https://evil.example.com' } })
  check('foreign Origin: 403', origin.status === 403, String(origin.status))
  const dummyKey = `vl_test_${'A'.repeat(32)}`
  const inUrl = await request('key in URL', { url: `${MCP}?api_key=${dummyKey}`, body: { jsonrpc: '2.0', id: id++, method: 'tools/list' }, headers: { 'Content-Type': 'application/json', Accept: ACCEPT } })
  check('key in the query string: 400, not echoed', inUrl.status === 400 && !inUrl.text.includes(dummyKey), String(inUrl.status))
  const bigFile = join(work, 'big.json')
  writeFileSync(bigFile, JSON.stringify({ jsonrpc: '2.0', id: id++, method: 'tools/list', params: { pad: 'x'.repeat(1_100_000) } }))
  const big = await request('big body', { rawBodyFile: bigFile, headers: { 'Content-Type': 'application/json', Accept: ACCEPT } })
  check('1.1 MB body: 413', big.status === 413, String(big.status))
  const form = await request('form body', { body: 'a=1', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: ACCEPT } })
  check('non-JSON Content-Type: 415', form.status === 415, String(form.status))
  const sec = await request('security headers', { body: { jsonrpc: '2.0', id: id++, method: 'tools/list' }, headers: { 'Content-Type': 'application/json', Accept: ACCEPT } })
  check('security headers', sec.headers['x-content-type-options'] === 'nosniff' && sec.headers['access-control-allow-origin'] === undefined)
}

async function paidCalls() {
  const tr = await modern('tools/call', { name: 'translate_to_vietnamese', arguments: { sourceLang: 'en', segments: [{ id: 'a', source: 'Save' }] } }, { key: PRO })
  const sc = tr.json?.result?.structuredContent
  check('PAID translate_to_vietnamese (1 word, Pro key)', tr.json?.result?.isError !== true && typeof sc?.segments?.[0]?.target === 'string', tr.text.slice(0, 300))
  check('PAID translate: no engine details', !/providersUsed|"model"|costUsd|tenant/i.test(tr.text))
  const job = await legacy('2025-11-25', 'tools/call', { name: 'create_translation_job', arguments: { sourceLang: 'en', segments: [{ id: 'a', source: 'Cancel' }] } }, { key: PRO })
  const jobId = job.json?.result?.structuredContent?.jobId
  check('PAID create_translation_job (1 word, Pro key)', job.json?.result?.isError !== true && /^job_/.test(jobId ?? ''), job.text.slice(0, 300))
  if (jobId) {
    const cancel = await legacy('2025-11-25', 'tools/call', { name: 'cancel_translation_job', arguments: { jobId } }, { key: PRO })
    const text = cancel.json?.result?.content?.[0]?.text ?? ''
    // A one-word job may finish before the cancel lands; the API then answers a conflict, which is a tool error.
    check('PAID cancel_translation_job answered', cancel.status === 200 && (cancel.json?.result?.isError !== true || /conflict|finished|completed|cannot/i.test(text)), cancel.text.slice(0, 300))
    const get = await legacy('2025-11-25', 'tools/call', { name: 'get_translation_job', arguments: { jobId } }, { key: PRO })
    check('PAID get_translation_job', get.json?.result?.isError !== true && get.json?.result?.structuredContent?.jobId === jobId, get.text.slice(0, 300))
  }
}

function inspector(label, args) {
  return new Promise((resolvePromise) => {
    const pkg = JSON.parse(readFileSync(join(inspectorDir, 'node_modules', '@modelcontextprotocol', 'inspector', 'package.json'), 'utf8'))
    const bin = resolve(inspectorDir, 'node_modules', '@modelcontextprotocol', 'inspector', pkg.bin['mcp-inspector'])
    execFile(process.execPath, [bin, '--cli', ...args], { timeout: 120_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      n++
      writeFileSync(join(bodiesDir, `${String(n).padStart(3, '0')}-inspector-${label.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.txt`), stdout)
      for (const secret of SECRETS) if (stdout.includes(secret) || stderr.includes(secret)) check(`inspector ${label}: output holds no key`, false)
      resolvePromise({ code: error ? (error.code ?? 1) : 0, stdout, stderr: redact(stderr) })
    })
  })
}

async function inspectorChecks() {
  const list = await inspector('tools-list', [MCP, '--transport', 'http', '--method', 'tools/list'])
  let tools = []
  try {
    tools = JSON.parse(list.stdout).tools ?? []
  } catch {
    // reported below
  }
  check('Inspector CLI tools/list (no key): 11 tools', list.code === 0 && tools.length === 11, `${list.code} ${list.stderr.slice(0, 300)}`)
  const strict = await inspector('tools-list-strict', [MCP, '--transport', 'http', '--method', 'tools/list', '--strict'])
  check('Inspector CLI tools/list --strict: no portability errors', strict.code === 0, `${strict.code} ${strict.stderr.slice(0, 500)}`)
  for (const era of ['legacy', 'modern']) {
    const call = await inspector(`audit-${era}`, [
      MCP,
      '--transport', 'http',
      '--protocol-era', era,
      '--header', `Authorization: Bearer ${FREE}`,
      '--method', 'tools/call',
      '--tool-name', 'audit_translation',
      '--tool-args-json', JSON.stringify(AUDIT_ARGS),
    ])
    let result
    try {
      result = JSON.parse(call.stdout)
    } catch {
      result = undefined
    }
    check(`Inspector CLI tools/call audit_translation (${era}, Free key)`, call.code === 0 && result?.isError !== true && result?.structuredContent?.summary?.segments === 2, `${call.code} ${call.stderr.slice(0, 300)} ${redact(call.stdout).slice(0, 300)}`)
  }
}

try {
  await edges()
  await rawFlows()
  if (paid) await paidCalls()
  if (!skipInspector) {
    if (!inspectorDir) check('Inspector CLI', false, 'pass --inspector-dir=DIR (or --skip-inspector)')
    else await inspectorChecks()
  }
  const scan = spawnSync(process.execPath, [leakScan, bodiesDir], { encoding: 'utf8' })
  check('leak scan of every answer', scan.status === 0, `${scan.stdout}${scan.stderr}`)
} finally {
  rmSync(work, { recursive: true, force: true })
  rmSync(bodiesDir, { recursive: true, force: true })
}
console.log(`\nlive-check ${BASE}: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
