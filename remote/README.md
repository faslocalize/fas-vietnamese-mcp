# FAS Vietnamese API: remote MCP server

A Cloudflare Worker that serves the FAS MCP tools over MCP Streamable HTTP at **`https://mcp.faslocalize.com/mcp`**.
It is a thin client: each request gets a fresh MCP server from the shared tool set ([`../core`](../core)) holding only
that request's key, and every tool calls `https://api.faslocalize.com` with it. The Worker has no key of its own and
stores nothing.

- Stateless Streamable HTTP, answered with JSON (no streams, no sessions). `GET` and `DELETE` on `/mcp` answer 405.
- Protocol revisions: 2026-07-28 (`server/discover` and the per-request envelope) and the 2025-era revisions with the
  `initialize` handshake (2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05).
- Key: `Authorization: Bearer vl_live_...` (or `X-API-Key`), passed through to the API. **A missing key is never an
  HTTP 401**: `tools/list` and the `list_*` tools work without one, and a tool that needs a key answers with a tool error
  that explains how to add it.
- `GET /` answers a short plain-text note.

## Use it from your client

Get a key at <https://faslocalize.com/developers> (the Free plan covers audits).

### Claude Code

```sh
claude mcp add --transport http fas-vietnamese https://mcp.faslocalize.com/mcp --header "Authorization: Bearer vl_live_your_key"
```

### Claude Desktop

Claude Desktop's custom connectors (Settings > Connectors > Add custom connector) cannot send an API-key header, so a
connector to `https://mcp.faslocalize.com/mcp` only gets the `list_*` tools. For the full tool set (and `audit_file`)
use the local package: see [`../stdio/README.md`](../stdio/README.md#claude-desktop).

### VS Code

`.vscode/mcp.json`:

```json
{
  "inputs": [{ "type": "promptString", "id": "fas-api-key", "description": "FAS API key", "password": true }],
  "servers": {
    "fas-vietnamese": {
      "type": "http",
      "url": "https://mcp.faslocalize.com/mcp",
      "headers": { "Authorization": "Bearer ${input:fas-api-key}" }
    }
  }
}
```

### Cursor

`~/.cursor/mcp.json` or `.cursor/mcp.json`, with `FAS_API_KEY` set in your environment:

```json
{
  "mcpServers": {
    "fas-vietnamese": {
      "url": "https://mcp.faslocalize.com/mcp",
      "headers": { "Authorization": "Bearer ${env:FAS_API_KEY}" }
    }
  }
}
```

### ChatGPT

Settings > Apps & Connectors > Advanced settings > Developer mode, then create a connector with the URL
`https://mcp.faslocalize.com/mcp` and no authentication. ChatGPT connectors cannot send an API key, so only
`list_languages`, `list_targets` and `list_rules` work there.

### Other clients

Any Streamable HTTP client: URL `https://mcp.faslocalize.com/mcp`, header `Authorization: Bearer <your key>`. Clients
that only run local (stdio) servers can use `npx -y @faslocalize/mcp` (see [`../stdio`](../stdio)).

## Tools

The shared set from [`../core`](../core/README.md#tools): `list_languages`, `list_targets`, `list_rules` (no key),
`audit_translation` (every plan), `score_translation`, `translate_to_vietnamese`, `create_translation_job`,
`get_translation_job`, `cancel_translation_job`, `tm_query`, `get_usage`.

## Protection

| | |
| --- | --- |
| Host | Only the hosts in `ALLOWED_HOSTS` (DNS-rebinding protection); others get 403. |
| Origin | No `Origin` header (desktop and server clients): allowed. A browser `Origin` must be an https origin whose host is in `ALLOWED_ORIGINS` (empty in staging and production), else 403. |
| Body | At most 1 MiB (413 before parsing); `Content-Type: application/json` only (415). |
| Key in the URL | Any credential-looking query parameter is refused with 400 (keys in URLs end up in logs). |
| Rate limits | `RL_ANON`: 60 requests a minute per IP for every request, with or without a key (a made-up key does not buy a fresh bucket). `RL_KEY`: also 300 a minute per key (counted on a hash of the key). The token a request pays on arrival covers one call to the FAS API; every further call made while answering it (JSON-RPC batch entries, retries) pays one more token, and is answered with a `rate_limited` tool error without reaching the API when none is left. 429 with `Retry-After: 60`. The API applies its own per-key limits too. |
| Public answers | `list_languages`, `list_targets` and `list_rules` are answered from a cache in the Worker (fresh for 5 minutes; a copy up to an hour old is served when the API refuses or fails), and identical calls that arrive together share one API call. Every MCP user shares the Worker's outgoing address, so this keeps one caller from using up the API's keyless allowance for everybody. `RL_PUBLIC`: at most 30 cache misses a minute for the whole Worker (per Cloudflare location). |
| API address | `FAS_API_URL` may only be `https://api.faslocalize.com`; anything else makes the Worker answer 503. |
| Logs | The Worker logs only its own error lines (no keys, headers, addresses or bodies). Invocation logs and traces are off in `wrangler.jsonc` because they can record request headers. |
| Headers | `nosniff`, `no-referrer`, `DENY` framing, `default-src 'none'` CSP, `Cache-Control: no-store` (the static landing page is cacheable). |

## Develop

```sh
npm test                 # vitest, one fork (uses the shared tool set's node_modules in ../core)
npm run typecheck
npm run leak-scan
npx wrangler dev         # http://localhost:8787/mcp (top-level config: local hosts, Inspector UI origin allowed)
```

`../core` must have its dependencies installed (`cd ../core && npm ci`); the Worker bundles the SDK from there.

## Deploy

Staging (workers.dev, no custom domain):

```sh
npx wrangler deploy --env staging      # https://fas-mcp-staging.faslocalize.workers.dev/mcp
node scripts/live-check.mjs --inspector-dir=<dir with @modelcontextprotocol/inspector installed>
```

`live-check.mjs` reads the QA keys from `~/.secrets/fas-integrations-qa.json` and runs: raw JSON-RPC flows for every
protocol revision, the HTTP edge cases, and the MCP Inspector CLI (`tools/list --strict`, and `tools/call
audit_translation` in both protocol eras). `--paid` adds one one-word translation and one one-word job (cancelled).
Keys go to curl on stdin and to the Inspector as child-process arguments; they are never printed, and every answer is
leak-scanned.

Production (operator only):

```sh
npx wrangler deploy --env production   # Worker fas-mcp on the custom domain mcp.faslocalize.com
```

This creates the `mcp.faslocalize.com` custom domain (DNS record and certificate) in the faslocalize.com zone. No
secrets are needed. Then run the live check against it:
`node scripts/live-check.mjs --url=https://mcp.faslocalize.com --inspector-dir=...`.

## License

MIT. Copyright (c) 2026 FAS Localize.
