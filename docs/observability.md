# Observability

The SDK has two lifecycle extension points with a hard privacy boundary between them. **Hooks** receive full `AgentEvent` values — including the message, tool call, tool result, and raw error — and can veto an operation by throwing. **Observers** receive sanitized `Observation` values — correlation IDs, durations, token counts, hashes, and categories only — and can never affect execution: observer exceptions are caught and swallowed. Every run has a run ID, every lifecycle event a request ID with parent chaining, and optional W3C-style trace context flows through events, observations, and errors, so a full run is reconstructable from telemetry alone. All symbols on this page come from the core entry, `@cubence/cube-agent-sdk`.

## Hooks vs observers: the privacy boundary

| | Hook | Observer |
| --- | --- | --- |
| Receives | `AgentEvent` (full payloads: `message`, `toolCall`, `toolResult`, raw `error`) | `Observation` (IDs, timings, counters, hashes, categories; `failed` flag) |
| Can affect the run | Yes — throwing aborts the run with `AgentError('hook', 'hook_rejected')` | No — exceptions are swallowed |
| May be async | Yes (awaited) | No (synchronous `void` return) |
| Intended audience | In-process policy code inside your trust boundary | Logging/metrics/tracing pipelines, possibly external |
| Inherited by `spawnSubagent` | Only with `inheritHooks: true` | Always |

Route anything that leaves your process (log shippers, metrics backends, trace exporters) through an observer, not a hook: the `Observation` type is designed so that wiring it to external telemetry cannot leak prompts, arguments, results, or credentials. Reserve hooks for decisions that need the actual payloads.

```ts
import { Agent } from '@cubence/cube-agent-sdk'

const agent = new Agent({
  model,
  hooks: [
    async event => {
      // Hooks see everything and may veto by throwing.
      if (event.type === 'before_tool' && event.toolRisk === 'destructive') {
        throw new Error('destructive tools require a separate workflow')
      }
    },
  ],
  observer: observation => {
    // Observers see only sanitized telemetry and cannot affect the run.
    console.log(observation.type, observation.requestId, observation.failed)
  },
})
```

### Delivery order and failure semantics

For every lifecycle event the agent notifies the **observer first** (exceptions swallowed), **then each hook in registration order**, awaiting each one. The first hook that throws (or returns a rejected promise) stops later hooks and aborts the run with `AgentError('hook', 'hook_rejected', …)` carrying the original error as `cause` plus the event's correlation fields. Because the observer runs first, the observation for the vetoed event has already been delivered by the time the run fails.

Two edge cases:

- `spawnSubagent` emits its `subagent_message` event synchronously; a *synchronous* hook throw still propagates, but an async hook rejection for that one event is detached and swallowed. Every other emission awaits hooks.
- In `runStream`, a hook rejection surfaces as the stream's single terminal `error` event (and, with [stream observations](#stream-lifecycle-observations-opt-in) enabled, a `stream_error` observation).

## AgentEvent and Observation fields

Both types share the same correlation and telemetry skeleton; `AgentEvent` adds the raw payloads, `Observation` replaces them with derived-safe metadata.

