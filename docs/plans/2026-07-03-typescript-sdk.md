# cube-agent-sdk TypeScript Implementation Plan

> **For agentic workers:** Each task below is implemented by a dedicated agent
> against the frozen contract files in `src/` (types.ts, errors.ts,
> capabilities.ts, tools/tool.ts, observability/events.ts, approval.ts).
> Write tests first (vitest), then implement, then verify
> `npx tsc --noEmit && npx vitest run <your test files>` passes.

**Goal:** Rebuild the Go `cube-agent-sdk` as an idiomatic TypeScript SDK for Node.js 18+ / Electron, preserving its capabilities and behavioral invariants while adopting TS-native idioms.

**Architecture:** Environment-agnostic core (`@cubence/cube-agent-sdk`) built on `fetch`/`ReadableStream`/`AbortSignal` with zero runtime dependencies; Node-only pieces (stdio MCP, file session store, instruction/skill file loading) live behind the `/node` entry point so the core stays Electron-renderer safe.

**Tech Stack:** TypeScript 5 strict (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), vitest, tsup dual ESM/CJS build. No runtime dependencies.

## Global Constraints

- Node >= 18.17; no runtime dependencies; core must not import `node:*` modules (only `src/node/**` may).
- All public symbols exported from `src/index.ts` (core) or `src/node/index.ts` (Node-only).
- Idiom map (locked): channels → `AsyncIterable`; `context.Context` → `AbortSignal`; functional options → options objects; `errors.Is/As` → `AgentError.is(err, code)` / `AgentError.from(err)`; Go interfaces → TS interfaces/duck typing; durations → milliseconds numbers.
- Telemetry sanitization is a hard invariant: Observations and AgentError messages never contain prompts, message content, tool arguments, tool result content, metadata values, raw provider error bodies, credentials, full URLs with query strings, or MCP env values. Hooks (not observers) get full Event data.
- Observer exceptions are caught and swallowed; hook exceptions abort the run with `AgentError('hook','hook_rejected',...)`.
- Session snapshot/record JSON stays wire-compatible with the Go SDK (`schema_version`, snake_case keys) so sessions can move between the two SDKs.
- Every module ships vitest tests in `test/<module>.test.ts`. Provider adapters are tested against mocked `fetch`; nothing hits the network.

## Idiomatic API shape (differs from Go deliberately)

- `new Agent(config)` — single options object holds model + config + tools + policies (no separate `New(cfg, model, ...opts)`).
- `agent.run(input, opts?) → Promise<Message>`; `agent.runStream(input, opts?) → AsyncIterable<StreamEvent> & { finalMessage(): Promise<Message> }`.
- `StreamEvent` is a discriminated union (not a fat struct).
- Tools are plain objects created with `defineTool()`; execute returns `string | ToolResult`.
- Approval policies and observers are functions, not interfaces.

---

### Task 1: tools/schema — JSON-schema-subset validation

**Files:** Create `src/tools/schema.ts`, `test/schema.test.ts`.

**Produces:**
- `validateToolArguments(toolName: string, schema: ToolParametersSchema, args: Record<string, unknown>): void` — throws `ToolValidationError` (from `src/errors.ts`) on the FIRST failure with exact parameter path; never includes rejected values in the message.
- `toolSchemaHash(descriptor: ToolDescriptor): string` — deterministic hash over descriptor name/description/parameters, output format `sha256:<hex>`, domain-separated (`cube-agent-sdk-tool-schema-hash-v1`) with sorted keys — byte-compatible with the Go SDK (read Go tool_schema.go for the exact field layout: big-endian u64 length-prefixed fields).
- `src/internal/hash.ts` ALREADY EXISTS (frozen, verified against node:crypto): `sha256Hex(bytes)`, `hashFields(domain, fields)` (Go-compatible length-prefixed layout, returns `sha256:<hex>`), `fnv1a32(text)`. Read and use it; do not modify.

**Behaviors:** supports string/number/integer/boolean/object/array; object `properties`+`required`+`additionalProperties:false` (unknown key → error naming the path); array `items`, `minItems`/`maxItems`; string `minLength`/`maxLength` count Unicode code points (`[...s].length`), `pattern` is UNANCHORED, pattern compile failure = validation error; `enum` checked after type/constraints; numeric `minimum`/`maximum`, integer accepts `5.0` (`Number.isInteger`), NaN/Infinity rejected; `default` is descriptor-only (never injected); required rejects missing OR null; present-but-null non-required properties are skipped; path grammar: root `$`, dot-joined properties, `[i]` indices (e.g. `$.items[2].name`); unrecognized schema keywords are IGNORED (lenient — raw MCP JSON Schemas flow through this validator).

