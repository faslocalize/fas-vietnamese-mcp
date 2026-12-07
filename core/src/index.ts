// FAS MCP core: the FAS Vietnamese API tool set for MCP, shared by the remote (Streamable HTTP) and stdio servers.
// Thin client only: every tool calls https://api.faslocalize.com with the caller's own key. MIT License,
// Copyright (c) 2026 FAS Localize.
export { createFasMcpServer, SERVER_INSTRUCTIONS, type FasMcpServerOptions } from './server.js'
export { CORE_TOOL_NAMES, PUBLIC_TOOL_NAMES, deriveIdempotencyKey, okResult, registerCoreTools, type ToolContext } from './tools.js'
export { keyFromHeaders, keyFromValue, type KeyState, type KeyStatus } from './key.js'
export { InputError, apiText, errorResult, keyRequired, safeText, toolError, type ErrorResultOptions, type KeySource } from './errors.js'
export * as schemas from './schemas.js'
export { LIMITS, profiles, languageTag } from './schemas.js'
export { compact, shapeAudit, shapeAuditSummary, shapeIssue } from './shape.js'
export { DOCS_URL, SERVER_NAME, SERVER_TITLE, SERVER_VERSION, SIGNUP_URL } from './version.js'
// For the stdio server's extra tool: the same zod and SDK types as the core tools (one copy of each).
export * as z from 'zod'
export type { CallToolResult, McpServer, ServerContext, ToolAnnotations } from '@modelcontextprotocol/server'
