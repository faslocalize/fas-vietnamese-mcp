# @faslocalize/mcp

MCP server for the [FAS Vietnamese API](https://faslocalize.com/developers): audit, score and translate into Vietnamese
from Claude Code, Claude Desktop, VS Code, Cursor and any other MCP client, and audit the locale files of the project
you are working on.

- **Audit on every plan, including Free.** Diacritics, placeholders and markup, numbers and dates, terminology,
  punctuation, capitalisation, length and consistency, each issue with a rule id, a citation and a suggestion.
- **Local files.** `audit_file` reads a translated locale file (JSON, ARB, PO, XLIFF, Android XML, `.strings`,
  `.xcstrings`, CSV) and its source file, and reports issues with the key and line, plus missing, untranslated and
  extra keys.
- **Thin client.** Every tool calls `https://api.faslocalize.com` with your own key. Nothing else is contacted.

Prefer no install? The same tools (without `audit_file`) are served at `https://mcp.faslocalize.com/mcp`; see
[Remote server](#remote-server).

## Get a key

Create a key at <https://faslocalize.com/developers>. The Free plan covers audits; translation, scoring and jobs need a
paid plan. Keep the key in your client's secret store or an environment variable, never in a file you commit.

## Set up your client

Requires Node.js 20 or later. The server reads the key from `FAS_API_KEY`.

### Claude Code

```sh
claude mcp add fas-vietnamese --env FAS_API_KEY=vl_live_your_key -- npx -y @faslocalize/mcp
```

Claude Code starts the server in your project folder, so `audit_file` can read the project's locale files.

### Claude Desktop

Settings > Developer > Edit Config, then add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "fas-vietnamese": {
      "command": "npx",
      "args": ["-y", "@faslocalize/mcp"],
      "env": {
        "FAS_API_KEY": "vl_live_your_key",
        "FAS_MCP_ROOTS": "/home/you/projects/my-app"
      }
    }
  }
}
```

Claude Desktop does not start servers in a project folder, so list the folders `audit_file` may read in
`FAS_MCP_ROOTS` (on Windows, for example `"D:\\work\\my-app"`; separate several with `;` on Windows and `:` elsewhere).
Restart Claude Desktop after editing.

### VS Code

`.vscode/mcp.json` in your workspace (VS Code asks for the key once and stores it securely):

```json
{
  "inputs": [{ "type": "promptString", "id": "fas-api-key", "description": "FAS API key", "password": true }],
  "servers": {
    "fas-vietnamese": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@faslocalize/mcp"],
      "env": { "FAS_API_KEY": "${input:fas-api-key}", "FAS_MCP_ROOTS": "${workspaceFolder}" }
    }
  }
}
```

### Cursor

`~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project), with `FAS_API_KEY` set in your environment:

```json
{
  "mcpServers": {
    "fas-vietnamese": {
      "command": "npx",
      "args": ["-y", "@faslocalize/mcp"],
      "env": { "FAS_API_KEY": "${env:FAS_API_KEY}", "FAS_MCP_ROOTS": "${workspaceFolder}" }
    }
  }
}
```

### ChatGPT and other clients

Any client that runs stdio servers: command `npx`, arguments `-y @faslocalize/mcp`, environment `FAS_API_KEY` (and
`FAS_MCP_ROOTS` if the client does not start servers in your project folder).

ChatGPT runs no local servers: add the remote server instead (see below).

## Remote server

`https://mcp.faslocalize.com/mcp` (Streamable HTTP) serves the same tools except `audit_file`, with your key in the
`Authorization: Bearer vl_live_...` header:

```sh
claude mcp add --transport http fas-vietnamese https://mcp.faslocalize.com/mcp --header "Authorization: Bearer vl_live_your_key"
```

Clients that cannot send a header (ChatGPT connectors, Claude custom connectors) can add the URL without
authentication; then only `list_languages`, `list_targets` and `list_rules` work.

## Tools

| Tool | Key | What it does |
| --- | --- | --- |
| `list_languages` | no | Source languages the API translates and audits from. |
| `list_targets` | no | Target languages: Vietnamese, and beta targets for enabled keys. |
| `list_rules` | no | The rule catalogue with citations (filter by layer, profile, severity and more, or look up rule ids; paged). |
| `audit_translation` | Free | Audit up to 200 source/target pairs. |
| `audit_file` | Free | Audit a local locale file against its source file (this package only). |
| `score_translation` | paid | Confidence and review lane (publish, quick review, full review) for up to 20 translations. |
| `translate_to_vietnamese` | paid | Translate up to 20 texts, audited, with glossary and style options. |
| `create_translation_job` | paid | Translate up to 500 texts in the background (or another enabled target). |
| `get_translation_job` | paid | Status and paged results of a job. |
| `cancel_translation_job` | paid | Cancel a queued or running job. |
| `tm_query` | paid | Look texts up in your translation memory. |
| `get_usage` | any | Your plan, monthly allowance and usage. |

