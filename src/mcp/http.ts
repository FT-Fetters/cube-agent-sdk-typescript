/**
 * Fetch-based MCP transports: plain HTTP JSON-RPC and SSE (endpoint
 * discovery + server-pushed responses). Environment-agnostic — no Node
 * imports — so both work in Electron renderers.
 *
 * Transports perform exactly one delivery attempt per `send`; retry policy
 * lives in the client core. Error messages carry the endpoint host only,
 * never full URLs, query strings, headers, or response bodies.
 */

import { AgentError } from '../errors.js'
import { MCPClient } from './client.js'
import type { MCPServerConfig, MCPTransport } from './types.js'

/**
 * Starts an MCP client for an http/sse server config. The stdio transport
 * requires Node: import `startMCPClient` from `@cubence/cube-agent-sdk/node`.
 */
export async function startMCPClient(config: MCPServerConfig): Promise<MCPClient> {
  switch (config.transport) {
    case 'http':
      return MCPClient.connect(config, createHTTPTransport(config))
    case 'sse':
      return MCPClient.connect(config, createSSETransport(config))
    case 'stdio':
      throw new AgentError(
        'config',
        'config',
        `mcp server ${config.name} uses the stdio transport, which requires Node: import startMCPClient from '@cubence/cube-agent-sdk/node'`,
      )
    default:
      throw new AgentError(
        'config',
        'config',
        `mcp server ${config.name} uses unsupported transport ${String((config as MCPServerConfig).transport)}`,
      )
  }
}

/**
 * Creates a transport that POSTs each JSON-RPC payload to `config.url`.
 * Understands both JSON and SSE-formatted (streamable HTTP) response bodies.
 */
export function createHTTPTransport(config: MCPServerConfig): MCPTransport {
  const endpoint = validateEndpoint(config.url, 'http')
  const fetchImpl = config.fetch ?? fetch
  const controller = new AbortController()
  let closed = false
  const closedError = (): AgentError => new AgentError('mcp', 'mcp_transport', 'mcp http transport is closed')
  return {
    async send(payload: object): Promise<object> {
      if (closed) throw closedError()
      let response: object | undefined
      try {
        response = await postJSONRPC(fetchImpl, endpoint, config.headers, payload, controller.signal)
      } catch (error) {
        // A close-induced abort is terminal, not a transient timeout.
        throw closed ? closedError() : error
      }
      if (response !== undefined) return response
      if (requestIdOf(payload) === undefined) return {}
      // 202/204 for a request needs a push channel this transport lacks.
      throw new AgentError(
        'mcp',
        'mcp_transport',
        `mcp response for ${methodOf(payload)} from ${hostOf(endpoint)} is missing a result`,
        { providerDiagnostics: { endpointHost: hostOf(endpoint) } },
      )
    },
    async close(): Promise<void> {
      closed = true
      controller.abort()
    },
  }
}

/**
 * Creates a transport that connects to `config.url` as an SSE stream, reads
 * the `endpoint` event to discover the POST endpoint, then POSTs requests
 * there. Responses are matched by JSON-RPC id from `message` events on the
 * stream (or taken from the POST response body when the server replies
 * inline). Connection is lazy: it happens on the first `send`, so client-core
 * retries of `initialize` also retry a failed connection.
 */
