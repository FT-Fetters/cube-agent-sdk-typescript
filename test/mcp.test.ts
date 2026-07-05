import { describe, expect, it } from 'vitest'

import { AgentError, MCPRPCError } from '../src/errors.js'
import type { ToolExecutionContext } from '../src/tools/tool.js'
import type { ToolResult } from '../src/types.js'
import { MCPClient } from '../src/mcp/client.js'
import { createHTTPTransport, createSSETransport, startMCPClient } from '../src/mcp/http.js'
import { MCP_PROTOCOL_VERSION, type MCPServerConfig, type MCPTransport } from '../src/mcp/types.js'

type RPCPayload = Record<string, unknown>

interface ScriptedTransport {
  transport: MCPTransport
  sent: RPCPayload[]
  closeCount(): number
}

function scriptedTransport(handler: (payload: RPCPayload) => object | Promise<object>): ScriptedTransport {
  const sent: RPCPayload[] = []
  let closes = 0
  return {
    transport: {
      async send(payload: object): Promise<object> {
        const record = structuredClone(payload) as RPCPayload
        sent.push(record)
        return handler(record)
      },
      async close(): Promise<void> {
        closes++
      },
    },
    sent,
    closeCount: () => closes,
  }
}

function rpcResult(payload: RPCPayload, result: unknown): object {
  return { jsonrpc: '2.0', id: payload['id'], result }
}

const ECHO_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string', format: 'uri' } },
  required: ['text'],
  anyOf: [{ minProperties: 1 }],
  $schema: 'https://json-schema.org/draft/2020-12/schema',
}

/** Default single-page server: one `echo` tool, tools/call echoes back text. */
function defaultHandler(payload: RPCPayload): object {
  const method = payload['method']
  if (method === 'initialize') {
    return rpcResult(payload, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      serverInfo: { name: 'scripted-server', version: '1.2.3' },
    })
  }
  if (method === 'notifications/initialized') return {}
  if (method === 'tools/list') {
    return rpcResult(payload, { tools: [{ name: 'echo', description: 'Echoes text', inputSchema: ECHO_SCHEMA }] })
  }
  if (method === 'tools/call') {
    return rpcResult(payload, { content: [{ type: 'text', text: 'echoed' }] })
  }
  if (method === 'ping') return rpcResult(payload, {})
  throw new Error(`unexpected method ${String(method)}`)
}

function executionContext(callId: string, name: string): ToolExecutionContext {
  return {
    call: { id: callId, name, arguments: { text: 'hi' } },
    signal: new AbortController().signal,
    agentId: 'agent-1',
    runId: 'run-1',
  }
}

function transientStatusError(status: number): AgentError {
  return new AgentError('mcp', 'mcp_transport', `mcp http request to mcp.example.com failed with status ${status}`, {
    providerDiagnostics: { httpStatus: status, endpointHost: 'mcp.example.com' },
  })
}

const config: MCPServerConfig = { name: 'scripted', transport: 'http', url: 'https://mcp.example.com/rpc' }

