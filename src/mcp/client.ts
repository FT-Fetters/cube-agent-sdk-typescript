/**
 * Transport-neutral MCP client core: JSON-RPC 2.0 request management, the
 * initialize handshake, tools/list pagination, and the Tool bridge.
 *
 * Retry policy lives here, not in transports: `initialize`, `tools/list`,
 * and `ping` are retried on transient failures (timeout/408/429/5xx, at most
 * 3 attempts with short backoff). `tools/call` is NEVER retried to avoid
 * duplicated side effects.
 */

import { AgentError, MCPRPCError } from '../errors.js'
import type { Tool, ToolExecutionContext } from '../tools/tool.js'
import type { ToolParametersSchema, ToolResult } from '../types.js'
import { MCP_PROTOCOL_VERSION, type MCPServerConfig, type MCPServerInfo, type MCPToolDescriptor, type MCPTransport } from './types.js'

const RETRYABLE_METHODS = new Set(['initialize', 'tools/list', 'ping'])
const MAX_ATTEMPTS = 3
const BACKOFF_MS: readonly number[] = [20, 50]

const CLIENT_INFO = { name: 'cube-agent-sdk', version: '0.0.0' }

/**
 * An MCP client bound to one server. Create with {@link MCPClient.connect};
 * the constructor is private because a client is only usable after the
 * `initialize` handshake completes.
 */
export class MCPClient {
  /** Server name from config (trimmed), falling back to `mcp-<transport>`. */
  readonly name: string

  private readonly transport: MCPTransport
  private nextId = 1
  private closed = false
  private info: MCPServerInfo | undefined
  private descriptors: MCPToolDescriptor[] | undefined
  private knownNames: Set<string> | undefined

  private constructor(config: MCPServerConfig, transport: MCPTransport) {
    const name = config.name.trim()
    this.name = name !== '' ? name : `mcp-${config.transport}`
    this.transport = transport
  }

  /**
   * Connects to an MCP server: sends `initialize` and the
   * `notifications/initialized` notification before returning. A handshake
   * failure disposes the transport.
   */
  static async connect(config: MCPServerConfig, transport: MCPTransport): Promise<MCPClient> {
    const client = new MCPClient(config, transport)
    try {
      await client.initialize()
    } catch (error) {
      try {
        await transport.close()
      } catch {
        // The handshake error is the interesting one.
      }
      throw error
    }
    return client
  }

  /** Server identity reported by the `initialize` handshake, when provided. */
  get serverInfo(): MCPServerInfo | undefined {
    return this.info === undefined ? undefined : { ...this.info }
  }

  /**
   * Returns the server's tools bridged to SDK {@link Tool} values. The tool
   * list is fetched lazily once and cached; use {@link refreshTools} to
   * re-fetch after server-side changes.
   */
  async tools(): Promise<Tool[]> {
    this.ensureOpen()
    const descriptors = this.descriptors ?? (await this.fetchDescriptors())
    return descriptors.map(descriptor => this.bridgeTool(descriptor))
  }

  /** Re-fetches the tool list, replacing the descriptor cache. */
  async refreshTools(): Promise<Tool[]> {
    this.ensureOpen()
    const descriptors = await this.fetchDescriptors()
    return descriptors.map(descriptor => this.bridgeTool(descriptor))
  }