export function createSSETransport(config: MCPServerConfig): MCPTransport {
  const sseUrl = validateEndpoint(config.url, 'sse')
  const fetchImpl = config.fetch ?? fetch
  const controller = new AbortController()
  const pending = new Map<string, { resolve: (response: object) => void; reject: (error: unknown) => void }>()
  let closed = false
  let streamError: unknown
  let connecting: Promise<string> | undefined

  const closedError = (): AgentError => new AgentError('mcp', 'mcp_transport', 'mcp sse transport is closed')

  function failPending(error: unknown): void {
    if (streamError === undefined) streamError = error
    const waiters = [...pending.values()]
    pending.clear()
    for (const waiter of waiters) waiter.reject(error)
  }

  function readLoop(events: AsyncIterator<SSEEvent>): void {
    void (async () => {
      for (;;) {
        let next: IteratorResult<SSEEvent>
        try {
          next = await events.next()
        } catch (error) {
          failPending(closed ? closedError() : transportFailure(sseUrl, 'sse.read', error))
          return
        }
        if (next.done) {
          failPending(new AgentError('mcp', 'mcp_transport', `mcp sse stream from ${hostOf(sseUrl)} closed`))
          return
        }
        if (next.value.event !== 'message') continue
        let parsed: unknown
        try {
          parsed = JSON.parse(next.value.data)
        } catch (error) {
          failPending(new AgentError('mcp', 'mcp_transport', 'mcp sse message is not valid JSON', { cause: error }))
          return
        }
        const key = responseIdKeyOf(parsed)
        if (key === undefined) continue
        const waiter = pending.get(key)
        if (waiter !== undefined) {
          pending.delete(key)
          waiter.resolve(parsed as object)
        }
      }
    })()
  }

  async function connect(): Promise<string> {
    let response: Response
    try {
      response = await fetchImpl(sseUrl, {
        headers: { accept: 'text/event-stream', ...config.headers },
        signal: controller.signal,
      })
    } catch (error) {
      throw transportFailure(sseUrl, 'sse.connect', error)
    }
    if (response.status < 200 || response.status >= 300) {
      await discardBody(response)
      throw httpStatusError(sseUrl, response.status)
    }
    if (response.body === null) {
      throw new AgentError('mcp', 'mcp_transport', `mcp sse stream from ${hostOf(sseUrl)} has no body`)
    }
    const events = parseSSEBody(response.body)[Symbol.asyncIterator]()
    for (;;) {
      let next: IteratorResult<SSEEvent>
      try {
        next = await events.next()
      } catch (error) {
        throw transportFailure(sseUrl, 'sse.endpoint', error)
      }
      if (next.done) {
        throw new AgentError(
          'mcp',
          'mcp_transport',
          `mcp sse stream from ${hostOf(sseUrl)} ended before the endpoint event`,
        )
      }
      if (next.value.event !== 'endpoint') continue
      let endpoint: string
      try {
        endpoint = resolveSSEEndpoint(sseUrl, next.value.data)
      } catch (error) {
        // Dispose the suspended generator so its finally cancels the body
        // stream — otherwise the SSE connection leaks until close().
        try {
          await events.return?.(undefined)
        } catch {
          // The resolve error is the interesting one.
        }
        throw error
      }
      readLoop(events)
      return endpoint
    }
  }

  function ensureConnected(): Promise<string> {
    if (connecting === undefined) {
      connecting = connect().catch((error: unknown) => {
        connecting = undefined
        throw error
      })
    }
    return connecting
  }

  return {
    async send(payload: object): Promise<object> {
      if (closed) throw closedError()
      let endpoint: string
      try {
        endpoint = await ensureConnected()
      } catch (error) {
        // A close-induced abort is terminal, not a transient timeout.
        throw closed ? closedError() : error
      }
      const id = requestIdOf(payload)
      if (id === undefined) {
        try {
          await postJSONRPC(fetchImpl, endpoint, config.headers, payload, controller.signal)
        } catch (error) {
          throw closed ? closedError() : error
        }
        return {}
      }
      if (streamError !== undefined) throw streamError
      const key = String(id)
      const fromStream = new Promise<object>((resolve, reject) => {
        pending.set(key, { resolve, reject })
      })
      // Keep a rejection handler attached: the direct-response path may
      // abandon this promise while failPending rejects it.
      void fromStream.catch(() => undefined)
      try {
        const direct = await postJSONRPC(fetchImpl, endpoint, config.headers, payload, controller.signal)
        // A direct response that races close() must not outlive the
        // transport: pending waiters were already rejected with the same
        // closed error.
        if (closed) throw closedError()
        if (direct !== undefined) {
          pending.delete(key)
          return direct
        }
        return await fromStream
      } catch (error) {
        pending.delete(key)
        throw closed ? closedError() : error
      }
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      controller.abort()
      failPending(closedError())
    },
  }
}

