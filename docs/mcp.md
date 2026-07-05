# MCP

The SDK supports MCP (Model Context Protocol) in two ways. The **tool bridge** — `startMCPClient` — connects to an MCP server, runs the `initialize` handshake, discovers tools with `tools/list`, and exposes each server tool as a local SDK `Tool` you can register on an `Agent` like any other. Separately, **model-handled MCP** forwards server *metadata* to the model via the `mcpServers` agent option, for model adapters that manage MCP connections themselves. HTTP and SSE transports are fetch-based and environment-agnostic; the stdio transport spawns a subprocess and lives behind `@cubence/cube-agent-sdk/node`.

## Starting a client

Two entry points export `startMCPClient`:

- `@cubence/cube-agent-sdk` (core) — handles `'http'` and `'sse'`. Passing a `'stdio'` config throws a `config` error; the core entry has no `node:` imports so it stays bundleable for Electron renderers.
- `@cubence/cube-agent-sdk/node` — handles all three transports. It re-exports everything from core and shadows `startMCPClient` with a Node-aware version that dispatches `'stdio'` configs to `startMCPStdioClient`.

```ts
import { startMCPClient } from '@cubence/cube-agent-sdk/node'

// stdio: spawn a server subprocess (Node only)
const fsServer = await startMCPClient({
  name: 'filesystem',
  transport: 'stdio',
  command: 'mcp-filesystem',
  args: ['--root', '.'],
  env: { MODE: 'readonly' },
})

// http: POST JSON-RPC to an endpoint (works from the core entry too)
const remote = await startMCPClient({
  name: 'remote-tools',
  transport: 'http',
  url: 'https://mcp.example.com/rpc',
  headers: { authorization: `Bearer ${token}` },
})

// sse: connect to an event stream, discover the POST endpoint from it
const legacy = await startMCPClient({
  name: 'legacy-tools',
  transport: 'sse',
  url: 'https://mcp.example.com/events',
})
```

The transport-specific pieces are also exported when you want them directly: `startMCPStdioClient` and `createStdioTransport` from `/node`; `createHTTPTransport`, `createSSETransport`, and the `MCPClient` class from core.

`startMCPClient` resolves only after the MCP handshake completes: the client sends `initialize` (negotiating `MCP_PROTOCOL_VERSION`, currently `2025-11-25`) followed by the `notifications/initialized` notification. If the handshake fails, the transport is disposed before the error propagates — no orphaned subprocesses or connections.

### `MCPServerConfig`

| Field | Transports | Notes |
| --- | --- | --- |
| `name` | all | Required. Trimmed; the client name falls back to `mcp-<transport>` when blank. |
| `transport` | all | `'stdio' \| 'http' \| 'sse'`. |
| `command` | stdio | Required for stdio (`config` error when missing/blank). Executable to spawn. |
| `args` | stdio | Arguments passed to the executable. Default `[]`. |
| `env` | stdio | Extra environment variables, merged **over** the parent's: the child sees `{ ...process.env, ...config.env }`. Values never appear in errors or telemetry. |
| `url` | http, sse | Required (`config` error when missing). Must be a valid `http:`/`https:` URL with a host. |
| `headers` | http, sse | Extra request headers (e.g. authorization). Never logged. |
| `fetch` | http, sse | `fetch` implementation override for tests and proxies. |

Transport behavior in brief:

- **http** POSTs each JSON-RPC payload to `url` and understands both plain JSON and SSE-formatted ("streamable HTTP") response bodies. A `202`/`204` reply to a *request* is an error (`mcp_transport`) — this transport has no push channel to receive the response on.
- **sse** connects lazily on the first `send`: it opens `url` as a `text/event-stream`, waits for the `endpoint` event to discover the POST endpoint (a plain URI — relative resolved against `url` — or a JSON object with `url`/`uri`/`endpoint`), then POSTs requests there. Responses are matched by JSON-RPC id from `message` events on the stream, or taken from the POST body when the server replies inline. Because connection is lazy, the client core's retry of `initialize` also retries a failed connection.
- **stdio** spawns `command` and speaks newline-delimited JSON-RPC over stdin/stdout. The child's stderr is ignored. Server-initiated messages without an `id` (notifications) are ignored. If the process exits, every in-flight request rejects with `mcp_process_exited` (including the exit code or signal in the message).

## The `MCPClient` API