  /**
   * Invokes an MCP tool via `tools/call`. Unknown names fail with code
   * `mcp_tool_not_found` (from the cache, without a server round-trip, once
   * the tool list has loaded). A result with `isError` does NOT throw; the
   * flag is surfaced as `metadata.mcpIsError`.
   */
  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    this.ensureOpen()
    await this.ensureKnownTool(name)
    const params: Record<string, unknown> = {
      name,
      ...(Object.keys(args).length > 0 ? { arguments: structuredClone(args) } : {}),
    }
    const result = await this.request('tools/call', params, name)
    return this.toToolResult(name, result)
  }

  /** Verifies the server responds to a lightweight MCP `ping`. */
  async health(): Promise<void> {
    this.ensureOpen()
    await this.request('ping', {})
  }

  /** Closes the underlying transport. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.transport.close()
  }

  private async initialize(): Promise<void> {
    const result = await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { ...CLIENT_INFO },
    })
    this.info = parseServerInfo(result)
    await this.notify('notifications/initialized')
  }

  private async request(method: string, params?: Record<string, unknown>, toolName?: string): Promise<unknown> {
    const id = this.nextId++
    const payload: Record<string, unknown> = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }
    const attempts = RETRYABLE_METHODS.has(method) ? MAX_ATTEMPTS : 1
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await this.transport.send(payload)
        return this.unwrapResponse(response, method, toolName)
      } catch (error) {
        if (attempt >= attempts || !isTransientMCPError(error)) {
          throw wrapMCPError(error, method, toolName)
        }
      }
      await sleep(BACKOFF_MS[attempt - 1] ?? 100)
    }
  }

  private async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const payload: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    }
    try {
      await this.transport.send(payload)
    } catch (error) {
      throw wrapMCPError(error, method)
    }
  }

  private unwrapResponse(response: object, method: string, toolName?: string): unknown {
    const body = response as { result?: unknown; error?: unknown }
    if (body.error !== undefined && body.error !== null) {
      throw rpcErrorFrom(body.error, method, toolName)
    }
    if (!('result' in body)) {
      throw new AgentError('mcp', 'mcp_transport', `mcp response for ${method} is missing a result`, {
        operation: operationOf(method),
        ...(toolName !== undefined ? { toolName } : {}),
      })
    }
    return body.result
  }

  private async ensureKnownTool(name: string): Promise<void> {
    if (this.knownNames === undefined) await this.fetchDescriptors()
    if (this.knownNames?.has(name)) return
    throw new AgentError('mcp', 'mcp_tool_not_found', `mcp tool not found: ${name}`, {
      operation: 'mcp.tool.lookup',
      toolName: name,
    })
  }

  private async fetchDescriptors(): Promise<MCPToolDescriptor[]> {
    const all: MCPToolDescriptor[] = []
    let cursor: string | undefined
    for (;;) {
      // The first page omits `params` entirely; later pages pass the cursor.
      const result = await this.request('tools/list', cursor === undefined ? undefined : { cursor })
      const page = (typeof result === 'object' && result !== null ? result : {}) as {
        tools?: unknown
        nextCursor?: unknown
      }
      if (Array.isArray(page.tools)) {
        for (const entry of page.tools) {
          const descriptor = parseToolDescriptor(entry)
          if (descriptor !== undefined) all.push(descriptor)
        }
      }
      cursor = typeof page.nextCursor === 'string' && page.nextCursor !== '' ? page.nextCursor : undefined
      if (cursor === undefined) break
    }
    this.descriptors = all
    this.knownNames = new Set(all.map(descriptor => descriptor.name))
    return all
  }

  private bridgeTool(descriptor: MCPToolDescriptor): Tool {
    const client = this
    return {
      name: descriptor.name,
      description: descriptor.description ?? '',
      ...(descriptor.inputSchema !== undefined
        ? { parameters: structuredClone(descriptor.inputSchema) as unknown as ToolParametersSchema }
        : {}),
      async execute(args: Record<string, unknown>, context: ToolExecutionContext): Promise<ToolResult> {
        const result = await client.callTool(descriptor.name, args)
        return { ...result, callId: context.call.id, name: context.call.name }
      },
    }
  }

  private toToolResult(name: string, raw: unknown): ToolResult {
    const result = (typeof raw === 'object' && raw !== null ? raw : {}) as {
      content?: unknown
      isError?: unknown
      structuredContent?: unknown
    }
    const parts: string[] = []
    if (Array.isArray(result.content)) {
      for (const item of result.content) {
        const block = (typeof item === 'object' && item !== null ? item : {}) as { type?: unknown; text?: unknown }
        if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
    const metadata: Record<string, unknown> = {
      mcpServer: this.name,
      mcpTool: name,
      mcpIsError: result.isError === true,
    }
    if (result.structuredContent !== undefined && result.structuredContent !== null) {
      metadata['mcpStructuredContent'] = JSON.stringify(result.structuredContent)
    }
    return { callId: '', name, content: parts.join('\n'), metadata }
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new AgentError('mcp', 'mcp_transport', `mcp client ${this.name} is closed`)
    }
  }
}

function parseServerInfo(result: unknown): MCPServerInfo | undefined {
  if (typeof result !== 'object' || result === null) return undefined
  const body = result as { serverInfo?: unknown; protocolVersion?: unknown }
  const info: MCPServerInfo = {}
  if (typeof body.protocolVersion === 'string') info.protocolVersion = body.protocolVersion
  if (typeof body.serverInfo === 'object' && body.serverInfo !== null) {
    const server = body.serverInfo as { name?: unknown; version?: unknown }
    if (typeof server.name === 'string') info.name = server.name
    if (typeof server.version === 'string') info.version = server.version
  }
  return Object.keys(info).length > 0 ? info : undefined
}

function parseToolDescriptor(entry: unknown): MCPToolDescriptor | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined
  const raw = entry as { name?: unknown; title?: unknown; description?: unknown; inputSchema?: unknown }
  if (typeof raw.name !== 'string' || raw.name === '') return undefined
  return {
    name: raw.name,
    ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    ...(typeof raw.inputSchema === 'object' && raw.inputSchema !== null
      ? { inputSchema: structuredClone(raw.inputSchema) as Record<string, unknown> }
      : {}),
  }
}

function rpcErrorFrom(rpcError: unknown, method: string, toolName?: string): MCPRPCError {
  const shape = (typeof rpcError === 'object' && rpcError !== null ? rpcError : {}) as {
    code?: unknown
    message?: unknown
    data?: unknown
  }
  const code = typeof shape.code === 'number' ? shape.code : 0
  const message = typeof shape.message === 'string' ? shape.message : ''
  return new MCPRPCError(code, message, shape.data, {
    operation: operationOf(method),
    ...(toolName !== undefined ? { toolName } : {}),
  })
}

/** Non-AgentError transport failures get wrapped for stable classification. */
function wrapMCPError(error: unknown, method: string, toolName?: string): unknown {
  if (AgentError.from(error) !== undefined) return error
  return new AgentError('mcp', 'mcp_transport', `mcp ${method} request failed`, {
    cause: error,
    operation: operationOf(method),
    ...(toolName !== undefined ? { toolName } : {}),
  })
}

function operationOf(method: string): string {
  return `mcp.${method.replaceAll('/', '.')}`
}

function isTransientMCPError(error: unknown): boolean {
  const agentError = AgentError.from(error)
  if (agentError === undefined || agentError.code !== 'mcp_transport') return false
  if (agentError.modelErrorSubcategory === 'timeout') return true
  const status = agentError.providerDiagnostics?.httpStatus
  return status === 408 || status === 429 || (status !== undefined && status >= 500 && status < 600)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