/**
 * One POST delivery. Resolves with the JSON-RPC response object, or with
 * `undefined` when the server accepted the message without a response body
 * (202/204, or any 2xx for a notification).
 */
async function postJSONRPC(
  fetchImpl: typeof fetch,
  endpoint: string,
  headers: Record<string, string> | undefined,
  payload: object,
  signal: AbortSignal,
): Promise<object | undefined> {
  const id = requestIdOf(payload)
  const method = methodOf(payload)
  let response: Response
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (error) {
    throw transportFailure(endpoint, method, error)
  }
  if (response.status === 202 || response.status === 204) {
    await discardBody(response)
    return undefined
  }
  if (response.status < 200 || response.status >= 300) {
    await discardBody(response)
    throw httpStatusError(endpoint, response.status)
  }
  if (id === undefined) {
    await discardBody(response)
    return undefined
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  if (contentType.includes('text/event-stream')) {
    if (response.body === null) {
      throw new AgentError('mcp', 'mcp_transport', `mcp response for ${method} from ${hostOf(endpoint)} has no body`)
    }
    return readResponseFromSSEBody(response.body, String(id), endpoint, method)
  }
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    throw transportFailure(endpoint, method, error)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw decodeError(endpoint, method, error)
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw decodeError(endpoint, method, undefined)
  }
  const responseKey = responseIdKeyOf(parsed)
  if (responseKey !== undefined && responseKey !== String(id)) {
    throw new AgentError('mcp', 'mcp_transport', `mcp response for ${method} from ${hostOf(endpoint)} had an unexpected id`, {
      providerDiagnostics: { endpointHost: hostOf(endpoint) },
    })
  }
  return parsed
}

/** Reads `message` events from an SSE body until the id-matched response. */
async function readResponseFromSSEBody(
  body: ReadableStream<Uint8Array>,
  expectedId: string,
  endpoint: string,
  method: string,
): Promise<object> {
  try {
    for await (const event of parseSSEBody(body)) {
      if (event.event !== 'message') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(event.data)
      } catch (error) {
        throw decodeError(endpoint, method, error)
      }
      if (responseIdKeyOf(parsed) === expectedId) return parsed as object
    }
  } catch (error) {
    // Classify raw stream-read failures (abort, body timeout) but pass
    // through errors this loop already shaped.
    if (AgentError.from(error) !== undefined) throw error
    throw transportFailure(endpoint, method, error)
  }
  throw new AgentError(
    'mcp',
    'mcp_transport',
    `mcp sse response for ${method} from ${hostOf(endpoint)} is missing a JSON-RPC message`,
    { providerDiagnostics: { endpointHost: hostOf(endpoint) } },
  )
}

interface SSEEvent {
  event: string
  data: string
}

/**
 * Minimal incremental SSE parser: joins multi-`data:` lines with `\n`,
 * handles CRLF, ignores comments and unknown fields, flushes a trailing
 * event at stream end, and cancels the reader on early exit.
 */
async function* parseSSEBody(body: ReadableStream<Uint8Array>): AsyncGenerator<SSEEvent, void, undefined> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let eventName = 'message'
  let dataLines: string[] = []

  const handleLine = (rawLine: string): SSEEvent | undefined => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      if (dataLines.length === 0) {
        eventName = 'message'
        return undefined
      }
      const event = { event: eventName, data: dataLines.join('\n') }
      eventName = 'message'
      dataLines = []
      return event
    }
    if (line.startsWith(':')) return undefined
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') eventName = value
    else if (field === 'data') dataLines.push(value)
    return undefined
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        const event = handleLine(line)
        if (event !== undefined) yield event
        newline = buffer.indexOf('\n')
      }
    }
    buffer += decoder.decode()
    if (buffer !== '') {
      const event = handleLine(buffer)
      if (event !== undefined) yield event
    }
    if (dataLines.length > 0) yield { event: eventName, data: dataLines.join('\n') }
  } finally {
    try {
      await reader.cancel()
    } catch {
      // The stream already errored; nothing left to release.
    }
    reader.releaseLock()
  }
}

