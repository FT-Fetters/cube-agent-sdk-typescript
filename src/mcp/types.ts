/**
 * MCP (Model Context Protocol) configuration and transport contracts.
 *
 * The client core ({@link ../client.js MCPClient}) speaks JSON-RPC 2.0 over a
 * pluggable {@link MCPTransport}. HTTP and SSE transports are fetch-based and
 * environment-agnostic; the stdio transport lives in the `/node` entry point.
 */

/** The MCP protocol revision this SDK negotiates during `initialize`. */
export const MCP_PROTOCOL_VERSION = '2025-11-25'

/** Connection settings for one MCP server. */
export interface MCPServerConfig {
  name: string
  transport: 'stdio' | 'http' | 'sse'
  /** stdio: executable to spawn. */
  command?: string
  /** stdio: arguments passed to the executable. */
  args?: string[]
  /** stdio: extra environment variables. Never included in errors or telemetry. */
  env?: Record<string, string>
  /** http/sse: server endpoint URL. */
  url?: string
  /** http/sse: extra request headers (e.g. authorization). Never logged. */
  headers?: Record<string, string>
  /** http/sse: fetch implementation override for tests and proxies. */
  fetch?: typeof fetch
}

/**
 * A JSON-RPC 2.0 request/response transport.
 *
 * The client core builds complete JSON-RPC payloads and manages message ids;
 * `send` resolves with the JSON-RPC response object for requests, and with an
 * empty object for notifications (payloads without an `id`). Retry policy
 * also lives in the client core: transports perform exactly one delivery
 * attempt per `send`.
 */
export interface MCPTransport {
  send(payload: object): Promise<object>
  close(): Promise<void>
}

/** A tool descriptor returned by MCP `tools/list`. */
export interface MCPToolDescriptor {
  name: string
  title?: string
  description?: string
  /**
   * Raw MCP JSON Schema, preserved verbatim. The SDK's lenient argument
   * validator ignores unknown keywords, so no down-conversion is applied.
   */
  inputSchema?: Record<string, unknown>
}

/** Server identity reported by the MCP `initialize` handshake. */
export interface MCPServerInfo {
  name?: string
  version?: string
  /** Protocol version the server settled on. */
  protocolVersion?: string
}