| Member | Behavior |
| --- | --- |
| `name` | Trimmed config name, or `mcp-<transport>` when blank. |
| `serverInfo` | `{ name?, version?, protocolVersion? }` reported by the `initialize` handshake, or `undefined`. Returns a copy. |
| `tools()` | Server tools bridged to SDK `Tool` values. The descriptor list is fetched lazily **once** and cached. |
| `refreshTools()` | Re-runs `tools/list`, replacing the cache. Use after server-side tool changes. |
| `callTool(name, args)` | Invokes `tools/call` and maps the result to a `ToolResult` (below). Unknown names fail with `mcp_tool_not_found` — from the cache, without a server round-trip, once the tool list has loaded. |
| `health()` | Sends a lightweight MCP `ping`; resolves on success. |
| `close()` | Closes the transport. Idempotent. Any call on a closed client throws `mcp_transport`. |

`tools/list` pagination is handled for you: the client follows `nextCursor` until the server stops returning one, so `tools()` always reflects the complete list.

`close()` on a stdio client ends the child's stdin and sends `SIGTERM`; if the process is still alive two seconds later it escalates to `SIGKILL` and waits for exit. On the http and sse transports, `close()` aborts in-flight POSTs and the SSE stream, so a pending `callTool`/`initialize` against a hung server rejects promptly with the transport-closed error instead of hanging. Always `close()` in a `finally` block — nothing reaps the subprocess for you.

## Tool bridging and raw schema passthrough

Each MCP tool descriptor becomes a plain SDK `Tool`:

- `name` and `description` are copied (description defaults to `''`).
- `parameters` is the server's `inputSchema` **preserved verbatim** (deep-copied, not down-converted). The SDK's argument validator is lenient and ignores JSON Schema keywords it does not understand (`$schema`, `anyOf`, `format`, …), so full MCP schemas pass through to the model unmangled while basic constraints are still enforced locally.
- `execute` delegates to `callTool` on the owning client and stamps the run's `callId`/`name` onto the result.

`callTool` maps the MCP result to a `ToolResult`:

- `content` is every `{ type: 'text' }` block's text, joined with `\n`. Non-text blocks are dropped.
- `metadata.mcpServer` / `metadata.mcpTool` identify the origin.
- `metadata.mcpIsError` — an MCP result with `isError: true` does **not** throw; the flag is surfaced here and the (usually error-describing) text still flows to the model as regular tool output.
- `metadata.mcpStructuredContent` — the result's `structuredContent`, JSON-stringified, when present.

Inside an agent run, a bridged tool that *throws* (transport failure, RPC error, process exit) is treated like any other tool failure: the error is fed back to the model as a tool message (`Tool call failed: … Fix the arguments or choose another approach.`) so it can self-correct. Only approval denials and hook rejections abort the run.

## Production wrapping with `withToolSafety`

Bridged tools carry **no risk class and no safety limits** — a bare MCP tool has effective risk `'unspecified'`, no timeout, no result-size cap. MCP tool descriptors are discovery metadata, not a security policy. Wrap every bridged tool before registering it:

```ts
import { Agent, allowRisksApproval, withToolSafety } from '@cubence/cube-agent-sdk'

const tools = (await client.tools()).map(tool =>
  withToolSafety(tool, {
    risk: 'read',
    timeoutMs: 2_000,
    maxConcurrency: 4,
    maxResultBytes: 8_192,
    scopes: [{ kind: 'mcp_server', value: 'filesystem-readonly' }],
  }),
)

const agent = new Agent({ model, tools, approvalPolicy: allowRisksApproval('read') })
```

`withToolSafety` merges the given fields over the tool's existing `safety` and leaves execution untouched. The limits are SDK-enforced: exceeding them fails the call with `tool_timeout`, `tool_concurrency_limit_exceeded`, or `tool_result_too_large` — all model feedback, not run failures. Pair the wrapper with a deny-by-default approval policy; note that `allowRisksApproval('read')` denies `'unspecified'` risk, so an unwrapped MCP tool is rejected by that policy — a safe failure mode.

Operational guidance carried over from the Go SDK: run separate MCP server instances for read-only and write/destructive capabilities, prefer read-only server modes and least-privilege credentials, and remember that while the SDK never retries `tools/call`, a server that ignores cancellation may still complete a side effect after your client-side `timeoutMs` fires. Design server tools for cancellation and idempotency where possible.

## Retry policy

Retry lives in the client core, never in transports (each `send` is exactly one delivery attempt):

- `initialize`, `tools/list`, and `ping` are retried on **transient** failures: transport timeouts, HTTP 408, 429, and 5xx. At most 3 attempts with short backoff (20 ms, then 50 ms).
- `tools/call` is **never retried**, regardless of failure kind — a duplicated call could duplicate a side effect. Notifications are not retried either.
- JSON-RPC *protocol* errors (`mcp_rpc`) are never considered transient.