describe('MCPClient handshake', () => {
  it('performs initialize then notifications/initialized and captures serverInfo', async () => {
    const scripted = scriptedTransport(defaultHandler)
    const client = await MCPClient.connect(config, scripted.transport)

    expect(scripted.sent).toHaveLength(2)
    const initialize = scripted.sent[0]!
    expect(initialize['method']).toBe('initialize')
    expect(initialize['jsonrpc']).toBe('2.0')
    expect(initialize['id']).toBeDefined()
    const params = initialize['params'] as RPCPayload
    expect(params['protocolVersion']).toBe('2025-11-25')
    expect(params['capabilities']).toEqual({})
    expect((params['clientInfo'] as RPCPayload)['name']).toBe('cube-agent-sdk')

    const initialized = scripted.sent[1]!
    expect(initialized['method']).toBe('notifications/initialized')
    expect('id' in initialized).toBe(false)

    expect(client.serverInfo?.name).toBe('scripted-server')
    expect(client.serverInfo?.version).toBe('1.2.3')
    expect(client.serverInfo?.protocolVersion).toBe(MCP_PROTOCOL_VERSION)
    await client.close()
  })

  it('disposes the transport when the handshake fails', async () => {
    const scripted = scriptedTransport(payload => ({
      jsonrpc: '2.0',
      id: payload['id'],
      error: { code: -32602, message: 'server secrets here', data: { detail: 'x' } },
    }))

    let caught: unknown
    try {
      await MCPClient.connect(config, scripted.transport)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(MCPRPCError)
    const rpcError = caught as MCPRPCError
    expect(rpcError.rpcCode).toBe(-32602)
    expect(rpcError.rpcMessage).toBe('server secrets here')
    expect(rpcError.data).toEqual({ detail: 'x' })
    // The printed message reveals only the numeric code, never server text.
    expect(rpcError.message).toBe('mcp rpc error -32602')
    expect(scripted.closeCount()).toBe(1)
  })

  it('retries initialize on transient failures with at most 3 attempts', async () => {
    let initializeAttempts = 0
    const scripted = scriptedTransport(payload => {
      if (payload['method'] === 'initialize') {
        initializeAttempts++
        if (initializeAttempts < 3) throw transientStatusError(503)
      }
      return defaultHandler(payload)
    })
    const client = await MCPClient.connect(config, scripted.transport)
    expect(initializeAttempts).toBe(3)
    await client.close()
  })

  it('does not retry non-transient initialize failures', async () => {
    let initializeAttempts = 0
    const scripted = scriptedTransport(payload => {
      if (payload['method'] === 'initialize') {
        initializeAttempts++
        throw transientStatusError(400)
      }
      return defaultHandler(payload)
    })
    await expect(MCPClient.connect(config, scripted.transport)).rejects.toMatchObject({ code: 'mcp_transport' })
    expect(initializeAttempts).toBe(1)
    expect(scripted.closeCount()).toBe(1)
  })
})

describe('MCPClient tools', () => {
  it('paginates tools/list, omitting params entirely on the first page', async () => {
    const scripted = scriptedTransport(payload => {
      if (payload['method'] === 'tools/list') {
        const params = payload['params'] as RPCPayload | undefined
        if (params === undefined) {
          return rpcResult(payload, {
            tools: [{ name: 'alpha', description: 'First', inputSchema: ECHO_SCHEMA }],
            nextCursor: 'cursor-1',
          })
        }
        expect(params).toEqual({ cursor: 'cursor-1' })
        return rpcResult(payload, { tools: [{ name: 'beta' }] })
      }
      return defaultHandler(payload)
    })
    const client = await MCPClient.connect(config, scripted.transport)
    const tools = await client.tools()

    expect(tools.map(tool => tool.name)).toEqual(['alpha', 'beta'])
    const listPayloads = scripted.sent.filter(payload => payload['method'] === 'tools/list')
    expect(listPayloads).toHaveLength(2)
    expect('params' in listPayloads[0]!).toBe(false)

    // Raw MCP schema is preserved verbatim (unknown keywords included).
    expect(tools[0]!.parameters).toEqual(ECHO_SCHEMA)
    expect(tools[0]!.description).toBe('First')
    expect(tools[1]!.description).toBe('')
    expect(tools[1]!.parameters).toBeUndefined()
    await client.close()
  })

  it('caches descriptors after one lazy load; refreshTools re-fetches', async () => {
    const scripted = scriptedTransport(defaultHandler)
    const client = await MCPClient.connect(config, scripted.transport)
    const listCount = () => scripted.sent.filter(payload => payload['method'] === 'tools/list').length

    await client.tools()
    expect(listCount()).toBe(1)
    await client.tools()
    expect(listCount()).toBe(1)
    await client.refreshTools()
    expect(listCount()).toBe(2)
    await client.close()
  })

  it('retries tools/list on transient failures with at most 3 attempts', async () => {
    let listAttempts = 0
    const scripted = scriptedTransport(payload => {
      if (payload['method'] === 'tools/list') {
        listAttempts++
        if (listAttempts < 3) throw transientStatusError(503)
      }
      return defaultHandler(payload)
    })
    const client = await MCPClient.connect(config, scripted.transport)

    const tools = await client.tools()
    expect(tools.map(tool => tool.name)).toEqual(['echo'])
    expect(listAttempts).toBe(3)
    await client.close()
  })

  it('rejects unknown tool names from cache without a server round-trip', async () => {
    const scripted = scriptedTransport(defaultHandler)
    const client = await MCPClient.connect(config, scripted.transport)
    await client.tools()
    const sentBefore = scripted.sent.length

    await expect(client.callTool('missing', {})).rejects.toMatchObject({ code: 'mcp_tool_not_found' })
    expect(scripted.sent.length).toBe(sentBefore)
    await client.close()
  })

  it('lazily loads the tool list when callTool runs before tools()', async () => {
    const scripted = scriptedTransport(defaultHandler)
    const client = await MCPClient.connect(config, scripted.transport)

    const result = await client.callTool('echo', { text: 'hi' })
    expect(result.content).toBe('echoed')
    const methods = scripted.sent.map(payload => payload['method'])
    expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call'])
    await client.close()
  })
})

describe('MCPClient callTool', () => {
  it('newline-joins text content, maps isError, and stringifies structured content', async () => {
    const scripted = scriptedTransport(payload => {
      if (payload['method'] === 'tools/call') {
        const params = payload['params'] as RPCPayload
        expect(params['name']).toBe('echo')
        expect(params['arguments']).toEqual({ text: 'hi' })
        return rpcResult(payload, {
          content: [
            { type: 'text', text: 'line one' },
            { type: 'image', data: 'aWdub3JlZA==', mimeType: 'image/png' },
            { type: 'text', text: 'line two' },
          ],
          isError: true,
          structuredContent: { answer: 42 },
        })
      }
      return defaultHandler(payload)
    })
    const client = await MCPClient.connect(config, scripted.transport)

    const result = await client.callTool('echo', { text: 'hi' })
    expect(result.content).toBe('line one\nline two')
    expect(result.metadata?.['mcpIsError']).toBe(true)
    expect(result.metadata?.['mcpServer']).toBe('scripted')
    expect(result.metadata?.['mcpTool']).toBe('echo')
    expect(result.metadata?.['mcpStructuredContent']).toBe('{"answer":42}')
    await client.close()
  })

  it('never retries tools/call, even on transient failures', async () => {
    let callAttempts = 0
    const scripted = scriptedTransport(payload => {
      if (payload['method'] === 'tools/call') {
        callAttempts++
        throw transientStatusError(503)
      }
      return defaultHandler(payload)
    })
    const client = await MCPClient.connect(config, scripted.transport)

    await expect(client.callTool('echo', { text: 'hi' })).rejects.toMatchObject({ code: 'mcp_transport' })
    expect(callAttempts).toBe(1)
    await client.close()
  })

  it('surfaces tools/call RPC errors as MCPRPCError without retrying', async () => {
    let callAttempts = 0
    const scripted = scriptedTransport(payload => {
      if (payload['method'] === 'tools/call') {
        callAttempts++
        return { jsonrpc: '2.0', id: payload['id'], error: { code: -32000, message: 'boom' } }
      }
      return defaultHandler(payload)
    })
    const client = await MCPClient.connect(config, scripted.transport)

    await expect(client.callTool('echo', {})).rejects.toSatisfy(
      (error: unknown) => error instanceof MCPRPCError && error.rpcCode === -32000 && error.message === 'mcp rpc error -32000',
    )
    expect(callAttempts).toBe(1)
    await client.close()
  })

  it('bridged tools delegate to callTool and adopt the call id and name', async () => {
    const scripted = scriptedTransport(defaultHandler)
    const client = await MCPClient.connect(config, scripted.transport)
    const tools = await client.tools()
    const echo = tools.find(tool => tool.name === 'echo')!

    const result = (await echo.execute({ text: 'hi' }, executionContext('call-9', 'echo'))) as ToolResult
    expect(result.callId).toBe('call-9')
    expect(result.name).toBe('echo')
    expect(result.content).toBe('echoed')
    expect(result.metadata?.['mcpIsError']).toBe(false)
    await client.close()
  })
})

describe('MCPClient health and lifecycle', () => {
  it('health sends ping with params {} exactly and retries transient failures', async () => {
    let pingAttempts = 0
    const scripted = scriptedTransport(payload => {
      if (payload['method'] === 'ping') {
        pingAttempts++
        if (pingAttempts === 1) throw transientStatusError(429)
        return rpcResult(payload, {})
      }
      return defaultHandler(payload)
    })
    const client = await MCPClient.connect(config, scripted.transport)

    await client.health()
    expect(pingAttempts).toBe(2)
    const ping = scripted.sent.find(payload => payload['method'] === 'ping')!
    expect(ping['params']).toEqual({})
    await client.close()
  })

  it('close is idempotent and later calls fail', async () => {
    const scripted = scriptedTransport(defaultHandler)
    const client = await MCPClient.connect(config, scripted.transport)

    await client.close()
    await client.close()
    expect(scripted.closeCount()).toBe(1)
    await expect(client.tools()).rejects.toMatchObject({ category: 'mcp' })
    await expect(client.health()).rejects.toMatchObject({ category: 'mcp' })
  })
})

function jsonRPCResponse(id: unknown, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

describe('createHTTPTransport', () => {
  it('POSTs JSON-RPC payloads with configured headers and returns the response object', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchMock: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} })
      const payload = JSON.parse(String(init?.body)) as RPCPayload
      return jsonRPCResponse(payload['id'], { ok: true })
    }
    const transport = createHTTPTransport({
      name: 'srv',
      transport: 'http',
      url: 'https://mcp.example.com/rpc',
      headers: { authorization: 'Bearer token-1' },
      fetch: fetchMock,
    })

    const response = (await transport.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })) as RPCPayload
    expect(response['result']).toEqual({ ok: true })
    expect(calls[0]!.url).toBe('https://mcp.example.com/rpc')
    expect(calls[0]!.init.method).toBe('POST')
    const headers = calls[0]!.init.headers as Record<string, string>
    expect(headers['content-type']).toBe('application/json')
    expect(headers['authorization']).toBe('Bearer token-1')
    await transport.close()
  })

  it('maps HTTP error statuses to mcp_transport with diagnostics and no query string', async () => {
    const fetchMock: typeof fetch = async () => new Response('nope', { status: 503 })
    const transport = createHTTPTransport({
      name: 'srv',
      transport: 'http',
      url: 'https://mcp.example.com/rpc?token=secret-value',
      fetch: fetchMock,
    })

    let caught: unknown
    try {
      await transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    } catch (error) {
      caught = error
    }
    const agentError = AgentError.from(caught)!
    expect(agentError.category).toBe('mcp')
    expect(agentError.code).toBe('mcp_transport')
    expect(agentError.providerDiagnostics?.httpStatus).toBe(503)
    expect(agentError.providerDiagnostics?.endpointHost).toBe('mcp.example.com')
    expect(agentError.message).toContain('503')
    expect(agentError.message).not.toContain('secret-value')
  })

  it('treats 202 as success for notifications and failure for requests', async () => {
    const fetchMock: typeof fetch = async () => new Response(null, { status: 202 })
    const transport = createHTTPTransport({ name: 'srv', transport: 'http', url: 'https://mcp.example.com/rpc', fetch: fetchMock })

    await expect(transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' })).resolves.toEqual({})
    await expect(transport.send({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} })).rejects.toMatchObject({
      code: 'mcp_transport',
    })
  })

  it('reads SSE-formatted POST responses and matches the request id', async () => {
    const body = [
      ': comment\n',
      'event: message\ndata: {"jsonrpc":"2.0","id":99,"result":{"wrong":true}}\n\n',
      'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"right":true}}\n\n',
    ].join('')
    const fetchMock: typeof fetch = async () =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const transport = createHTTPTransport({ name: 'srv', transport: 'http', url: 'https://mcp.example.com/rpc', fetch: fetchMock })

    const response = (await transport.send({ jsonrpc: '2.0', id: 7, method: 'ping', params: {} })) as RPCPayload
    expect(response['result']).toEqual({ right: true })
  })

  it('classifies network failures as transport_error and aborts as timeout', async () => {
    const networkTransport = createHTTPTransport({
      name: 'srv',
      transport: 'http',
      url: 'https://mcp.example.com/rpc',
      fetch: async () => {
        throw new TypeError('fetch failed')
      },
    })
    let caught: unknown
    try {
      await networkTransport.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
    } catch (error) {
      caught = error
    }
    expect(AgentError.from(caught)?.modelErrorSubcategory).toBe('transport_error')

    const abortTransport = createHTTPTransport({
      name: 'srv',
      transport: 'http',
      url: 'https://mcp.example.com/rpc',
      fetch: async () => {
        throw new DOMException('The operation was aborted', 'AbortError')
      },
    })
    try {
      await abortTransport.send({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} })
    } catch (error) {
      caught = error
    }
    expect(AgentError.from(caught)?.modelErrorSubcategory).toBe('timeout')
  })

  it('rejects invalid endpoint URLs at construction time', () => {
    expect(() => createHTTPTransport({ name: 'srv', transport: 'http' })).toThrowError(AgentError)
    expect(() => createHTTPTransport({ name: 'srv', transport: 'http', url: 'ftp://mcp.example.com' })).toThrowError(
      AgentError,
    )
  })

  it('close() aborts an in-flight POST and rejects it as closed, not timed out', async () => {
    let abortSignal: AbortSignal | undefined
    const fetchMock: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        abortSignal = init?.signal ?? undefined
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    const transport = createHTTPTransport({ name: 'srv', transport: 'http', url: 'https://mcp.example.com/rpc', fetch: fetchMock })

    const pending = transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} })
    void pending.catch(() => undefined)
    await transport.close()

    await expect(pending).rejects.toMatchObject({ code: 'mcp_transport', message: 'mcp http transport is closed' })
    let caught: unknown
    await pending.catch((error: unknown) => {
      caught = error
    })
    // Must not classify as a transient timeout — client core would retry it.
    expect(AgentError.from(caught)?.modelErrorSubcategory).toBeUndefined()
    expect(abortSignal?.aborted).toBe(true)
  })

  it('close() cancels an in-flight streamable-HTTP SSE body read', async () => {
    const fetchMock: typeof fetch = async (_input, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            try {
              controller.error(new DOMException('aborted', 'AbortError'))
            } catch {
              // already closed
            }
          })
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const transport = createHTTPTransport({ name: 'srv', transport: 'http', url: 'https://mcp.example.com/rpc', fetch: fetchMock })

    const pending = transport.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
    void pending.catch(() => undefined)
    // Let the response body read begin before closing.
    await new Promise(resolve => setTimeout(resolve, 0))
    await transport.close()

    await expect(pending).rejects.toMatchObject({ message: 'mcp http transport is closed' })
  })
})

