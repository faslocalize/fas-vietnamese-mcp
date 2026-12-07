// faslocalize-mcp: the FAS Vietnamese API as a local MCP server over stdio.
//
// Same tools as the remote server (https://mcp.faslocalize.com/mcp), plus audit_file, which reads a locale file on
// this computer. The key comes from the FAS_API_KEY environment variable and is sent only to the FAS API.
// stdout carries MCP messages only; notes go to stderr and never contain the key.
import { normalizeBaseUrl } from '../../../packages/client/src/index.js'
import { createFasMcpServer, keyFromValue, SERVER_VERSION } from '../../core/src/index.js'
import { serveStdio } from '../../core/src/stdio.js'
import { registerAuditFile } from './audit-file.js'
import { currentPlatform, loadRoots } from './files.js'

const DEFAULT_API = 'https://api.faslocalize.com'

const HELP = `faslocalize-mcp ${SERVER_VERSION}: MCP server for the FAS Vietnamese API (stdio).

Run it from an MCP client, not by hand. Environment:
  FAS_API_KEY     your FAS API key (vl_live_...). Without it only list_languages, list_targets and list_rules work.
  FAS_MCP_ROOTS   extra folders audit_file may read, separated by "${process.platform === 'win32' ? ';' : ':'}".
                  The working directory is always allowed (unless it is a filesystem root or your home folder).
  FAS_API_URL     API address (default ${DEFAULT_API}).

Docs and keys: https://faslocalize.com/developers
`

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${SERVER_VERSION}\n`)
    return
  }
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP)
    return
  }

  const key = keyFromValue(process.env['FAS_API_KEY'])
  let baseUrl: string
  try {
    baseUrl = normalizeBaseUrl((process.env['FAS_API_URL'] ?? '').trim() || DEFAULT_API)
  } catch {
    process.stderr.write('faslocalize-mcp: FAS_API_URL must be an https address with no query string or credentials.\n')
    process.exit(2)
  }
  const platform = currentPlatform()
  const roots = await loadRoots(platform)

  if (key.status === 'malformed') process.stderr.write('faslocalize-mcp: FAS_API_KEY is set but is not a FAS API key (vl_live_...); keyed tools will ask for one.\n')
  if (key.status === 'missing') process.stderr.write('faslocalize-mcp: FAS_API_KEY is not set; only the list_* tools will work.\n')
  for (const s of roots.skipped) process.stderr.write(`faslocalize-mcp: not reading files from ${s.entry === 'working directory' ? 'the working directory' : 'one FAS_MCP_ROOTS entry'}: ${s.reason}.\n`)
  if (roots.roots.length === 0) process.stderr.write('faslocalize-mcp: audit_file has no folder to read; start the server from your project folder or set FAS_MCP_ROOTS.\n')

  const handle = serveStdio(
    () =>
      createFasMcpServer({
        key,
        keySource: 'env',
        userAgent: `faslocalize-mcp/${SERVER_VERSION}`,
        baseUrl,
        extraTools: (server, context) => registerAuditFile(server, context, roots),
      }),
    { onerror: (err) => process.stderr.write(`faslocalize-mcp: ${err.name}\n`) },
  )
  const stop = () => {
    void handle.close().finally(() => process.exit(0))
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

main().catch((err: unknown) => {
  process.stderr.write(`faslocalize-mcp: could not start (${err instanceof Error ? err.name : 'error'}).\n`)
  process.exit(1)
})