### Task 2: tools/safety — execution guardrails

**Files:** Create `src/tools/safety.ts`, `test/safety.test.ts`.

**Produces:**
- `executeToolWithSafety(tool: Tool, call: ToolCall, context: ToolExecutionContext, limiter: ToolLimiter): Promise<ToolResult>` — normalizes `string | ToolResult` returns (fills `callId`/`name`), enforces `timeoutMs` (race vs timer; on timeout the orphaned promise gets a `.catch` and settles in background; failure code `tool_timeout`, category `tool`), `maxConcurrency` (fail-immediately with `tool_concurrency_limit_exceeded`, NO queuing; counter incremented synchronously before first await; slot released only when the underlying promise settles — a timed-out tool keeps its slot), `maxResultBytes` (UTF-8 bytes of `content` only, metadata unlimited, checked only on success; failure code `tool_result_too_large`). Export `createToolLimiter(): ToolLimiter` (per-agent per-tool-name counters) used by the agent.
- `toolSafetyMetadataOf(tool: Tool): ToolSafetyMetadata | undefined` — audit metadata: timeoutConfigured/timeoutMs/maxConcurrency/maxResultBytes/scopeCount; `scopeHash` and `businessReasonHash` use `src/internal/hash.ts` sha256 with domain `cube-agent-sdk-tool-safety-v1`, sorted scope kind/value pairs, output `sha256:<hex>` — byte-compatible with Go (read Go tool_safety.go for exact layout); undefined when tool declares nothing.
- Thrown tool errors wrap into `AgentError('tool','tool_execution',...)` with toolName; timeout produces `tool_timeout`.
- NOTE: `src/internal/hash.ts` ALREADY EXISTS (frozen). Use `hashFields('cube-agent-sdk-tool-safety-v1', ...)`; check Go tool_safety.go for the exact field list/order fed to the hash.

### Task 3: providers/sse + diagnostics — shared provider plumbing

**Files:** Create `src/providers/sse.ts`, `src/providers/diagnostics.ts`, `test/sse.test.ts`, `test/diagnostics.test.ts`.

**Produces:**
- `parseSSEStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<{ event?: string; data: string }>` — incremental SSE parser: splits on blank lines, joins multi-`data:` lines with `\n`, handles CRLF, ignores comments/other fields, flushes on stream end, releases the reader on early return/abort.
- `diagnosticsFromResponse(provider: string, url: string, response: { status: number; headers: Headers }): ProviderDiagnostics` — extracts endpoint host (no query/path beyond host), `x-request-id`/`request-id`/`anthropic-request-id`, `retry-after`, `x-ratelimit-limit/-remaining/-reset` (+ anthropic variants).
- `modelErrorFromResponse(provider, url, status, headers): AgentError` — category `model`, code `model_error`, subcategory mapping: 401/403→`auth`, 429→`rate_limited`, 400-499→`bad_request`, 500-599→`server_error`; message contains status + host only (no body).
- `modelErrorFromTransport(provider, url, cause): AgentError` — abort/timeout→`timeout`, other fetch failure→`transport_error`; JSON parse failures → `decode_error` via `modelDecodeError(provider, url, cause)`.

### Task 4: providers/anthropic — Anthropic Messages adapter

**Files:** Create `src/providers/anthropic.ts`, `test/anthropic.test.ts`.

**Produces:** `class AnthropicMessagesModel implements StreamModel` + `interface AnthropicMessagesConfig { baseUrl?; apiKey; model; maxTokens?; anthropicVersion?; thinking?: { type: string; display?: string; budgetTokens?: number }; fetch?: typeof fetch; defaultHeaders?: Record<string,string> }` + `createAnthropicMessagesModel(config)`.

**Behaviors:**
- BaseURL may be root, `/v1`, or full `/v1/messages` (normalize). Default `https://api.anthropic.com`, version header default `2023-06-01`, `x-api-key` header, default maxTokens 4096.
- Request mapping: systemPrompt→`system` (append active skill instructions), messages: user/assistant turns; assistant `toolCalls`→`tool_use` blocks; tool messages→user `tool_result` blocks (batch consecutive tool results into one user message); preserve raw content blocks from `message.metadata['anthropic_messages_content']` when present (thinking/redacted_thinking + signature replay — keep this exact metadata key for Go interop); tools→`tools` with `input_schema`.
- Response mapping: `text` blocks concatenated→content; `tool_use` blocks→toolCalls; full raw content array stored at `metadata['anthropic_messages_content']`; `usage.input_tokens/output_tokens`→TokenUsage (derive total).
- Error responses: read at most 16KB of the body, parse only `{"error":{...}}` JSON for safe fields; never place raw provider text in error messages.
- Streaming: POST with `stream:true`, parse SSE: `content_block_delta`(`text_delta`→delta, `thinking_delta`→thinking_delta), `content_block_start`(tool_use → tool_call_start with id/name/index), `content_block_stop` after a tool_use → tool_call_done, `message_delta`(usage/stop_reason), `message_stop`→done with assembled final Message (including tool calls w/ JSON-parsed `partial_json` args and raw content metadata), usage, finish reason. Provider errors mid-stream → `error` event with diagnostics-based AgentError. HTTP error on connect → throw immediately.
- `capabilities()` → tools, streaming, reasoning_metadata, parallel_tool_calls, token_usage.