interface SSEHarness {
  config: MCPServerConfig
  posts: Array<{ url: string; payload: RPCPayload }>
  push(text: string): void
  respondWithBody(id: unknown, result: unknown): void
}

function sseHarness(): SSEHarness {
  const encoder = new TextEncoder()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
      controller.enqueue(encoder.encode('event: endpoint\ndata: /rpc?session=abc\n\n'))
    },
  })
  const posts: Array<{ url: string; payload: RPCPayload }> = []
  const bodyResponses = new Map<string, unknown>()
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input)
    if (init?.method !== 'POST') {
      init?.signal?.addEventListener('abort', () => {
        try {
          controller.error(new DOMException('aborted', 'AbortError'))
        } catch {
          // already closed
        }
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const payload = JSON.parse(String(init.body)) as RPCPayload
    posts.push({ url, payload })
    const key = String(payload['id'])
    if (bodyResponses.has(key)) {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: payload['id'], result: bodyResponses.get(key) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(null, { status: 202 })
  }
  return {
    config: { name: 'sse-srv', transport: 'sse', url: 'https://mcp.example.com/sse', fetch: fetchMock },
    posts,
    push: text => controller.enqueue(encoder.encode(text)),
    respondWithBody: (id, result) => bodyResponses.set(String(id), result),
  }
}

describe('createSSETransport', () => {
  it('discovers the POST endpoint from the endpoint event and matches responses by id', async () => {
    const harness = sseHarness()
    const transport = createSSETransport(harness.config)

    const first = transport.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
    const second = transport.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    // Wait for both POSTs to land, then answer out of order.
    await new Promise<void>(resolve => {
      const check = () => (harness.posts.length >= 2 ? resolve() : setTimeout(check, 5))
      check()
    })
    harness.push('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"second":true}}\n\n')
    harness.push('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"first":true}}\n\n')

    expect(((await first) as RPCPayload)['result']).toEqual({ first: true })
    expect(((await second) as RPCPayload)['result']).toEqual({ second: true })
    expect(harness.posts[0]!.url).toBe('https://mcp.example.com/rpc?session=abc')
    await transport.close()
  })

  it('uses a direct JSON POST response body when the server replies inline', async () => {
    const harness = sseHarness()
    harness.respondWithBody(5, { inline: true })
    const transport = createSSETransport(harness.config)

    const response = (await transport.send({ jsonrpc: '2.0', id: 5, method: 'ping', params: {} })) as RPCPayload
    expect(response['result']).toEqual({ inline: true })
    await transport.close()
  })

  it('sends notifications without waiting for stream responses', async () => {
    const harness = sseHarness()
    const transport = createSSETransport(harness.config)

    await expect(transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' })).resolves.toEqual({})
    expect(harness.posts[0]!.payload['method']).toBe('notifications/initialized')
    await transport.close()
  })

  it('rejects pending requests when the transport closes', async () => {
    const harness = sseHarness()
    const transport = createSSETransport(harness.config)

    const pending = transport.send({ jsonrpc: '2.0', id: 8, method: 'ping', params: {} })
    await new Promise<void>(resolve => {
      const check = () => (harness.posts.length >= 1 ? resolve() : setTimeout(check, 5))
      check()
    })
    await transport.close()
    await expect(pending).rejects.toMatchObject({ code: 'mcp_transport' })
    await expect(transport.send({ jsonrpc: '2.0', id: 9, method: 'ping', params: {} })).rejects.toMatchObject({
      code: 'mcp_transport',
    })
  })

  it('close() aborts an in-flight POST so a hung server cannot block send forever', async () => {
    const encoder = new TextEncoder()
    let postStarted!: () => void
    const postInFlight = new Promise<void>(resolve => {
      postStarted = resolve
    })
    const fetchMock: typeof fetch = (_input, init) => {
      if (init?.method !== 'POST') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: endpoint\ndata: /rpc\n\n'))
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.error(new DOMException('aborted', 'AbortError'))
              } catch {
                // already closed
              }
            })
          },
        })
        return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
      }
      postStarted()
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    }
    const transport = createSSETransport({ name: 'sse-srv', transport: 'sse', url: 'https://mcp.example.com/sse', fetch: fetchMock })

    const pending = transport.send({ jsonrpc: '2.0', id: 4, method: 'ping', params: {} })
    void pending.catch(() => undefined)
    await postInFlight
    await transport.close()

    await expect(pending).rejects.toMatchObject({ code: 'mcp_transport', message: 'mcp sse transport is closed' })
  })

  it('rejects a direct POST response that resolves after close', async () => {
    const encoder = new TextEncoder()
    let postStarted!: () => void
    const postInFlight = new Promise<void>(resolve => {
      postStarted = resolve
    })
    let resolvePost!: (response: Response) => void
    const fetchMock: typeof fetch = (_input, init) => {
      if (init?.method !== 'POST') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: endpoint\ndata: /rpc\n\n'))
          },
        })
        return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
      }
      postStarted()
      // Deliberately ignores the abort signal: the response wins the race.
      return new Promise<Response>(resolve => {
        resolvePost = resolve
      })
    }
    const transport = createSSETransport({ name: 'sse-srv', transport: 'sse', url: 'https://mcp.example.com/sse', fetch: fetchMock })

    const pending = transport.send({ jsonrpc: '2.0', id: 6, method: 'ping', params: {} })
    void pending.catch(() => undefined)
    await postInFlight
    await transport.close()
    resolvePost(
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 6, result: { late: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    await expect(pending).rejects.toMatchObject({ message: 'mcp sse transport is closed' })
  })

  it('cancels the SSE connection when the endpoint event fails to resolve', async () => {
    let cancelled = false
    const encoder = new TextEncoder()
    const fetchMock: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: endpoint\ndata: {not-json\n\n'))
        },
        cancel() {
          cancelled = true
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const transport = createSSETransport({ name: 'sse-srv', transport: 'sse', url: 'https://mcp.example.com/sse', fetch: fetchMock })

    await expect(transport.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })).rejects.toMatchObject({
      message: 'mcp sse endpoint event is not valid JSON',
    })
    // The failed discovery must tear down the stream, not leak it until close().
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(cancelled).toBe(true)
    await transport.close()
  })
})

