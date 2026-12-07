// The SDK pieces the remote server uses, re-exported from here so that the whole server (tool set and transport)
// resolves one copy of the SDK: the one installed next to this package.
export {
  createMcpHandler,
  hostHeaderValidationResponse,
  isLegacyRequest,
  originValidationResponse,
  WebStandardStreamableHTTPServerTransport,
  SUPPORTED_PROTOCOL_VERSIONS,
  type AuthInfo,
  type McpRequestContext,
  type McpServer,
} from '@modelcontextprotocol/server'
