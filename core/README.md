# FAS MCP core: the shared tool set

The FAS Vietnamese API tools for MCP, defined once and served by both FAS MCP servers:

- [`../remote`](../remote): the hosted server at `https://mcp.faslocalize.com/mcp` (Cloudflare Worker, Streamable HTTP);
- [`../stdio`](../stdio): the npm package `@faslocalize/mcp` (`npx -y @faslocalize/mcp`), which adds `audit_file`.

This folder is private (not published). It is a thin client: every tool calls the FAS API through
[`packages/client`](../../packages/client) with the caller's own key, and nothing else.

## Use it from your client

You do not install this folder; install one of the servers:

| Client | Remote (`https://mcp.faslocalize.com/mcp`) | Local (`npx -y @faslocalize/mcp`) |
| --- | --- | --- |
| Claude Code | `claude mcp add --transport http fas-vietnamese <url> --header "Authorization: Bearer <key>"` | `claude mcp add fas-vietnamese --env FAS_API_KEY=<key> -- npx -y @faslocalize/mcp` |
| Claude Desktop | custom connector: `list_*` tools only (no key header) | `claude_desktop_config.json`, see [stdio](../stdio/README.md#claude-desktop) |
| VS Code | `.vscode/mcp.json`, type `http`, see [remote](../remote/README.md#vs-code) | `.vscode/mcp.json`, type `stdio`, see [stdio](../stdio/README.md#vs-code) |
| Cursor | `mcp.json` with `url` and `headers`, see [remote](../remote/README.md#cursor) | `mcp.json` with `command`, see [stdio](../stdio/README.md#cursor) |
| ChatGPT | developer-mode connector, no auth: `list_*` tools only | not supported (no local servers) |
| Other | URL + `Authorization: Bearer <key>` | command `npx -y @faslocalize/mcp`, env `FAS_API_KEY` |

## Tools

| Tool | Key | API call | Annotations |
| --- | --- | --- | --- |
| `list_languages` | no | `GET /v1/languages` | read-only, idempotent |
| `list_targets` | no | `GET /v1/targets` | read-only, idempotent |
| `list_rules` | no | `GET /v1/rules` (paged here) | read-only, idempotent |
| `audit_translation` | any plan | `POST /v1/audit` | read-only, idempotent |
| `score_translation` | paid | `POST /v1/score` | read-only, idempotent |
| `translate_to_vietnamese` | paid | `POST /v1/translate` | not read-only, idempotent (derived Idempotency-Key) |
| `create_translation_job` | paid | `POST /v1/jobs` | not read-only, idempotent (derived Idempotency-Key) |
| `get_translation_job` | paid | `GET /v1/jobs/{id}` | read-only, idempotent |
| `cancel_translation_job` | paid | `DELETE /v1/jobs/{id}` | destructive, idempotent |
| `tm_query` | paid | `POST /v1/tm/query` | read-only, idempotent |
| `get_usage` | any plan | `GET /v1/usage` | read-only, idempotent |

`openWorldHint` is false for every tool: they only talk to the FAS API.

## Rules the tool set keeps

- **Inputs** are strict JSON Schemas (zod 4, `additionalProperties: false`) with hard limits (`LIMITS` in
  `src/schemas.ts`): segment counts, characters per text and per call, id formats, no control characters in ids. Bad
  input is a tool error before any API call. `maxToolInputElements` caps the size of any argument tree.
- **Outputs** are curated: every tool has an `outputSchema` and returns `structuredContent` plus the same JSON as text.
  Only fields a caller needs are copied (`src/shape.ts`), with lengths capped; internal fields of the API (engine
  details, cost figures, account ids, metering notes) are dropped, and beta targets carry no prices.
- **Errors** are always tool results with `isError: true`, never protocol errors or HTTP 401s: the API's message, its
  error code, the request id, and a hint (for example "the Free plan includes audits only"). Text is run through the
  client's secret redaction and stripped of control and bidi characters; the key is never echoed.
- **Missing key**: a tool that needs one answers with a tool error naming the `Authorization` header (remote) or
  `FAS_API_KEY` (stdio) and where to get a key; the `list_*` tools never send a key.
- **Idempotency**: translate and job creation send an `Idempotency-Key` derived from SHA-256 of the key and the request
  body, so a client retry is answered from the API's 24-hour replay store instead of being billed twice. Callers may
  pass their own `idempotencyKey`.
- **Descriptions** are plain English and name no engine or vendor.

## Layout

```
src/server.ts   createFasMcpServer(): McpServer with the tools, server info and instructions
src/tools.ts    the 11 tools
src/schemas.ts  input and output schemas, LIMITS
src/shape.ts    API answer -> curated output
src/errors.ts   tool errors, redaction
src/key.ts      reading a key from headers or an environment variable
src/http.ts     SDK re-exports for the Worker (one SDK copy)
src/stdio.ts    SDK stdio re-exports for the npm package (Node only)
```

## Develop

```sh
npm ci --ignore-scripts
npm test            # vitest, one fork
npm run typecheck
npm run leak-scan
```

The SDK is `@modelcontextprotocol/server` 2.4.0 and zod 4.6.7, pinned exactly; the stdio package pins the same
versions (a test checks).

## License

MIT. Copyright (c) 2026 FAS Localize.