Common fields (present when meaningful for the event type):

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | `AgentEventType` | Event type (taxonomy below). |
| `agentId` | `string` | The emitting agent. |
| `runId` | `string` | Run correlation ID (`<agent-id>-run-<n>` by default, or the `runId` run option). Empty on `subagent_message` events, which are emitted outside any parent run. |
| `subagentId?` | `string` | Subagent involved in a `subagent_message` event. |
| `toolName?` / `toolRisk?` | `string` / `ToolRisk` | Tool identity and risk class on approval/tool events. |
| `toolSchemaHash?` | `string` | Deterministic hash identifying the tool's parameter schema without exposing schema JSON (byte-compatible with the Go SDK). Absent for tools without a schema. |
| `skillName?` | `string` | On `skill_activated`. |
| `traceId?` / `spanId?` / `traceState?` | `string` | Caller-provided [trace context](#trace-context). |
| `requestId` | `string` | Request correlation ID. Empty string on `skill_activated` events. |
| `parentRequestId?` | `string` | Links nested events to the request that caused them ([chaining rules](#request-ids-and-parent-chaining)). |
| `round` | `number` | Model/tool round (1-based; 0 when not applicable). |
| `durationMs?` | `number` | Duration of the completed operation on `after_*` events. |
| `estimatedTokens?` | `number` | The SDK's request-side estimate (agent token counter): the outgoing request on model events, call + result on tool events, total history on compaction events. Populated even when the provider reports no usage. |
| `toolTiming?` | `ToolLifecycleTiming` | `validationMs` / `approvalMs` / `executionMs` segments on `after_tool`; segments not reached stay 0. `durationMs` remains the total lifecycle duration. |
| `toolSafety?` | `ToolSafetyMetadata` | Audit view of the tool's declared `ToolSafety`: `timeoutConfigured`, `timeoutMs`, `maxConcurrency`, `maxResultBytes`, `scopeCount`, `scopeHash`, `businessReasonHash` — never raw scope values or the business reason. |
| `tokenUsage?` | `TokenUsage` | Provider-reported usage on `after_model` (from `ModelResponse.usage`, or the final stream `done` event) and on `stream_done`. Absent when the provider reports none. |
| `streamTelemetry?` | `StreamTelemetry` | `timeToFirstTokenMs`, `deltaCount`, `byteCount`, `throughputBytesPerSecond` for streaming model rounds. If a stream fails before the first delta, the counters stay 0 while `durationMs` still records the failed duration. |
| `providerDiagnostics?` | `ProviderDiagnostics` | Safe provider metadata extracted from the event's error chain (see [errors.md](errors.md#provider-diagnostics)). |
| `modelErrorSubcategory?` | `ModelErrorSubcategory` | Safe model failure classification extracted from the error chain. |
| `approved?` / `approvalReason?` | `boolean` / `string` | Approval decision on `after_approval`. The reason is the policy's own text — it also flows to observers, so keep it free of secrets. |
| `errorCategory?` | `ErrorCategory` | Category of the first `AgentError` in the event's error chain. |

`AgentEvent` only (hooks):

- `message?: Message` — the assistant message on `after_model`, the subagent reply on `subagent_message`. A deep clone: mutating it never affects history or the run's return value.
- `toolCall?: ToolCall` — the full call on `before_tool` / `after_tool`. On `before_approval` / `after_approval` the call is **redacted to `id` and `name`** (`arguments` is always `{}`), even for hooks.
- `toolResult?: ToolResult` — the full result on successful `after_tool`.
- `error?: unknown` — the raw error.
- `signal?: AbortSignal` — the active run's abort signal, present on run-scoped events. Pass it to a re-entrant `agent.run(input, { signal: event.signal })` from inside a hook so the call fails fast with `run_active` instead of deadlocking on the run slot.

`Observation` only (observers):

- `failed: boolean` — true when the event carried an error.
- `toolResultMetadata?: ToolResultMetadata` — on `after_tool` with a result: `contentBytes`, sorted `metadataKeys` (names only, never values), and `mcpIsError` when the result carries that flag.

The conversion is `observationFromEvent(event)`, which is exported — useful if you record events in a hook (inside your trust boundary) and want to hand a sanitized view to something else. It normalizes `providerDiagnostics` on the way through: string fields are trimmed, out-of-range HTTP statuses dropped, and `endpointHost` reduced to a bare host (userinfo, path, and query stripped) — so *every* observer receives sanitized values even when a custom adapter or error put a full URL in diagnostics. `event.signal` is never copied into observations.

## Event taxonomy and ordering

```ts
type AgentEventType =
  | 'before_model' | 'after_model'
  | 'before_approval' | 'after_approval'
  | 'before_tool' | 'after_tool'
  | 'before_compact' | 'after_compact'
  | 'skill_activated'
  | 'subagent_message'
  | 'stream_start' | 'stream_first_delta' | 'stream_done' | 'stream_error'
```

- `before_model` / `after_model` — around each model round. `after_model` fires on success (with `message`, `durationMs`, `tokenUsage` when reported, `streamTelemetry` for streams) *and* on failure (with `error`).
- `before_approval` / `after_approval` — around the approval policy, with the redacted call. `after_approval` carries `approved`, `approvalReason`, and the policy duration as `durationMs`.
- `before_tool` / `after_tool` — around execution with the full call. `after_tool` also fires for failures that never reached execution — unknown tool, validation failure, denial — with the error attached, so a failed call is still fully reconstructable from telemetry.
- `before_compact` / `after_compact` — around context compaction (`estimatedTokens` is the history estimate before/after).
- `skill_activated` — once per skill activated at run start. Carries `skillName` and an **empty `requestId`**.
- `subagent_message` — on `spawnSubagent`, on `sendMessageToSubagent` completion (success or failure, with `durationMs`), and on a child's `sendToParent`. Emitted on the parent with an **empty `runId`**.
- `stream_start` / `stream_first_delta` / `stream_done` / `stream_error` — observer-only stream lifecycle, [opt-in per run](#stream-lifecycle-observations-opt-in). Hooks never receive `stream_*` events.

A two-round run (one tool call) produces this sequence — request IDs shown to illustrate chaining:

```
skill_activated                      requestId=""            (if a skill matched)
before_model     round=1  req=A
after_model      round=1  req=A                              message, usage
before_approval  round=1  req=B  parent=A                    redacted call
after_approval   round=1  req=B  parent=A                    approved, reason
before_tool      round=1  req=B  parent=A                    full call
after_tool       round=1  req=B  parent=A                    timing, result metadata
before_model     round=2  req=C  parent=A
after_model      round=2  req=C  parent=A                    final message
```

Compaction, when triggered, inserts `before_compact`/`after_compact` with their own request ID parented to the current round's model request (no parent when it runs before round 1).

## Request IDs and parent chaining

Default ID formats match the Go SDK: agents are `agent-<n>` (process-wide counter), runs are `<agent-id>-run-<n>`, requests are `<agent-id>-request-<n>` with a per-agent sequence.

Chaining rules:

- Each **model round** gets a fresh request ID. Round N+1's `parentRequestId` is round N's model request ID (round 1 has none).
- Each **tool call** gets one fresh request ID shared by all four of its events (`before_approval`, `after_approval`, `before_tool`, `after_tool`); its `parentRequestId` is the model round that requested the call.
- **Compaction** gets a fresh request ID parented to the current round's model request.
- **Stream lifecycle** observations reuse the model round's request ID.
- `subagent_message` events get a fresh request ID with no parent.

So from telemetry alone you can walk: run → model rounds (linked list via `parentRequestId`) → tool calls and compactions hanging off each round.

### Custom request ID generators

Install `requestIdGenerator` on the agent when request IDs must match an upstream logging convention:

```ts
import { Agent } from '@cubence/cube-agent-sdk'
import type { RequestIDContext } from '@cubence/cube-agent-sdk'

const agent = new Agent({
  model,
  requestIdGenerator: (ctx: RequestIDContext) => `${ctx.runId}.${ctx.operation}.${ctx.sequence}`,
})
```

`RequestIDContext` contains safe correlation fields only: `agentId`, `runId`, `traceId`/`spanId`/`traceState`, `eventType`, `operation`, `sequence` (the per-agent counter), `round`, `parentRequestId`, `toolName`, and `subagentId`. Operations the SDK generates IDs for: `model.generate`, `model.stream`, `stream.unsupported`, `tool.call`, `compact.context`, `subagent.spawn`, `subagent.run`, `subagent.lookup`, `subagent.parent`.

If the generator throws or returns an empty/whitespace-only string, the SDK falls back to the default `<agent-id>-request-<sequence>` for that request. Generated IDs are **not de-duplicated** — if your generator repeats a value, observations and `parentRequestId` keep it exactly as returned. Subagents created with `spawnSubagent` inherit the parent's generator.

## Trace context

Attach W3C-style trace metadata per run; the SDK propagates `traceId`, `spanId`, and `traceState` to every event, observation, and `AgentError` of that run:

```ts
await agent.run(input, {
  traceContext: {
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    spanId: '00f067aa0ba902b7',
    traceState: 'vendor=state',
  },
})
```

Run IDs stay independent of trace IDs: even with `traceContext` set, the SDK still generates (or uses your `runId` option as) a separate run ID. Pass both when you need both. `sendMessageToSubagent(id, input, options)` forwards run options, so a trace context given there flows into the child's run.

## Built-in observers

Four composable factories cover the common shapes. All of them consume only sanitized `Observation` fields, and none can alter execution — child observer and sink failures are caught and ignored.

```ts
import { loggerObserver, metricsObserver, multiObserver, samplingObserver } from '@cubence/cube-agent-sdk'

const observer = samplingObserver({
  child: multiObserver(
    loggerObserver(),
    metricsObserver({ sink }),
  ),
  ratio: 0.1,
  alwaysSampleFailures: true,
})

const agent = new Agent({ model, observer })
```

### multiObserver

`multiObserver(...observers)` fans out to every child in order. `undefined` entries are skipped, and each child is isolated with its own try/catch — one throwing child cannot prevent later children from receiving the observation.

### loggerObserver

`loggerObserver(options?)` emits one structured record per observation using only the stable dotted `agent.*` attribute names, omitting zero and undefined fields.

```ts
import { loggerObserver } from '@cubence/cube-agent-sdk'
import type { ObservationLogger } from '@cubence/cube-agent-sdk'

const pinoBacked: ObservationLogger = {
  log(level, message, attrs) {
    logger[level]?.(attrs, message)
  },
}

const observer = loggerObserver({ logger: pinoBacked, level: 'info', message: 'agent observation' })
```

Options: `logger` (an `ObservationLogger`; defaults to a console-backed logger that routes `error`/`warn`/`debug` levels to the matching `console` method and everything else to `console.info`), `level` (default `"info"`), `message` (default `"agent observation"`). Blank strings fall back to the defaults.

Unlike the Go `SlogObserver`, there are no legacy snake_case alias fields — only the dotted `agent.*` names below are emitted.

### metricsObserver

`metricsObserver({ sink, … })` bridges observations to your metrics system through a caller-owned `MetricSink`:

```ts
import { metricsObserver } from '@cubence/cube-agent-sdk'
import type { MetricSink } from '@cubence/cube-agent-sdk'

const sink: MetricSink = {
  addCounter(name, delta, labels) { statsd.increment(name, delta, labels) },
  recordDuration(name, ms, labels) { statsd.histogram(name, ms, labels) },
}

const observer = metricsObserver({ sink })
```

Per observation it emits:

| Metric (default name) | Kind | When |
| --- | --- | --- |
| `agent_observations_total` | counter +1 | every observation |
| `agent_observation_failures_total` | counter +1 | observations with `failed: true` |
| `agent_observation_duration` | duration (ms) | when `durationMs > 0` |
| `agent_tool_lifecycle_duration` | duration (ms) | on `after_tool`, once per positive `toolTiming` segment |

Override any name via `eventCounterName`, `failureCounterName`, `durationName`, `toolLifecycleDurationName` (blank overrides fall back to the defaults).

Labels are limited to the stable low-cardinality set: `event`, `failed`, and — when present — `error_category`, `model_error_subcategory`, `tool_name`, `tool_risk`, `provider`, `http_status`. Tool lifecycle segment recordings use `event`, `failed`, `error_category` (when present), `tool_risk`, and `tool_phase` (`validation` | `approval` | `execution`) — deliberately **without** `tool_name`, to keep segment cardinality down. Run, request, trace, span, and provider request IDs, schema/scope/business-reason hashes, and result metadata keys are intentionally omitted from all metric labels. Treat `tool_name` as bounded: fine for a controlled tool catalog, avoid it with dynamic catalogs. Every sink call receives its own labels object, so sinks may mutate labels freely.

### samplingObserver

`samplingObserver(options)` forwards a deterministic sample of observations to a child:

```ts
const observer = samplingObserver({
  child: combined,
  eventTypes: ['after_model', 'after_tool'], // omit or [] for all types
  failureStatus: 'all',                      // 'all' | 'failed' | 'successful'
  ratio: 0.1,
  alwaysSampleFailures: true,
})
```

Filter pipeline, in order: `eventTypes` (when non-empty) → `failureStatus` → `alwaysSampleFailures` (keeps eligible failed observations regardless of ratio or sampler) → custom `sampler` if provided → `ratio`.

The default sampler hashes only sanitized correlation fields (`runId`, `requestId`, `type`) with FNV-1a into a `[0, 1)` bucket compared against the ratio, so the same observation always gets the same decision, and the set of sampled observations at a lower ratio is a subset of the set at a higher one. Two caveats:

- A ratio at or below 0, `NaN`, **or an omitted ratio drops all eligible observations** — set `ratio`, a `sampler`, or rely on `alwaysSampleFailures`. Ratios at or above 1 keep everything.
- A custom `sampler` **replaces** ratio gating entirely (`ratio` is then unused). The Go SDK consults the ratio first; see [go-differences.md](go-differences.md).

## Stream lifecycle observations (opt-in)

`runStream` emits no `stream_*` telemetry by default. Opt in per run:

```ts
const stream = agent.runStream(input, { streamObservations: true })
```

This adds observer-only observations (hooks never see them), all reusing the model round's request ID:

- `stream_start` — after `before_model`, before the provider stream is consumed.
- `stream_first_delta` — once, on the first assistant-text delta, with `durationMs` (= time to first token) and a `streamTelemetry` snapshot. Subsequent deltas are not observed.
- `stream_done` — after the round's `after_model`, with final `streamTelemetry` and `tokenUsage` when reported.
- `stream_error` — on stream failure (including a model without `stream()` support, hook rejections mid-stream, and providers that end without a terminal event).

A caller abort (`stream.abort()`, breaking out of the loop, or an aborted `signal`) ends the stream silently — no `stream_error` is emitted for it. The flag is accepted by `run()` too (it is a shared `RunOptions` field) but only `runStream` produces `stream_*` events.

## Stable `agent.*` attribute names

The dotted names below are the SDK observability contract, shared with the Go SDK: compatible releases may add attributes but not remove, rename, or repurpose one. `agent.event` and `agent.failed` appear on every record; every other attribute is omitted when its value is zero, empty, or absent.

The contract is also exported programmatically: `TelemetryAttr` / `TelemetryMetricLabel` hold the individual names (grouped, autocompleting const objects), and `stableTelemetryAttributeNames`, `lowCardinalityTelemetryAttributeNames`, `highCardinalityTelemetryAttributeNames`, and `stableTelemetryMetricLabelNames` are frozen arrays for drift tests and dashboard/alert configuration. Note the two cardinality lists deliberately do not cover every stable attribute — mid-cardinality values (rounds, durations, token counts, limits) are in neither; route them to logs or traces at your own discretion.

| Attribute | Metrics label | Notes |
| --- | --- | --- |
| `agent.event` | `event` | Event type. |
| `agent.failed` | `failed` | Boolean failure status. |
| `agent.id` | — | Agent identifier. |
| `agent.run_id` | — | Run correlation ID. |
| `agent.subagent_id` | — | Subagent identifier. |
| `agent.trace_id` / `agent.span_id` / `agent.trace_state` | — | Caller-provided trace context. |
| `agent.request_id` / `agent.parent_request_id` | — | Request correlation IDs. |
| `agent.round` | — | Model/tool round. |
| `agent.duration_ms` | — | Observation duration. |
| `agent.estimated_tokens` | — | SDK request-side estimate. |
| `agent.tokens.input` / `.output` / `.total` | — | Provider-reported usage (positive components only). |
| `agent.stream.time_to_first_token_ms` / `.delta_count` / `.byte_count` / `.throughput_bytes_per_second` | — | Stream telemetry. |
| `agent.tool.name` | `tool_name` | Registered tool name; keep metric use bounded. |
| `agent.tool.risk` | `tool_risk` | Tool risk class. |
| `agent.tool.schema_hash` | — | Schema drift identifier, never raw schema. |
| `agent.tool.timing.validation_ms` / `.approval_ms` / `.execution_ms` | — | Tool lifecycle segments. |
| `agent.tool.timeout_configured` | — | Emitted only when `true`. |
| `agent.tool.timeout_ms` / `agent.tool.max_concurrency` / `agent.tool.max_result_bytes` | — | Configured safety limits. |
| `agent.tool.scope.count` / `agent.tool.scope.hash` | — | Scope count and hash, never raw scope values. |
| `agent.tool.business_reason.hash` | — | Hash only, never the reason text. |
| `agent.tool.result.content_bytes` | — | Result content byte length. |
| `agent.tool.result.metadata_keys` | — | Sorted key names only, never values. |
| `agent.tool.result.mcp_is_error` | — | MCP result error flag. |
| `agent.skill.name` | — | Activated skill. |
| `agent.approval.approved` | — | Always present on approval events (reads `false` on `before_approval`, before the decision exists). |
| `agent.approval.reason` | — | Policy-provided reason text. |
| `agent.error.category` | `error_category` | Safe error category. |
| `agent.error.model_subcategory` | `model_error_subcategory` | Safe model error subcategory. |
| `agent.provider.name` | `provider` | Provider adapter name. |
| `agent.provider.http_status` | `http_status` | HTTP status. |
| `agent.provider.endpoint_host` | — | Host only — defensively re-stripped of path, query, and userinfo even if a custom adapter put a full URL in diagnostics. |
| `agent.provider.request_id` | — | Provider request ID. |
| `agent.provider.retry_after` | — | Retry header value. |
| `agent.provider.rate_limit.limit` / `.remaining` / `.reset` | — | Rate limit header values. |

`tool_phase` (metrics only) is the additional lifecycle-segment label.

## Sanitization guarantees

Observations — and therefore everything `loggerObserver`, `metricsObserver`, `samplingObserver`, and `multiObserver` emit — intentionally **never** include:

- prompts or message content (system, user, assistant, or tool messages),
- tool arguments,
- tool result content, or tool result metadata *values* (only sorted key names),
- raw errors or provider error text (only `failed`, `errorCategory`, `modelErrorSubcategory`),
- credentials, API keys, or authorization headers,
- full provider URLs — only the endpoint host, defensively stripped of path, query, fragment, and userinfo,
- MCP environment values,
- raw tool schemas, scope values, or business reasons (only `toolSchemaHash`, `scopeHash`, `businessReasonHash`, all deterministic and Go-compatible).

The exported `forbiddenTelemetryFieldNames` list is the programmatic form of this contract — useful for redaction audits over your own custom observers.

Two fields are only as private as you make them: `approvalReason` (your policy's text) and any IDs your custom `requestIdGenerator` produces both flow into observations verbatim.

Everything in an `Observation` is a plain structured-clone-safe value, so observations can cross Electron `ipcMain`/`ipcRenderer` or `postMessage` boundaries intact.

Hooks sit on the other side of the boundary: `AgentEvent.message`, `toolCall`, `toolResult`, and `error` are full payloads (with one exception — approval events redact `toolCall.arguments` even for hooks). Do not forward raw events to external systems; convert them with `observationFromEvent` first.

## Testing telemetry

The eval harness plugs into both extension points: `new EvalRecorder()` exposes a `recorder.observer` and `recorder.hook` that assemble a sanitized transcript for assertions and golden files — see [evals.md](evals.md). Pin your exporter's attribute mappings against the exported name lists (`stableTelemetryAttributeNames` and friends) instead of duplicating the strings. For a runnable observer walkthrough, see [`examples/approval-observer.ts`](../examples/approval-observer.ts).
