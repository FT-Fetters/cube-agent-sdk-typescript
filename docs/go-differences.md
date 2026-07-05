# Differences from the Go SDK

This SDK preserves the Go SDK's capabilities and behavioral contracts, but it is a redesign, not a port. This page lists every deliberate deviation. Anything not listed here is intended to behave like the Go SDK; file an issue if it doesn't.

## Idiom mapping (wholesale, by design)

| Go | TypeScript |
| --- | --- |
| `New(cfg, model, ...Option)` functional options | `new Agent({ model, ...options })` single options object |
| `Run(ctx, input) (Message, error)` | `agent.run(input, { signal? }) → Promise<Message>` |
| `RunStream` returning `<-chan StreamEvent` | `agent.runStream(input)` returning `AsyncIterable<StreamEvent>` + `finalMessage()` / `abort()` |
| `context.Context` | `AbortSignal` in per-call options |
| Sentinel errors + `errors.Is` / `errors.As` | One `AgentError` class with stable `code` strings; `AgentError.is(err, code)` / `AgentError.from(err)` walk the `cause` chain |
| `StreamEvent` fat struct with a `Type` field | Discriminated union (`{ type: 'delta', delta }` …) |
| `Tool` interface + `ToolFunc` adapter | Plain objects via `defineTool()`; `execute` may return `string` or `ToolResult` |
| `ToolParametersSchemaFromStruct` (reflection) | Schema literals typed by `ToolParametersSchema` (no reflection in JS; write the schema, get typed args via `defineTool<TArgs>`) |
| `Observer` interface / `ObserverFunc` | Plain function `(observation) => void` |
| `ApprovalPolicy` interface / `ApprovalFunc` | Plain async function |
| `time.Duration` fields | `number` milliseconds with `Ms`-suffixed names |
| Zero-value structs meaning "absent" (`IsZero()`) | `undefined` optional fields |
| `ToolRiskUnspecified = ""` (empty string) | The `'unspecified'` literal everywhere risk appears (`ToolDescriptor.risk`, `ApprovalRequest.risk`, event `toolRisk`); `toolSchemaHash` still maps it to `""` so hashes stay byte-compatible |
| `TelemetryAttr*` / `TelemetryMetricLabel*` flat constants + list functions returning fresh `[]string` copies (`StableTelemetryAttributeNames()` …) | Grouped frozen `TelemetryAttr` / `TelemetryMetricLabel` const objects + frozen `readonly` array constants (same values and ordering; frozen instead of copied) |

## Behavioral deviations