If you need retries around a specific idempotent MCP tool, implement them explicitly in a wrapper where you can attest to the idempotency — the SDK will not guess.

## Error codes

All MCP failures are `AgentError`s with category `'mcp'` and one of four codes:

| Code | Meaning |
| --- | --- |
| `mcp_rpc` | The server returned a JSON-RPC error object. Thrown as `MCPRPCError` (below). |
| `mcp_process_exited` | stdio only: the server process exited or failed to spawn. Every pending request rejects with this code; the message includes the exit code or signal. |
| `mcp_tool_not_found` | `callTool` was given a name the server does not list. |
| `mcp_transport` | Everything else: connection/POST failures, non-2xx HTTP status, malformed responses, closed transports or clients, a request answered with 202/204 on plain HTTP. |

Configuration mistakes (missing `url`, missing stdio `command`, stdio via the core entry, unsupported transport values) fail earlier with category/code `'config'`.

`MCPRPCError` enforces a sanitization invariant: its `message` is only `mcp rpc error <code>` — the server-controlled message text never leaks into logs by default. The raw protocol fields are available programmatically:

```ts
import { AgentError, MCPRPCError } from '@cubence/cube-agent-sdk'

try {
  await client.callTool('search', { query })
} catch (err) {
  if (err instanceof MCPRPCError) {
    console.log(err.rpcCode)    // e.g. -32602
    console.log(err.rpcMessage) // raw server message — treat as untrusted
    console.log(err.data)       // raw error.data payload
  }
  if (AgentError.is(err, 'mcp_tool_not_found')) { /* stale tool cache? refreshTools() */ }
  if (AgentError.is(err, 'mcp_process_exited')) { /* restart / resupervise the server */ }
}
```

The same sanitization applies across the MCP layer: error messages and `providerDiagnostics` carry the endpoint **host** only (never full URLs or query strings), HTTP status codes, and the server label — never headers, response bodies, `env` values, or tool arguments. Transport-level failures include the low-level cause on `error.cause` for local debugging; `AgentError.is`/`AgentError.from` search the whole cause chain.

## Model-handled MCP: `mcpServers` on `Agent`

Some model adapters manage MCP connections provider-side. For those, do not bridge tools — hand the agent metadata instead, and it is forwarded on every `ModelRequest` as `request.mcpServers` (readable back via `agent.mcpServers()`, which returns a deep copy):

```ts
import { Agent } from '@cubence/cube-agent-sdk'

const agent = new Agent({
  model: mcpAwareModel,
  mcpServers: [
    { name: 'filesystem', transport: 'stdio', command: 'mcp-filesystem' },
    { name: 'remote-tools', transport: 'http', url: 'https://mcp.example.com/rpc' },
  ],
})
```

`MCPServerMetadata` is deliberately minimal — `{ name, transport, url?, command? }`. There is no `env`, `args`, or `headers`: this is descriptive metadata for the adapter, not a connection config, and nothing secret should ride on it. The SDK never connects to these servers itself; the adapter decides whether and how to use the metadata.

Two behaviors to know:

- **Capability gate.** When `mcpServers` is non-empty, each run asserts the model declares the `'mcp_server_metadata'` capability (via the optional `capabilities()` method). Models that declare no capabilities at all are treated permissively. The built-in Anthropic/OpenAI adapters do **not** declare it, so configuring `mcpServers` with a built-in model fails the run with `capability_mismatch` — use the tool bridge with those providers.
- **Inheritance.** The array is deep-copied at construction (later mutations of your array have no effect). `fork()` copies it to the sibling; `spawnSubagent` passes it to the child only with `inheritMCP: true`.

## Custom transports

`MCPTransport` is a public two-method interface — `send(payload): Promise<object>` and `close(): Promise<void>` — and `MCPClient.connect(config, transport)` accepts any implementation. The client core builds complete JSON-RPC payloads and manages ids; `send` must resolve with the JSON-RPC response object for requests and `{}` for notifications (payloads without an `id`), and must perform exactly one delivery attempt so the core's retry policy stays correct. This is how the SDK's own tests script MCP servers without a network.

## Runnable example

[`examples/mcp-stdio.ts`](../examples/mcp-stdio.ts) is a complete walkthrough that needs **no external binaries and no API key**: it spawns an inline Node script as a fake stdio MCP server, bridges its tools, wraps them with `withToolSafety`, drives a full agent run with a scripted model, and demonstrates `callTool`, `mcpIsError` metadata, `health`, `mcp_tool_not_found` handling, and clean shutdown:

```
node --experimental-strip-types examples/mcp-stdio.ts
```