### Task 5: providers/openai-chat — OpenAI-compatible chat completions

**Files:** Create `src/providers/openai-chat.ts`, `test/openai-chat.test.ts`.

**Produces:** `class OpenAICompatibleModel implements StreamModel`, `interface OpenAICompatibleConfig { baseUrl?; apiKey?; model; maxTokens?; temperature?; fetch?; defaultHeaders? }`, `createOpenAICompatibleModel(config)`.

**Behaviors:**
- BaseURL: provider root or full `/chat/completions` URL (normalize; default `https://api.openai.com/v1`). Bearer auth when apiKey set.
- Mapping: system prompt (+skills) as first `system` message; assistant toolCalls→`tool_calls` (arguments JSON-stringified); tool result messages→role `tool` with `tool_call_id`; tools→`{type:'function',function:{name,description,parameters}}`.
- Response: `choices[0].message` content/tool_calls (JSON-parse arguments; invalid JSON → decode_error), usage prompt/completion/total → TokenUsage.
- Streaming: `stream:true` + `stream_options:{include_usage:true}`; deltas: `choices[0].delta.content`→delta; `delta.tool_calls` accumulate by index (id/name/arguments fragments), emit tool_call_start on first fragment with a name, tool_call_done when a subsequent chunk starts a new index or stream finishes; `[DONE]` sentinel → done event with assembled message (content + parsed tool calls), usage from the final usage chunk, finish_reason.
- `capabilities()` → tools, streaming, parallel_tool_calls, token_usage.

### Task 6: providers/openai-responses — OpenAI Responses API

**Files:** Create `src/providers/openai-responses.ts`, `test/openai-responses.test.ts`.

**Produces:** `class OpenAIResponsesModel implements StreamModel`, `interface OpenAIResponsesConfig { baseUrl?; apiKey?; model; maxTokens?; store?: boolean; fetch?; defaultHeaders? }`, `createOpenAIResponsesModel(config)`.

**Behaviors:**
- BaseURL: root, `/v1`, or full `/v1/responses`. System prompt→`instructions`; messages→`input` items (user/assistant message items; assistant toolCalls→`function_call` items with call_id/name/arguments-string; tool results→`function_call_output` items); preserve raw output items via `metadata['openai_responses_output']` (exact key, Go interop) for multi-round replay. Tools→Responses function tools (`{type:'function',name,description,parameters}`), `max_output_tokens`, `store` when set.
- Response: walk `output` items: `message` items' `output_text` parts concatenate→content; `function_call` items→toolCalls (JSON-parse arguments); keep raw output array in metadata; `usage.input_tokens/output_tokens/total_tokens`→TokenUsage.
- Streaming SSE semantic events: `response.output_text.delta`→delta; `response.reasoning_summary_text.delta` and `response.reasoning_text.delta`→thinking_delta; `response.output_item.added` with `function_call`→tool_call_start; `response.output_item.done` with `function_call`→tool_call_done; `response.completed`→done (assemble from `response.output`, map usage, finish); `response.failed`/`error` events→error.
- `capabilities()` → tools, streaming, reasoning_metadata, parallel_tool_calls, token_usage.

### Task 7: providers/factory — model factory

**Files:** Create `src/providers/factory.ts`, `test/factory.test.ts`.

**Produces:** `type ModelAPIType = 'openai_compatible' | 'openai_responses' | 'anthropic_messages'`; `interface ModelConfig { apiType: ModelAPIType; baseUrl?; apiKey?; model; maxTokens?; fetch? }`; `createModel(config: ModelConfig): StreamModel` — dispatches to the three adapters; unknown apiType → `AgentError('config','model_api_unsupported')`.

### Task 8: reliability — reliable model wrapper

**Files:** Create `src/reliability.ts`, `test/reliability.test.ts` (use vitest fake timers).