- **Streaming tool-call boundary events are forwarded in real time.** The Go adapters buffer `tool_call_start` / `tool_call_done` and flush them just before `done`; the TS adapters emit them as the provider streams them, which is better for UI state. Ordering relative to `done` is still guaranteed.
- **Unknown stream event types from custom models are forwarded** to the consumer (ignore what you don't know). Go fails the run on unknown types.
- **Reliability defaults**: default backoff is `500ms · 2^(attempt−1)` capped at 8s (Go: 100ms capped at 5s), and `transport_error` is retryable (Go retries only timeouts/408/429/5xx). Override `backoff` / rely on subcategories if you need Go's exact profile.
- **Skill matching**: a custom `match` that returns false falls through to trigger phrases (same as Go). But the *sampling observer*'s custom `sampler` fully replaces ratio gating (Go consults ratio first).
- **Logger observer emits only the stable dotted `agent.*` attribute names.** The Go `SlogObserver`'s legacy snake_case alias fields were dropped.
- **Validation error paths are rooted at `$`** (`$.items[2].name`); Go emits `items[2].name`. The path grammar is otherwise identical, and messages still never include rejected values.
- **Diagnostics headers**: the TS SDK also recognizes `anthropic-request-id` and `anthropic-ratelimit-*` headers (Go reads only the generic names).
- **`sendMessageToSubagent` rethrows the child's original error** unwrapped, so `AgentError.is` sees the child's real code. Go rewraps into a subagent-category error.
- **Property-validation order is deterministic** (schema declaration order). Go iterates map keys randomly, so *which* of several simultaneous failures is reported first differs run-to-run there.
- **`requireAllApprovals` details**: an *empty* composition approves in TS (Go denies with "no approval policies configured"), and approve-side `reason` strings are discarded (Go joins them). A denial's reason propagates unchanged in both.
- **`AgentError` messages are structural.** Raw cause text (custom model/tool/hook/policy error messages, which may echo prompts or arguments) stays on the `cause` chain; the `AgentError.message` interpolates only sanitized SDK error detail. Go's `Error()` prints the full wrapped chain. Model-facing tool feedback and eval transcript error strings still carry the joined chain text, so nothing observable by the *model* or by golden files got less informative.
- **Name lookups trim whitespace.** `hasSkill` / `hasTool` / `deactivateSkill` trim the given name before lookup (registration and `activateSkill` trim in both SDKs); Go does exact map lookups for these three.
- **`CapabilityMismatchError` reports every missing capability** in one error with a `missing: string[]` field; Go's carries a single `Capability` (the first mismatch). `selectModelByCapabilities` returns `Model | undefined` instead of Go's `(Model, ModelCapabilities, bool)` — recover the declared set and metadata from the result via `capabilitiesOf` / `capabilityMetadataOf`. Capability metadata is an optional `capabilityMetadata()` method rather than fields on a capabilities struct, and the built-in adapters report the TS underscore-canonical `apiType` values (`anthropic_messages`, …) where Go reports its hyphenated `ModelAPIType` values — including in the `api_type=` detail of `CapabilityMismatchError` messages; `provider` and `model` strings match Go exactly.
- **Model factory `apiType` values are canonically underscored** (`anthropic_messages`, …); the Go SDK's hyphenated spellings (`anthropic-messages`, …) are accepted as input aliases so Go-format config files work unchanged. The TS factory covers only the shared fields — Go's factory additionally threads `AnthropicVersion`/`Thinking`/`Store`, which in TS are constructor-only options on the respective adapters (see models.md). In the other direction, the TS factory threads `maxTokens` to the openai_compatible chat adapter, which Go's factory cannot.

## Session snapshot schema v2

The Go SDK writes `schema_version: 1` with Go-marshaled PascalCase message keys (`Role`, `Content`, `ToolCallID`, …). The TS SDK:

- **reads** v1 (and version 0/missing) and upgrades in memory,
- **writes** v2 — same snake_case envelope, camelCase message keys,
- **exports Go-compatible v1** on request: `snapshotToJSON(snapshot, { target: 1 })` (the current Go SDK only accepts version 1).

Eval transcript golden files are a separate format — see the next section.

## Eval transcripts

TS eval transcripts are **not** byte- or schema-compatible with Go's: they use camelCase keys, a summarized/sanitized shape, and `stableJson`'s sorted-key serialization, while Go writes snake_case keys in struct declaration order via `MarshalIndent`. What `stableJson` keeps from Go is the formatting contract — two-space indent, trailing newline, empty values omitted — with one deliberate change: `0` and `false` are kept (Go's `omitempty` drops them), so `approved: false` survives in golden files. The full list of eval deviations:

- **Transcripts are sanitized summaries.** They never contain tool arguments, tool result content, or conversation message bodies (Go's transcripts include all three), so Go's `ToolCallExpectation` matching on arguments/result content has no TS equivalent. Model request summaries record `toolNames` only — not Go's per-tool `{name, description, risk}` — and per-tool risk is observable by wrapping the model and reading `request.tools[i].risk` instead.
- **No raw `TranscriptEvent` list.** `assertEventOrder` runs over the recorded (sanitized) observations, which carry the same lifecycle ordering.
- **Streams are recorded twice.** A summarized `modelExchanges` row (TS-only, kept for backward compatibility) plus Go-style per-event `streamExchanges` records.
- **`replayRunTranscript` reads only TS-format transcripts**, never Go transcript files.
- **`assertToolCalled` takes an optional exact count** parameter Go lacks.
- **`assertFinalError`'s string matcher is a substring match** (like Go's); `assertFinalMessage`'s string matcher is exact.
- **`TranscriptSessionEvent` uses a metadata record** instead of Go's sorted key/value pair list (`stableJson` sorts keys anyway) and omits Go's `schemaVersion` field (both SDKs drop the source event's timestamp).
- **No `RecordWith`** — `recorder.wrapModel(model)` is the composition idiom.

## Telemetry hash compatibility

Tool-safety and tool-schema hashes are byte-compatible with Go (`sha256:<hex>`, domain-separated, length-prefixed fields), so mixed Go/TS fleets correlate on hash values — with one caveat: `NaN`/`Infinity` enum or default values hash differently (Go incorporates `json.Marshal`'s error string for unsupported values; TS marshals them as `null`). Avoid non-finite numbers in schemas that must correlate across SDKs.

## Things the Go SDK has that TS intentionally does not

- **`ToolParametersSchemaFromStruct`** — no runtime reflection in JS; schema literals are the API.
- **Instruction-file reads in the constructor** — the core `Agent` takes `instructions: string[]`; reading files is `loadInstructionFiles()` in `@cubence/cube-agent-sdk/node`. This keeps construction synchronous and the core renderer-safe.
- **Two parallel MCP client implementations** — there is one `MCPClient` over a pluggable `MCPTransport`; stdio is just a transport.
- **Lossy MCP schema down-conversion** — bridged MCP tools keep their raw JSON Schema (providers consume JSON Schema natively); the validator simply ignores keywords outside the SDK subset.
- **`MCPServerConfig.Args`/`Env`** — the model-facing TS `MCPServerMetadata` is `{name, transport, url?, command?}`; process-launch details belong to the stdio MCP transport configuration, not model-forwarded metadata.

## Known limitations vs Go

- **Re-entrancy detection needs the run's signal.** Calling `agent.run` from inside one of that agent's own tools/hooks fails fast with `run_active` only when you pass the active run's `AbortSignal` — for tools that is `context.signal` (including the derived signal a timed tool receives), for hooks it is `event.signal`. Without it, the nested call queues and deadlocks — Go detects this through `context.Context` propagation, which JS lacks.
- **`spawnSubagent` is synchronous**, so an *async* hook rejection for its `subagent_message` event is swallowed (sync throws still propagate). All other event emissions await hooks.
- **`skill_activated` events carry an empty `requestId`** (Go emits them without one; the TS field is a required string).
- **A timed-out tool keeps running in the background** if it ignores its `AbortSignal` (same as Go, where a tool ignoring `ctx.Done()` keeps running) — its concurrency slot is held until it actually settles.
