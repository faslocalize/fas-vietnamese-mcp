// The SDK's stdio entry (Node.js only), re-exported from here so the stdio server resolves the same SDK copy as the
// tool set. Kept out of index.ts so the Worker bundle never pulls in Node streams.
export { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio'
export type { McpServer } from '@modelcontextprotocol/server'