**Produces:**
- `createReliableModel(model: Model, options: ReliableModelOptions): Model` (result implements StreamModel iff input does).
- `interface ReliableModelOptions { maxAttempts?: number (default 3); backoff?: (attempt: number) => number (ms; default exponential 500*2^(n-1), cap 8000); perAttemptTimeoutMs?; totalTimeoutMs?; rateLimit?: { limit: number; intervalMs: number }; circuitBreaker?: { failureThreshold: number; resetMs: number }; tokenBudget?: number; costBudget?: { maxCost: number; inputPricePer1K: number; outputPricePer1K: number }; tokenCounter?: TokenCounter; onEvent?: (event: ReliabilityEvent) => void }`
- `interface ReliabilityEvent { type: 'attempt_start'|'attempt_failure'|'retry_scheduled'|'final_failure'|'success'|'budget_rejected'|'rate_rejected'|'circuit_rejected'; operation: 'generate'|'stream'; attempt: number; delayMs?: number; errorCategory?; modelErrorSubcategory? }` (safe fields only).

**Behaviors:** retry only timeout/408/429/5xx subcategories (`timeout`,`rate_limited`,`server_error`,`transport_error`); never retry auth/bad_request/decode/validation/approval/tool errors or caller aborts; per-attempt gate order: circuit → budget-reserve → rate-limit (a rate rejection releases the budget reservation); gate rejections throw typed codes WITHOUT consuming a model attempt; fixed-window rate limit → `AgentError('model','reliable_rate_limited')`; circuit opens after N consecutive failures, half-opens after resetMs → `reliable_circuit_open`; token budget: estimate input via tokenCounter (default approxTokenCounter over request messages) before attempt, reconcile with reported usage on success; exceeding → `reliable_budget_exceeded`; cost budget likewise using per-1K prices. Streaming: gates and retries apply to stream STARTUP only (before the first event); after the first event no retry — forward events as-is.

### Task 9: observability/observers — built-in observers

**Files:** Create `src/observability/observers.ts`, `test/observers.test.ts`.

