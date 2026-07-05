# Errors

Every failure the SDK raises is an `AgentError`: one class with a stable machine-readable `code` (the TypeScript analogue of the Go SDK's sentinel errors), a `category` for branching and telemetry, correlation fields (run, request, tool, trace), and the original failure preserved on the standard `cause` chain. Codes and categories are stable API — match on them, never on message text, which may change between releases. Provider failures additionally carry sanitized `providerDiagnostics` and a `modelErrorSubcategory`; raw provider bodies and transport text stay on `cause` and never enter an error message. All symbols come from the core entry, `@cubence/cube-agent-sdk`.

## Anatomy of an AgentError

```ts
class AgentError extends Error {
  readonly category: ErrorCategory        // 'model' | 'tool' | 'approval' | 'schema' | 'mcp' | 'compact'
                                          // | 'subagent' | 'streaming' | 'session' | 'hook' | 'config'
  readonly code: AgentErrorCode           // stable machine-readable discriminant (full list below)

  // Correlation and audit context — set when known at the failure site:
  readonly operation: string | undefined          // e.g. 'model.generate', 'run.acquire'
  readonly agentId: string | undefined
  readonly runId: string | undefined
  readonly traceId: string | undefined            // from the run's traceContext
  readonly spanId: string | undefined
  readonly traceState: string | undefined
  readonly requestId: string | undefined          // same IDs the observability events carry
  readonly parentRequestId: string | undefined
  readonly toolName: string | undefined
  readonly subagentId: string | undefined
  readonly round: number | undefined

  // Model failures only:
  readonly providerDiagnostics: ProviderDiagnostics | undefined
  readonly modelErrorSubcategory: ModelErrorSubcategory | undefined
}
```

`message` and `cause` behave like any `Error`. The correlation fields use the same values as the [observability events](observability.md#request-ids-and-parent-chaining), so a caught error can be joined against telemetry.

## Checking errors: `is` / `from`, not `instanceof`

```ts
import { AgentError } from '@cubence/cube-agent-sdk'

try {
  await agent.run(input)
} catch (err) {
  if (AgentError.is(err, 'approval_denied')) {
    return // expected policy outcome, not a bug
  }
  const info = AgentError.from(err)
  console.error(info?.category, info?.code, info?.runId, info?.requestId)
  throw err
}
```

- `AgentError.is(error, code)` — true when the error **or anything in its `cause` chain** is an `AgentError` with that code. The analogue of Go's `errors.Is`.
- `AgentError.from(error)` — the first `AgentError` in the `cause` chain (walks up to 64 levels), or `undefined`. The analogue of Go's `errors.As`.
- `isAgentError(error)` — a plain type guard (`error instanceof AgentError`, no chain walk).

Prefer `is`/`from` over a bare `instanceof AgentError` for two reasons: they walk the `cause` chain (wrappers like the reliability layer or your own code may nest the AgentError), and they match subclasses (`ToolValidationError` et al. below) uniformly.

Three convenience extractors also walk the chain:

- `providerDiagnosticsFromError(err)` — the diagnostics from the first `AgentError` carrying them.
- `modelErrorSubcategoryFromError(err)` — likewise for the subcategory.
- `isAbortError(err)` — true for `AgentError` code `'aborted'` **or** a DOM/Node `AbortError` anywhere in the chain; use it to treat cancellation as non-exceptional regardless of who aborted.

### The IPC caveat (Electron, workers)

`AgentError.is` and `AgentError.from` rely on prototype identity (`instanceof`) under the hood, so they only work **in the realm that threw the error**. An error that crosses a structured-clone boundary — `ipcMain`/`ipcRenderer`, `postMessage`, `worker_threads` — arrives without the `AgentError` prototype (and, depending on the serializer, without its custom fields), so neither `instanceof` nor `AgentError.is` will match on the other side.

The pattern: normalize in the process that ran the agent, ship plain fields, and branch on the `code` string at the receiver. Every field on `AgentError` is a string, number, or plain object, so an extracted payload survives structured clone intact:

```ts
// main process — extract before crossing IPC
import { AgentError } from '@cubence/cube-agent-sdk'

function toIpcError(err: unknown) {
  const info = AgentError.from(err)
  if (info === undefined) return { code: 'unknown' as const, message: String(err) }
  return {
    code: info.code,
    category: info.category,
    message: info.message,
    runId: info.runId,
    requestId: info.requestId,
    toolName: info.toolName,
    providerDiagnostics: info.providerDiagnostics,
  }
}

// renderer — plain field comparison, no class identity needed
if (payload.code === 'approval_denied') {
  showDenialToast(payload.message)
}
```

The same identity issue appears without IPC if two copies of the SDK end up in one process (for example mixing `require` and `import` of the package, which load the CJS and ESM builds separately, or duplicated installs in a monorepo): an `AgentError` from copy A is not `instanceof` copy B's class. Deduplicate the dependency, or fall back to field checks (`(err as AgentError).code === '…'`) at such seams.

## Error categories

```ts
type ErrorCategory =
  | 'model' | 'tool' | 'approval' | 'schema' | 'mcp' | 'compact'
  | 'subagent' | 'streaming' | 'session' | 'hook' | 'config'
```

Categories are for coarse branching, logging, and telemetry (they appear as `errorCategory` on observations and as the `error_category` metric label). The category is not derivable from the code in general — for example, code `'aborted'` appears with category `'config'`, `'streaming'`, or `'model'` depending on where cancellation was detected, and subagent management failures use category `'subagent'` with code `'config'`. Branch on `code` for exact conditions and on `category` for buckets.

## Error codes

The full `AgentErrorCode` union, with the category each code is raised under and when you'll see it:

| Code | Category | Raised when |
| --- | --- | --- |
| `approval_denied` | `approval` | The approval policy returned `approved: false`, or the policy itself threw (fail-closed). Terminal for the run. |
| `tool_not_found` | `tool` | The model called a tool name that is not registered on the agent. |
| `tool_validation` | `schema` | Tool arguments failed the tool's JSON Schema (`ToolValidationError` below). |
| `tool_concurrency_limit_exceeded` | `tool` | `safety.maxConcurrency` slots were all busy; calls are rejected, never queued. |
| `tool_result_too_large` | `tool` | Result `content` exceeded `safety.maxResultBytes` (metadata is not counted). |
| `tool_timeout` | `tool` | Execution exceeded `safety.timeoutMs`; the tool's `AbortSignal` is aborted. |
| `tool_execution` | `tool` | The tool's `execute` threw at runtime. |
| `max_tool_rounds_exceeded` | `tool` | The model was still requesting tools after `maxToolRounds` (default 4). Terminal. |
| `streaming_unsupported` | `streaming` | `runStream` was called on a model without a `stream` method. |
| `streaming_tool_calls_unsupported` | `streaming` | Reserved (Go-sentinel parity) for stream models that cannot stream tool calls. No built-in component raises it; custom models may. |
| `mcp_process_exited` | `mcp` | A stdio MCP server exited or crashed; all pending requests reject with this code. |
| `mcp_rpc` | `mcp` | The MCP server returned a JSON-RPC error (`MCPRPCError` below). |
| `mcp_tool_not_found` | `mcp` | `callTool` with a name absent from the server's tool list. |
| `mcp_transport` | `mcp` | Transport-level MCP failure: HTTP/SSE errors, handshake failures, timeouts, malformed frames. |
| `subagent_not_found` | `subagent` | `sendMessageToSubagent` with an unknown subagent ID. |
| `session_not_found` | `session` | The session store has no record for the ID (`SessionPersistenceError`). |
| `session_version_mismatch` | `session` | Optimistic-concurrency conflict on save, or a snapshot schema newer than this SDK supports (carries a `migrationHint`). |
| `session_invalid_record` | `session` | A malformed session record or snapshot. |
| `session_event_conflict` | `session` | Append-only session event log sequence conflict. |
| `model_api_unsupported` | `config` | `createModel` with an unknown `apiType`. |
| `capability_mismatch` | `config` | The model declares capabilities and a required one is missing (`CapabilityMismatchError` below). |
| `model_error` | `model` | Provider/model failure: HTTP error status, transport failure, undecodable response, a stream that ended without a terminal event, or reliability-layer timeouts. Carries `providerDiagnostics` / `modelErrorSubcategory` when known. |
| `reliable_rate_limited` | `model` | `createReliableModel`'s local rate limit window is full. |
| `reliable_circuit_open` | `model` | The circuit breaker is open. |
| `reliable_budget_exceeded` | `model` | The request or token budget is exhausted. |
| `run_active` | `config` | Re-entrant run detected: `run`/`runStream` called with the `AbortSignal` of a run already active on this agent (e.g. from inside one of its own tools). |
| `run_acquire` | `config` | The signal aborted while waiting for the agent's run slot (runs are serialized per agent). |
| `hook_rejected` | `hook` | A hook threw for a lifecycle event; the original error is the `cause`. Terminal. |
| `compact_failed` | `compact` | The compactor threw. |
| `aborted` | varies | The run was canceled via `AbortSignal` (category `'config'` in most paths, `'streaming'` when `finalMessage()` resolves after a silently ended stream, `'model'` from the reliability layer). Prefer `isAbortError(err)`. |
| `config` | `config`, `subagent` | Invalid configuration or usage: empty tool/skill names, invalid compaction or reliability options, duplicate subagent IDs, `sendToParent` without a parent, and similar. |
| `unknown` | varies | Fallback for unclassifiable failures — e.g. `FileSessionStore` wraps unexpected filesystem errors as category `'session'`, code `'unknown'`. |

Not every failure ends the run. Inside a run, tool-correctable failures — `tool_not_found`, `tool_validation`, `tool_timeout`, `tool_concurrency_limit_exceeded`, `tool_result_too_large`, `tool_execution` — are fed back to the model as a tool message so it can self-correct; only `approval` and `hook` category failures (and abort) are terminal during tool handling. You will still see the correctable codes thrown from direct tool execution (`executeToolWithSafety`) and in `after_tool` telemetry. See [approvals.md](approvals.md#denial-is-terminal).

## Structured subclasses

Four failures carry extra typed fields. All of them are `AgentError`s, so `AgentError.is`/`from` and category/code matching work unchanged:

- **`ToolValidationError`** (`schema` / `tool_validation`) — `path`: the exact failing parameter path rooted at `$` (e.g. `$.items[2].name`; the root itself is `$`), and `reason`. Messages never include the rejected value.
- **`CapabilityMismatchError`** (`config` / `capability_mismatch`) — `missing`: the list of required capabilities the model does not declare, and `metadata`: diagnostic `{ provider?, apiType?, model? }` identification when the model declares it (also woven into the message as `(provider=…, api_type=…, model=…)`). Thrown by `assertModelCapabilities` and by the agent when tools/MCP/streaming are used with a model that declares capabilities lacking them. Models that declare nothing never raise this from the assert/precheck path; the *selection* helpers (`modelSatisfiesCapabilities`, `selectModelByCapabilities`) treat undeclared models as non-matching instead — see [models.md](models.md).
- **`SessionPersistenceError`** (`session` / one of the four `session_*` codes) — `sessionId`, `expectedVersion`, `schemaVersion`, `migrationHint`.
- **`MCPRPCError`** (`mcp` / `mcp_rpc`) — `rpcCode`, `rpcMessage`, `data`. Sanitization invariant: the error **message** reveals only the numeric code (`mcp rpc error -32602`); the server's message text stays on `rpcMessage` for programmatic access, so logging `err.message` cannot leak server-controlled text.

## Provider diagnostics

Built-in model adapters attach `ProviderDiagnostics` to HTTP, transport, and decode failures:

```ts
interface ProviderDiagnostics {
  provider?: string           // adapter name: 'anthropic-messages', 'openai-compatible', 'openai-responses'
  httpStatus?: number
  endpointHost?: string       // host only — never path, query, or credentials
  requestId?: string          // provider-side request ID
  retryAfter?: string         // Retry-After header value
  rateLimitLimit?: string     // rate limit header values, as strings
  rateLimitRemaining?: string
  rateLimitReset?: string
}
```

Absent or blank values are omitted. Request IDs are read from `x-request-id`, `request-id`, or `anthropic-request-id`; rate limit fields from the standard `x-ratelimit-*` / `ratelimit-*` headers plus the Anthropic `anthropic-ratelimit-{requests,tokens}-*` variants. Diagnostics never include full URLs, request/response bodies, prompts, tool arguments, API keys, authorization headers, or raw provider error text.

```ts
import { providerDiagnosticsFromError } from '@cubence/cube-agent-sdk'

const diag = providerDiagnosticsFromError(err)
if (diag?.httpStatus === 429) {
  scheduleRetry(diag.retryAfter) // e.g. '30' (seconds) or an HTTP date, verbatim from the header
}
```

The same diagnostics object appears on failed `after_model` events/observations and in the `agent.provider.*` telemetry attributes — see [observability.md](observability.md#stable-agent-attribute-names).

### Building diagnostics in custom adapters

Custom `Model` implementations can reuse the exact sanitization and classification of the built-in adapters:

```ts
import {
  modelDecodeError,
  modelErrorFromResponse,
  modelErrorFromTransport,
} from '@cubence/cube-agent-sdk'

let response: Response
try {
  response = await fetch(url, init)
} catch (cause) {
  throw modelErrorFromTransport('my-provider', url, cause) // 'timeout' or 'transport_error'
}
if (!response.ok) {
  throw modelErrorFromResponse('my-provider', url, response.status, response.headers)
}
let payload: unknown
try {
  payload = await response.json()
} catch (cause) {
  throw modelDecodeError('my-provider', url, cause) // 'decode_error'
}
```

All three return `AgentError('model', 'model_error', …)` with diagnostics and a subcategory attached; the messages carry only the status and endpoint host. `diagnosticsFromResponse(provider, url, response)` is also exported if you only want the sanitized diagnostics object.

## Model error subcategories

Model failures keep `'model'` as the category and `'model_error'` as the code; `modelErrorSubcategory` provides the safe, low-cardinality detail for logs and alert grouping:

| Subcategory | Classification |
| --- | --- |
| `auth` | HTTP 401 or 403 |
| `rate_limited` | HTTP 429 |
| `bad_request` | Other HTTP 400–499 |
| `server_error` | HTTP 500–599 |
| `timeout` | Transport failure with an abort/timeout anywhere in the cause chain (`AbortError`, `TimeoutError`, or `AgentError` code `'aborted'`) |
| `transport_error` | Any other fetch/transport failure |
| `decode_error` | Response (or stream) that could not be decoded — including a model stream that ends without a terminal event |
| `unknown` | Unclassified model/provider failures |

```ts
import { modelErrorSubcategoryFromError } from '@cubence/cube-agent-sdk'

switch (modelErrorSubcategoryFromError(err)) {
  case 'auth':         alertOncall('credentials'); break
  case 'rate_limited': backOff(); break
  case 'server_error': retryLater(); break
}
```

The subcategory also drives the reliability layer's retry decisions and appears as `agent.error.model_subcategory` / the `model_error_subcategory` metric label in telemetry.

## For Go SDK users: sentinels → codes

Go's sentinel errors plus `errors.Is`/`errors.As` collapse into `AgentError` codes plus `AgentError.is`/`AgentError.from`:

| Go | TypeScript |
| --- | --- |
| `errors.Is(err, sentinel)` | `AgentError.is(err, code)` |
| `errors.As(err, &agentErr)` | `AgentError.from(err)` |
| `ErrApprovalDenied` | `'approval_denied'` |
| `ErrToolNotFound` | `'tool_not_found'` |
| `ErrToolValidation` | `'tool_validation'` |
| `ErrMaxToolRoundsExceeded` | `'max_tool_rounds_exceeded'` |
| `ErrStreamingUnsupported` | `'streaming_unsupported'` |
| `ErrStreamingToolCallsUnsupported` | `'streaming_tool_calls_unsupported'` |
| `ErrMCPProcessExited` | `'mcp_process_exited'` |
| `ErrMCPRPC` | `'mcp_rpc'` |
| `ErrMCPToolNotFound` | `'mcp_tool_not_found'` |
| `ErrSubagentNotFound` | `'subagent_not_found'` |
| `ErrSessionNotFound` | `'session_not_found'` |
| `ErrSessionVersionMismatch` | `'session_version_mismatch'` |
| `ErrSessionInvalidRecord` | `'session_invalid_record'` |
| `ErrSessionEventConflict` | `'session_event_conflict'` |
| `ErrModelAPIUnsupported` | `'model_api_unsupported'` |
| `ProviderDiagnosticsFromError` | `providerDiagnosticsFromError` |
| `ModelErrorSubcategoryFromError` | `modelErrorSubcategoryFromError` |

Failures that Go represents as category-only `AgentError` values (no sentinel) have first-class codes in TypeScript — `tool_timeout`, `tool_execution`, `reliable_circuit_open`, `hook_rejected`, `aborted`, and the rest of the table above — so string matching on messages is never necessary. One behavioral difference worth knowing: `sendMessageToSubagent` rethrows the child's original error unwrapped, so `AgentError.is` sees the child's real code where Go rewraps into a subagent-category error. See [go-differences.md](go-differences.md) for the complete list of deviations.