describe('startMCPClient', () => {
  it('runs a full HTTP client session end to end', async () => {
    const fetchMock: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(String(init?.body)) as RPCPayload
      switch (payload['method']) {
        case 'initialize':
          return jsonRPCResponse(payload['id'], {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            serverInfo: { name: 'calc-server', version: '2.0.0' },
          })
        case 'notifications/initialized':
          return new Response(null, { status: 202 })
        case 'tools/list':
          return jsonRPCResponse(payload['id'], {
            tools: [{ name: 'add', description: 'Adds numbers', inputSchema: { type: 'object' } }],
          })
        case 'tools/call':
          return jsonRPCResponse(payload['id'], { content: [{ type: 'text', text: '3' }] })
        default:
          return new Response('unexpected', { status: 500 })
      }
    }
    const client = await startMCPClient({ name: 'calc', transport: 'http', url: 'https://mcp.example.com/rpc', fetch: fetchMock })

    expect(client.serverInfo?.name).toBe('calc-server')
    const tools = await client.tools()
    expect(tools.map(tool => tool.name)).toEqual(['add'])
    const result = await client.callTool('add', { a: 1, b: 2 })
    expect(result.content).toBe('3')
    expect(result.metadata?.['mcpIsError']).toBe(false)
    await client.close()
  })

  it('runs an SSE client session through startMCPClient', async () => {
    const harness = sseHarness()
    // Client ids start at 1: initialize=1, notifications/initialized has no
    // id (202 path), tools/list=2. Inline body responses cover the session.
    harness.respondWithBody(1, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      serverInfo: { name: 'sse-server', version: '1.0.0' },
    })
    harness.respondWithBody(2, { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] })
    const client = await startMCPClient(harness.config)

    expect(client.serverInfo?.name).toBe('sse-server')
    expect((await client.tools()).map(tool => tool.name)).toEqual(['echo'])
    // POSTs went to the discovered endpoint, not config.url — proving the
    // SSE transport (not the HTTP transport) handled the session.
    expect(harness.posts[0]!.url).toBe('https://mcp.example.com/rpc?session=abc')
    await client.close()
  })

  it('directs stdio configs to the node entry point', async () => {
    await expect(startMCPClient({ name: 'local', transport: 'stdio', command: 'mcp-server' })).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AgentError && error.category === 'config' && /node/.test(error.message),
    )
  })
})