function resolveSSEEndpoint(baseUrl: string, data: string): string {
  let endpoint = data.trim()
  if (endpoint === '') {
    throw new AgentError('mcp', 'mcp_transport', 'mcp sse endpoint event is empty')
  }
  if (endpoint.startsWith('{')) {
    let payload: { url?: unknown; uri?: unknown; endpoint?: unknown }
    try {
      payload = JSON.parse(endpoint) as { url?: unknown; uri?: unknown; endpoint?: unknown }
    } catch (error) {
      throw new AgentError('mcp', 'mcp_transport', 'mcp sse endpoint event is not valid JSON', { cause: error })
    }
    const candidate = [payload.url, payload.uri, payload.endpoint].find(
      value => typeof value === 'string' && value !== '',
    )
    if (typeof candidate !== 'string') {
      throw new AgentError('mcp', 'mcp_transport', 'mcp sse endpoint event is missing a URL')
    }
    endpoint = candidate
  }
  try {
    return new URL(endpoint, baseUrl).toString()
  } catch (error) {
    throw new AgentError('mcp', 'mcp_transport', 'mcp sse endpoint event URL is invalid', { cause: error })
  }
}

function validateEndpoint(rawUrl: string | undefined, transport: string): string {
  const endpoint = rawUrl?.trim() ?? ''
  if (endpoint === '') {
    throw new AgentError('config', 'config', `mcp ${transport} url is required`)
  }
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch (error) {
    throw new AgentError('config', 'config', `mcp ${transport} url is invalid`, { cause: error })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AgentError('config', 'config', `mcp ${transport} url must use http or https`)
  }
  if (parsed.host === '') {
    throw new AgentError('config', 'config', `mcp ${transport} url requires a host`)
  }
  return endpoint
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return '<redacted-url>'
  }
}

function httpStatusError(url: string, status: number): AgentError {
  return new AgentError('mcp', 'mcp_transport', `mcp http request to ${hostOf(url)} failed with status ${status}`, {
    providerDiagnostics: { httpStatus: status, endpointHost: hostOf(url) },
  })
}

function transportFailure(url: string, method: string, cause: unknown): AgentError {
  const timeout = isAbortLike(cause)
  return new AgentError(
    'mcp',
    'mcp_transport',
    `mcp ${method} request to ${hostOf(url)} failed${timeout ? ': timed out' : ''}`,
    {
      cause,
      modelErrorSubcategory: timeout ? 'timeout' : 'transport_error',
      providerDiagnostics: { endpointHost: hostOf(url) },
    },
  )
}

function decodeError(url: string, method: string, cause: unknown): AgentError {
  return new AgentError(
    'mcp',
    'mcp_transport',
    `mcp response for ${method} from ${hostOf(url)} is not a valid JSON-RPC message`,
    {
      ...(cause !== undefined ? { cause } : {}),
      providerDiagnostics: { endpointHost: hostOf(url) },
    },
  )
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

function requestIdOf(payload: object): number | string | undefined {
  const id = (payload as { id?: unknown }).id
  return typeof id === 'number' || typeof id === 'string' ? id : undefined
}

function responseIdKeyOf(response: unknown): string | undefined {
  if (typeof response !== 'object' || response === null) return undefined
  const id = (response as { id?: unknown }).id
  return typeof id === 'number' || typeof id === 'string' ? String(id) : undefined
}

function methodOf(payload: object): string {
  const method = (payload as { method?: unknown }).method
  return typeof method === 'string' ? method : 'unknown'
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Nothing useful to do with a failed discard.
  }
}
