// Test helpers: a fake FAS API (a fetch that answers by route and records every call) and a tiny MCP client over the
// SDK's in-memory transport that speaks raw JSON-RPC.
import { InMemoryTransport, type McpServer } from '@modelcontextprotocol/server'

/** Dummy keys in the documented format (the leak scan ignores keys made of one repeated character). */
export const KEY = 'vl_test_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
export const OTHER_KEY = 'vl_live_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'

export interface RecordedCall {
  method: string
  url: URL
  headers: Headers
  body: unknown
}

export type Route = (call: RecordedCall) => { status?: number; json?: unknown; text?: string; headers?: Record<string, string> }

/** A fetch that answers `METHOD /path` from `routes` and records every call. Unknown routes answer 404. */
export function fakeApi(routes: Record<string, Route>) {
  const calls: RecordedCall[] = []
  const fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input)
    const headers = new Headers(init.headers)
    const raw = typeof init.body === 'string' ? init.body : undefined
    const call: RecordedCall = { method: (init.method ?? 'GET').toUpperCase(), url, headers, body: raw ? JSON.parse(raw) : undefined }
    calls.push(call)
    const route = routes[`${call.method} ${url.pathname}`]
    if (!route) {
      return new Response(JSON.stringify({ error: { code: 'not_found', message: 'No such route', requestId: 'req404' } }), {
        status: 404,
        headers: { 'content-type': 'application/json', 'x-request-id': 'req404' },
      })
    }
    const answer = route(call)
    const body = answer.text ?? JSON.stringify(answer.json ?? {})
    return new Response(body, {
      status: answer.status ?? 200,
      headers: { 'content-type': answer.text !== undefined ? 'text/plain' : 'application/json', 'x-request-id': 'req123abc', ...answer.headers },
    })
  }
  return { fetch, calls }
}

type Message = { jsonrpc: '2.0'; id?: number | string; result?: Record<string, unknown>; error?: { code: number; message: string } }

/** Connects to `server` over an in-memory transport and runs the 2025-11-25 handshake. */
export async function connect(server: McpServer) {
  const [client, serverSide] = InMemoryTransport.createLinkedPair()
  const pending = new Map<number, (m: Message) => void>()
  client.onmessage = (message) => {
    const m = message as Message
    if (typeof m.id === 'number' && pending.has(m.id)) {
      pending.get(m.id)?.(m)
      pending.delete(m.id)
    }
  }
  await server.connect(serverSide)
  await client.start()
  let next = 1
  const request = (method: string, params?: Record<string, unknown>): Promise<Message> => {
    const id = next++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 10_000)
      pending.set(id, (m) => {
        clearTimeout(timer)
        resolve(m)
      })
      void client.send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) } as never)
    })
  }
  const init = await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'test', version: '0.0.0' },
  })
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' } as never)
  return {
    init,
    request,
    /** tools/call; returns the CallToolResult. */
    async call(name: string, args: Record<string, unknown> = {}) {
      const m = await request('tools/call', { name, arguments: args })
      if (m.error) throw new Error(`protocol error ${m.error.code}: ${m.error.message}`)
      return m.result as { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> }
    },
    close: () => client.close(),
  }
}