**Produces:**
- `multiObserver(...observers: Array<Observer | undefined>): Observer` — fan-out; per-child try/catch.
- `loggerObserver(options?: { logger?: { log(level: string, message: string, attrs: Record<string, unknown>): void }; level?: string; message?: string }): Observer` — default logger writes to `console`; emits ONLY the stable dotted `agent.*` attribute names (deliberate deviation: Go's legacy snake_case slog aliases are dropped) (`agent.event`, `agent.failed`, `agent.run_id`, `agent.request_id`, `agent.parent_request_id`, `agent.round`, `agent.duration_ms`, `agent.tokens.input/.output/.total`, `agent.stream.*`, `agent.tool.name/.risk/.schema_hash`, `agent.tool.timing.*`, `agent.error.category`, `agent.error.model_subcategory`, `agent.provider.*`, `agent.approval.approved/.reason`, `agent.skill.name`); omits zero/undefined fields.
- `metricsObserver(options: { sink: MetricSink; eventCounterName?; failureCounterName?; durationName?; toolLifecycleDurationName? }): Observer` with `interface MetricSink { addCounter(name, delta, labels: Record<string,string>): void; recordDuration(name, ms, labels): void }` — increments `agent_observations_total` always, `agent_observation_failures_total` on failed, records `agent_observation_duration` for positive durations with labels limited to event/failed/error_category/model_error_subcategory/tool_name/tool_risk/provider/http_status; records positive tool timing segments as `agent_tool_lifecycle_duration` with `tool_phase` ∈ validation/approval/execution and no tool_name.
- `samplingObserver(options: { child: Observer; eventTypes?: AgentEventType[]; failureStatus?: 'all'|'failed'|'successful'; ratio?: number; alwaysSampleFailures?: boolean; sampler?: (observation: Observation) => boolean }): Observer` — deterministic default sampler hashing sanitized fields (runId+requestId+type) via FNV-1a → [0,1) bucket.

### Task 10: session — snapshot/store/event log

**Files:** Create `src/session.ts`, `test/session.test.ts`.

**Produces:**
- `CURRENT_SESSION_SCHEMA_VERSION = 2`. Version 2 = snake_case envelope (`schema_version`, `messages`) with camelCase message keys (`role`, `content`, `name`, `toolCallId`, `toolCalls:[{id,name,arguments}]`, `metadata`), omit-empty. Version 1 = the Go SDK's wire shape: same envelope but PascalCase Go-marshaled message keys (`Role`, `Content`, `Name`, `ToolCallID`, `ToolCalls:[{ID,Name,Arguments}]`, `Metadata`) — the READER must accept v1 (and version 0/missing normalizes to v1 semantics) and upgrade to v2 in memory; the WRITER always emits v2.
- `interface SessionSnapshot { schemaVersion: number; messages: Message[] }`; `createSessionSnapshot(messages)`, `validateSessionSnapshot(value: unknown): SessionSnapshot` (per-index role check; unknown roles → SessionPersistenceError `session_invalid_record`; version > current → `session_version_mismatch` with migrationHint).
- `snapshotToJSON(snapshot): string` / `snapshotFromJSON(json: string): SessionSnapshot` implement the above (round-trip test with a real captured Go v1 payload shape).
- `interface SessionRecord { id; schemaVersion; version; snapshot; metadata?: Record<string,string>; createdAt?: string; updatedAt?: string; migrationHint?: string }`; `createSessionRecord(id, snapshot)`, `validateSessionRecord`.
- `interface SessionStore { saveSession(record): Promise<SessionRecord>; loadSession(id): Promise<SessionRecord>; deleteSession(id): Promise<void>; listSessions(): Promise<string[]> }` — save bumps `version` (optimistic: saving a record whose version ≠ stored version throws `session_version_mismatch`).
- `interface SessionEvent { id?: string; sessionId; type: 'run.started'|'run.completed'|'run.failed'|'snapshot.saved'; runId?; sequence?: number; metadata?: Record<string,string>; timestamp?: string }`; `interface SessionEventLog { appendSessionEvent(event): Promise<SessionEvent>; listSessionEvents(sessionId): Promise<SessionEvent[]> }` — append assigns id + monotonic sequence; explicit stale sequence → `session_event_conflict`.
- `class MemorySessionStore implements SessionStore, SessionEventLog` — deep-copies on save/load.

### Task 11: compaction

**Files:** Create `src/compaction.ts`, `test/compaction.test.ts`.

**Produces:**
- `interface CompactConfig { maxTokens?: number; threshold?: number /* fraction 0..1, default 0.8 */; triggerTokens?: number /* absolute; mutually exclusive with threshold */; keepLast?: number (default 4) }` — validate mutual exclusion at agent construction.
- `type Compactor = (messages: Message[], context: { agentId: string; signal?: AbortSignal }) => Promise<Message[]> | Message[]`.
- `summaryCompactor(options?: { keepLast?: number (default 4) }): Compactor` — deterministic local placeholder: exactly ONE synthetic system message summarizing the compacted span (count + truncated per-message `role: content` lines) prepended to the last keepLast messages kept verbatim.
- `modelCompactor(options: { model: Model; systemPrompt?: string; keepLast?: number (default 4) }): Compactor` — asks the model to summarize older messages; result = [one synthetic system summary message] + kept tail; model failure → `AgentError('compact','compact_failed')`.
- `shouldCompact(messages, config, counter): boolean` — gate: `maxTokens > 0`; limit = `ceil(maxTokens * threshold)` (or `triggerTokens` when set); trigger when total estimated tokens `>= limit`.

### Task 12: skills

**Files:** Create `src/skills.ts`, `test/skills.test.ts`.

**Produces:**
- `interface Skill { name; description?; instructions; triggerPhrases?: string[]; match?: (input: string) => boolean }`.
- `resolveActiveSkills(input: string, registered: Skill[], persistentActive: Set<string>, runSkills: string[]): { skills: Skill[]; cleanedInput: string }` — resolution order, deduped by first occurrence: (1) persistent activations in registration order, (2) explicit run skill names — an UNKNOWN run skill name throws (fails the run), (3) inline markers `+name` / `+skill:name` / `@skill:name` (marker tokens trimmed of surrounding punctuation; markers for registered skills are stripped from input; unknown markers silently ignored and left in input), (4) implicit match in registration order — custom `match(input)` when present, else case-insensitive substring over `triggerPhrases`.
- System prompt assembly helper `skillPromptSection(skills): string` — single `Active skills:` section with `## <name>\n<description>\n<instructions>` per skill (used by agent core; active skills are ALSO passed structurally on ModelRequest.activeSkills).
- `parseSkillMarkdown(name: string, markdown: string): Skill` — SKILL.md format: optional YAML-ish frontmatter (`name:`, `description:`, `triggers:` comma list) + body as instructions (used by node loader).

### Task 13: agent core — run loop (the keystone)

**Files:** Create `src/agent.ts`, `test/agent.test.ts`, plus `src/internal/ids.ts` (run/request id generation).

**Consumes:** everything above.

**Produces:** `class Agent` with:
- `constructor(options: AgentOptions)`; `interface AgentOptions { model: Model; id?; systemPrompt?; instructions?: string[] (pre-loaded texts appended to system prompt); maxToolRounds? (default 4); tools?: Tool[]; approvalPolicy?: ApprovalPolicy (default allowAllApproval); hooks?: Hook[]; observer?: Observer; compact?: CompactConfig; compactor?: Compactor; tokenCounter?: TokenCounter; skills?: Skill[]; mcpServers?: MCPServerMetadata[]; requestIdGenerator?: RequestIDGenerator }`.
- `id: string` (auto `agent-<n>` when omitted), `readonly model`.
- `run(input: string | Message, options?: RunOptions): Promise<Message>`; `interface RunOptions { signal?: AbortSignal; runId?: string; skills?: string[]; traceContext?: TraceContext; streamObservations?: boolean }`.
- `runStream(input, options?): AgentStream` where `AgentStream = AsyncIterable<StreamEvent> & { finalMessage(): Promise<Message>; abort(): void }`. Non-stream model → throw `AgentError('streaming','streaming_unsupported')` synchronously on first iteration.
- Context APIs: `appendMessage(message)`, `messages(): Message[]` (deep copy), `reset()`, `snapshot(): SessionSnapshot`, `restore(snapshot)`, `fork(id?): Agent` (copied context + registries).
- Subagents: `spawnSubagent(options: SubagentOptions): Agent`; `interface SubagentOptions { id?; systemPrompt?; model?; inheritTools?: boolean | string[]; inheritSkills?: boolean | string[]; inheritMCP?: boolean; inheritHooks?: boolean; extraTools?: Tool[]; extraSkills?: Skill[] }`; `sendMessageToSubagent(id, input, options?): Promise<Message>`; `subagent(id): Agent | undefined`; child `sendToParent(content)`; parent `drainSubagentMessages(id?): SubagentMessage[]`; missing id → `subagent_not_found`. Subagent lifecycle events carry `subagentId`.
- Skills: `activateSkill(name)`, `deactivateSkill(name)`, `hasSkill(name)`.

**Run loop invariants (must all hold; test each):**
1. Order per run: acquire run slot → capability precheck (tools require `tools`, mcpServers require `mcp_server_metadata`, runStream requires `streaming` — only for models that declare capabilities) → append user message → resolve skills (unknown explicit run-skill fails the run; for runStream the capability/stream checks happen BEFORE the user message is appended so a failed streaming precheck leaves context untouched) → emit one `skill_activated` per active skill in resolution order → compaction check → rounds.
2. Serialized runs: one run at a time per agent; overlapping calls queue FIFO (the slot is held for the ENTIRE stream lifetime); a queued call whose signal aborts before acquiring rejects with code `run_acquire`; a re-entrant call from inside a hook/tool/policy of the active run fails fast with code `run_active` instead of deadlocking (detect via a WeakSet of active-run AbortSignals: if `options.signal` is the active run's signal — the one handed to tools/hooks — throw `run_active`).
3. Rounds are 1-based. `maxToolRounds` (default 4) allows N tool-executing rounds; when round N+1 also returns tool calls, fail with `AgentError('tool','max_tool_rounds_exceeded')` and do NOT commit that assistant message.
4. History per round: assistant tool-call message appended, then tool result messages (role `tool`, `toolCallId` set) in call order, then next round. Tool calls in one response execute SEQUENTIALLY in model-returned order — never Promise.all.
5. Tool pipeline per call: lookup → resolve risk/safety → validate args (schema-less tools skip validation) → `before_approval` → policy → `after_approval` (always emitted, with approved/reason) → `before_tool` → concurrency slot → execute with safety → `after_tool` (always emitted, even on failure, with error + toolTiming + result metadata). Approval events carry a REDACTED ToolCall `{id, name}` only; tool events carry the full call.
6. Terminal vs feedback (verified against Go tools.go `toolErrorFeedbackResult`): errors of category `approval` or `hook` (and any error when the run signal is aborted) ABORT the run; ALL other tool failures — tool_not_found, validation, concurrency, timeout, too-large, runtime — become a role:'tool' feedback message with content `Tool call failed: <message>. Fix the arguments or choose another approach.` and the loop CONTINUES.
7. Events: `before_model`/`after_model` per round (`after_model` is emitted even on model failure with the error attached; carries durationMs, estimatedTokens, tokenUsage when reported); before/after_compact bracket compaction; stream_start/stream_first_delta/stream_done/stream_error only when `streamObservations` is set (observer-only, first delta only). For every event: observer is notified BEFORE hooks run; observer exceptions are swallowed; hook throw aborts the run as `AgentError('hook','hook_rejected')`.
8. Request-ID chaining: one requestId per model round shared by its before/after events; the next round's parentRequestId = the previous round's model requestId; tool/approval events parent to their round's model requestId. Default format `<agent-id>-request-<seq>`; custom generator falls back to default on empty/whitespace return or throw; no de-duplication.
9. Compaction: gate `maxTokens > 0` AND compactor set; trigger after user-message append and after each tool round; limit per Task 11; compactor failure aborts the run (category `compact`); result deep-clone-replaces the whole history; emit before/after_compact.
10. Streaming: forward provider delta/thinking_delta/tool_call_start/tool_call_done in real time; a `done` WITH tool calls is swallowed (internal control point: commit tool-call message, run tools, start next round's stream); only the final round's `done` (no tool calls) is yielded to the consumer — yielded FIRST, committed to history AFTER the yield resumes, so a consumer that broke/aborted never persists the message; exactly one terminal event (`done` or `error`); caller abort ends the stream silently (no error event); other mid-stream failures produce one terminal `error` event; generator `finally` releases the provider stream and the run slot (`break` in `for await` is safe); thinking deltas are never committed to history; `finalMessage()` drains internally if the caller never iterates; a provider stream that ends without a terminal marker → decode_error.
11. Abort: `options.signal` aborted → reject with code `aborted` (non-stream) or end silently (stream, per invariant 10); the appended user input stays in history.
12. Isolation: deep-clone messages/tool calls/results/snapshots at every ingress and egress boundary (use `structuredClone`); `messages()` returns a deep copy; estimated tokens = sum of tokenCounter over request messages + a synthetic system-prompt message.
13. Subagents: children ALWAYS inherit approvalPolicy, tokenCounter, observer, compactor, requestIdGenerator; tools/skills are all (`true`) or named subset (unknown names silently skipped, parent order preserved); hooks all-or-nothing via `inheritHooks`; child ID defaults to `<parentId>-subagent-<n>`; spawn/send/lookup/parent-message emit `subagent_message` events carrying subagentId; parent inbox (`drainSubagentMessages`) is read-once; unknown subagent id → `subagent_not_found`.

### Task 14: evals — scripted models, recorder, transcript, assertions

**Files:** Create `src/evals.ts`, `test/evals.test.ts`.

**Produces:**
- `createScriptedModel(steps: Array<{ response?: ModelResponse | { message?: Partial<Message>; toolCalls?: ToolCall[]; usage?: TokenUsage }; error?: unknown }>): Model & { requests: ModelRequest[] }` — returns steps in order; records the received request BEFORE the exhaustion check; exhaustion throws `Error('scripted model exhausted at request N')`.
- `createScriptedStreamModel(steps: Array<{ events?: StreamEvent[]; error?: unknown }>): StreamModel`.
- `class EvalRecorder` — an Observer + Hook pair plus model wrapper: `recorder.observer`, `recorder.hook`, `recorder.wrapModel(model)`; produces `transcript(): RunTranscript` with `{ schemaVersion: 1; modelExchanges: [{request: {systemPrompt, messageCount, toolNames}, response: {content, toolCallNames, usage}}]; toolCalls: [{name, callId, approved, resultContentBytes}]; observations: Observation[]; outcome: { finalMessageContent?, error? } }` (sanitized: no raw arguments; errors stored as strings; timing fields stripped).
- `stableJson(value): string` — deterministic serialization for golden files: fixed key order, omit empty values, 2-space indent, trailing newline.
- Assertions (throw Error with clear message): `assertToolCalled(transcript, name, times?)`, `assertApprovalDenied(transcript, toolName?)`, `assertObservation(transcript, predicateOrType)`, `assertFinalMessage(transcript, matcher: string | RegExp | ((s:string)=>boolean))`, `assertEventOrder(transcript, types: AgentEventType[])` (subsequence check).

### Task 15: mcp core — JSON-RPC client + HTTP/SSE transports + tool bridge

**Files:** Create `src/mcp/types.ts`, `src/mcp/client.ts`, `src/mcp/http.ts`, `test/mcp.test.ts`.

**Produces:**
- `interface MCPServerConfig { name: string; transport: 'stdio'|'http'|'sse'; command?; args?: string[]; env?: Record<string,string>; url?: string; headers?: Record<string,string>; fetch?: typeof fetch }`.
- `interface MCPTransport { send(payload: object): Promise<object>; close(): Promise<void> }` (request/response JSON-RPC 2.0; id managed by client core).
- `class MCPClient { static async connect(config, transport): Promise<MCPClient>; tools(): Promise<Tool[]>; refreshTools(): Promise<Tool[]>; callTool(name, args): Promise<ToolResult>; health(): Promise<void>; close(): Promise<void>; serverInfo }` — performs `initialize` handshake (protocolVersion `2025-11-25`, capabilities `{}`, clientInfo) + `notifications/initialized` (notifications omit `id`) before use; handshake failure disposes the transport; `tools/list` with `nextCursor` pagination (FIRST page omits params entirely); bridged tools keep the RAW MCP `inputSchema` as `parameters` (cast — the lenient validator ignores unknown keywords; do NOT down-convert); tool descriptor cache: one lazy load, after that unknown names → `mcp_tool_not_found` without a server round-trip, `refreshTools()` re-fetches; `tools/call` → newline-joins `content[].text` entries as ToolResult.content, sets `metadata.mcpIsError` from `isError` (an isError result does NOT throw), structured content JSON-stringified; RPC error object → `MCPRPCError` whose message reveals only the numeric code; `health()` sends `ping` with params `{}` exactly.
- Bridged Tools: name = MCP tool name, execute delegates to callTool; tools/call is NEVER retried (avoid duplicated side effects).
- `createHTTPTransport(config)` — POST JSON-RPC to config.url with headers; the CLIENT retries `initialize`/`tools/list`/`ping` only (≤3 attempts, short backoff ~20/50ms, on timeout/408/429/5xx); HTTP error status → `AgentError('mcp','mcp_transport')`.
- `createSSETransport(config)` — connect to config.url via fetch SSE, read `endpoint` event → discovered POST endpoint, then behave as HTTP; server-pushed responses matched by id from the SSE stream.
- `startMCPClient(config: MCPServerConfig): Promise<MCPClient>` — dispatches http/sse (stdio → throw with guidance to import `@cubence/cube-agent-sdk/node`).

### Task 16: node entry — stdio MCP, file session store, fs loaders

**Files:** Create `src/node/mcp-stdio.ts`, `src/node/file-session-store.ts`, `src/node/loaders.ts`, `src/node/index.ts`, `test/node.test.ts`.

**Produces:**
- `createStdioTransport(config: MCPServerConfig): MCPTransport` — `node:child_process` spawn(command, args, {env: {...process.env, ...config.env}}); newline-delimited JSON-RPC over stdin/stdout; pending-request map by id; process exit with pending requests → reject all with `AgentError('mcp','mcp_process_exited')`; `close()` kills process (SIGTERM, SIGKILL after 2s).
- `startMCPStdioClient(config): Promise<MCPClient>` and a node-aware `startMCPClient` that supports all three transports.
- `class FileSessionStore implements SessionStore, SessionEventLog` — one JSON file per session under a root dir (`<root>/<encodeURIComponent(id)>.json` with `{record, events}`), atomic writes (tmp+rename), same optimistic versioning semantics as MemorySessionStore.
- `loadInstructionFiles(paths: string[]): Promise<string[]>` — reads files once (construction-time semantics documented).
- `loadSkills(dir: string): Promise<Skill[]>` — reads `<dir>/*/SKILL.md` via `parseSkillMarkdown`.
- `src/node/index.ts` re-exports everything from the core index PLUS node-only symbols.

### Task 17: public index + integration tests

**Files:** Create `src/index.ts`, `test/integration.test.ts`.

- `src/index.ts` re-exports all public symbols from every core module (types, errors, capabilities, tools/{tool,schema,safety}, approval, agent, session, compaction, skills, observability/{events,observers}, reliability, providers/{factory,anthropic,openai-chat,openai-responses,sse,diagnostics}, mcp/{types,client,http}, evals).
- Integration tests: scripted-model agent with tools + approval + observer asserting full event sequence; streaming agent with scripted stream model incl. tool round; session snapshot → new agent restore → continues; reliability wrapper around failing-then-succeeding scripted model.

### Task 18: docs + examples

**Files:** Create `README.md`, `examples/*.ts` (streaming, tool-schema, approval-observer, session-state, model-factory, mcp-stdio, electron-main), `docs/` guides mirroring the Go docs set (getting-started, tools, models, streaming, sessions, approvals, mcp, observability, reliability, skills, subagents, compaction, evals, errors, electron).

## Verification

- `npx tsc --noEmit` clean; `npx vitest run` all green; `npx tsup` builds ESM+CJS+d.ts for both entries; `node -e "require('./dist/index.cjs')"` and `node --input-type=module -e "import('./dist/index.js')"` smoke-load.
- Grep check: no `node:` imports outside `src/node/`.
- Multi-agent adversarial review over the final tree; fix confirmed findings.