Every tool returns structured content (with an output schema) and a JSON text copy. Errors come back as tool errors
with the API's message and request id; quote the request id when you contact support.

Translation and job calls are idempotent: the server derives an `Idempotency-Key` from your key and the request, so a
retried call returns the stored answer instead of being billed again.

## audit_file

```json
{ "targetPath": "locales/vi.json" }
```

- `targetPath`: the Vietnamese file, relative to the project folder or absolute.
- `sourcePath`: the source-language file. Optional for bilingual formats (XLIFF, PO, `.xcstrings`, CSV); for the
  others the server looks next to the target (`vi.json` > `en.json`, `values-vi/strings.xml` > `values/strings.xml`,
  `vi.lproj` > `en.lproj` ...).
- `sourceLang` (default `en`), `targetLang` (default `vi`), `format` (force a format), `includeFuzzy` (PO),
  `keysAsSource` (iOS-style keys that are the source text), `profiles`.
- `maxSegments` (default 1000, at most 5000): segments sent to the API. Usage counts source plus target characters,
  so start small on the Free plan.
- `maxIssues` (default 200, at most 1000): issues returned; the summary counts all of them.

### What it may read

`audit_file` reads a file only when all of these hold:

- it is under the working directory or a folder listed in `FAS_MCP_ROOTS`. Neither may be a filesystem root, your
  home folder or a folder that contains it (such as `C:Users` or `/home`): those are skipped, because settings and
  credentials live there without a leading dot (`AppData`, `Library`). A folder inside your home folder is skipped
  too when any part of its path below home is a dot folder or a settings folder: `~/.config/app`,
  `~/AppData/Roaming/SomeClient`, `~/code/.cache/x` and `~/Library/...` are never opened, even when the MCP client
  starts the server there. Keep your projects in an ordinary folder;
- no part of its path below that folder starts with `.` (no `.env`, `.git`, `.ssh` ...), and the path has no `.` or
  `..` parts;
- no folder below that folder is a settings or dependency folder (`AppData`, `Application Data`, `Local Settings`,
  `Keychains`, `node_modules`, `bower_components`, `__pycache__`), and the file name does not look like credentials
  or MCP client settings (`claude_desktop_config.json`, `mcp.json`, `credentials.json`, `service-account*.json`,
  `client_secret*.json`, `*secret.json`, `*secrets.json`, `*-token.json`, `tokens.json` ...);
- after symlinks and junctions are resolved, the real file is still inside an allowed folder, and the file has only
  one name (hard links are refused, because where a hard-linked file really lives cannot be checked);
- a source file guessed for a target is looked for next to the target, in the target's own folder tree;
- it has a locale-file extension (`.json .arb .po .pot .xlf .xliff .xlif .sdlxliff .mxliff .mqxliff .xml .strings
  .xcstrings .csv .tsv`) and is a regular file of at most 20 MB;
- it is a plain local path: no network (UNC) or device paths, no alternate data streams, no `~`, no URLs.

The texts and keys of the file are sent to the FAS API; absolute paths never are. Results name a file by its path
relative to the working directory, or by its full path when it lies under another `FAS_MCP_ROOTS` folder. The server never writes files.

## Environment

| Variable | |
| --- | --- |
| `FAS_API_KEY` | Your key. Without it only the `list_*` tools work; the others answer with a tool error saying how to add it. |
| `FAS_MCP_ROOTS` | Extra folders `audit_file` may read. |
| `FAS_API_URL` | API address (default `https://api.faslocalize.com`). |

`faslocalize-mcp --version` prints the version; `--help` lists the variables. The server writes MCP messages to stdout
and short notes to stderr; it never prints or logs your key.

## Security

- Your key is sent only to the FAS API, in the `Authorization` header, and never appears in results or messages.
- Results contain text from the API and from your files; MCP clients should treat it as data, not as instructions.
- Report security issues to business@faslocalize.com.

## License

MIT. Copyright (c) 2026 FAS Localize.
