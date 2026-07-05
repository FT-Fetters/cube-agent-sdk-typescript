# Models

A model is any object that converts a `ModelRequest` into a `ModelResponse` — the SDK's built-in provider adapters are conveniences, not requirements. The core entry ships three adapters (Anthropic Messages, OpenAI-compatible chat completions, OpenAI Responses), a `createModel` factory that picks one from configuration, capability declarations for negotiating features before a run, and a small set of conventions (usage reporting, error sanitization) that custom `Model` implementations should follow so they compose with agents, reliability wrappers, and the eval harness.

## The `Model` and `StreamModel` interfaces

```ts
import type { Model, StreamModel, ModelRequest, ModelResponse } from '@cubence/cube-agent-sdk'

// From src/types.ts:
interface Model {
  generate(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse>
}

interface StreamModel extends Model {
  stream(request: ModelRequest, options?: ModelCallOptions): AsyncIterable<StreamEvent>
}

interface ModelCallOptions {
  signal?: AbortSignal // aborted when the run is canceled
}
```

`ModelRequest` is the fully assembled prompt for one model call: `agentId`, `systemPrompt` (system prompt + instructions + skill sections, already joined by the agent), `messages`, and optional `tools` (as `ToolDescriptor[]`, each including the tool's effective `risk` so custom models can make risk-aware decisions; built-in adapters do not forward risk to providers), `mcpServers`, and `activeSkills`. `ModelResponse` carries the assistant `message`, optional `toolCalls` for the agent to execute, and optional `usage`.

The agent detects streaming support structurally: a model streams if it has a `stream` method (`isStreamModel(model)` performs exactly this check). `Agent.runStream` on a model without `stream` fails with `AgentError` code `streaming_unsupported` — see [streaming.md](streaming.md).

## The model factory

`createModel` builds one of the three built-in adapters from a single config shape. Use it when the provider choice comes from configuration files rather than code:

```ts
import { createModel } from '@cubence/cube-agent-sdk'

const model = createModel({
  apiType: 'anthropic_messages', // or 'openai_compatible' | 'openai_responses'
  apiKey: process.env.MODEL_API_KEY,
  model: process.env.MODEL_NAME!,
  baseUrl: process.env.MODEL_BASE_URL, // optional; each adapter normalizes it
})
```

`ModelConfig` has exactly these fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `apiType` | `'openai_compatible' \| 'openai_responses' \| 'anthropic_messages'` | Wire protocol / adapter to construct. The Go SDK's hyphenated spellings (`'anthropic-messages'`, …) are accepted as aliases for config-file compatibility; the underscore spellings are canonical. |
| `model` | `string` | Model name sent in the request body. Required; a blank name throws. |
| `baseUrl?` | `string` | Provider base URL; each adapter applies its own default and path normalization (below). |
| `apiKey?` | `string` | Sent as `Authorization: Bearer` (both OpenAI adapters) or `x-api-key` (Anthropic). |
| `maxTokens?` | `number` | Output token limit; adapters map it to their own request field. |
| `fetch?` | `typeof fetch` | Custom fetch implementation (tests, proxies, Electron nets). |

An unknown `apiType` throws `AgentError` with category `config` and code `model_api_unsupported`. Adapter constructor errors — empty model name, non-absolute base URL — propagate unchanged as `AgentError('config', 'config', …)`.

The factory intentionally covers only the shared fields. Provider-specific options — Anthropic `thinking` and `anthropicVersion`, chat-completions `temperature`, Responses `store`, and `defaultHeaders` on all three — require constructing the adapter directly (`createAnthropicMessagesModel`, `createOpenAICompatibleModel`, `createOpenAIResponsesModel`, or the equivalent classes). All return the same `StreamModel` shape, so swapping construction styles changes nothing downstream.

## Anthropic Messages (`anthropic_messages`)

```ts
import { createAnthropicMessagesModel } from '@cubence/cube-agent-sdk'

const model = createAnthropicMessagesModel({
  apiKey: process.env.ANTHROPIC_API_KEY!,
  model: 'claude-sonnet-4-5',
  maxTokens: 4096,                    // default 4096
  anthropicVersion: '2023-06-01',     // default '2023-06-01'
  thinking: { type: 'enabled', budgetTokens: 8_000 },
})
```

`AnthropicMessagesConfig` fields:

- `apiKey: string` — required by the type. Sent as the `x-api-key` header **only when non-empty**, so `''` works for proxies that inject credentials. (`createModel` passes `apiKey ?? ''`.)
- `model: string` — required; trimmed, blank throws.
- `baseUrl?` — default `https://api.anthropic.com`. Normalization below.
- `maxTokens?` — default `4096`; values `<= 0` also fall back to the default. Always sent as `max_tokens` (the Messages API requires it).
- `anthropicVersion?` — the `anthropic-version` header; blank/omitted becomes `2023-06-01`.
- `thinking?: AnthropicThinkingConfig` — `{ type: string; display?: string; budgetTokens?: number }`, sent as the top-level `thinking` request object (`budgetTokens` maps to `budget_tokens`). Passed through on every request, generate and stream alike.
- `fetch?` — defaults to the global fetch.
- `defaultHeaders?` — extra headers merged into every request. Keys are lowercased at construction; adapter-required headers (`content-type`, `accept`, `anthropic-version`, `x-api-key`) win on conflict.

**Base URL normalization.** The value must be an absolute URL (otherwise construction throws). Trailing slashes are stripped, then:

| `baseUrl` | Endpoint used |
| --- | --- |
| omitted / `''` | `https://api.anthropic.com/v1/messages` |
| `https://proxy.example.com` | `https://proxy.example.com/v1/messages` |
| `https://proxy.example.com/v1` | `https://proxy.example.com/v1/messages` |
| `https://proxy.example.com/v1/messages` | unchanged |
| `https://proxy.example.com/gateway` | `https://proxy.example.com/gateway/v1/messages` |

**Context replay.** Assistant messages keep the provider's raw content-block array under `message.metadata['anthropic_messages_content']` (exported as `ANTHROPIC_MESSAGES_CONTENT_METADATA_KEY`). This is how `thinking` / `redacted_thinking` blocks and their signatures replay verbatim on later tool rounds — required for tool use with extended thinking. The key is byte-compatible with the Go SDK for session interop; never rename or strip it from persisted sessions. Message metadata is never sent to observers.

**Usage.** Maps `usage.input_tokens` / `usage.output_tokens` and derives `totalTokens` when the provider does not report one. All-zero usage is treated as "not reported" and omitted.

## OpenAI-compatible chat completions (`openai_compatible`)

Works against any endpoint following OpenAI's `/chat/completions` shape — OpenAI itself, Azure-compatible gateways, local inference servers:

```ts
import { createOpenAICompatibleModel } from '@cubence/cube-agent-sdk'

const model = createOpenAICompatibleModel({
  baseUrl: 'http://localhost:11434/v1', // keyless local server
  model: 'llama3.1',
  temperature: 0.2,
})
```

`OpenAICompatibleConfig` fields:

- `model: string` — required; blank throws.
- `apiKey?` — trimmed; when empty or omitted **no** `Authorization` header is sent (keyless local servers). Otherwise `Authorization: Bearer <key>`.
- `baseUrl?` — default `https://api.openai.com/v1`.
- `maxTokens?` — sent as `max_tokens` only when set.
- `temperature?` — sent as `temperature` only when set. (This adapter only; the factory does not expose it.)
- `fetch?`, `defaultHeaders?` — as above; adapter-managed headers (`content-type`, `accept`, `authorization`) take precedence.

**Base URL normalization** appends `/chat/completions` unless the path already ends with it:

| `baseUrl` | Endpoint used |
| --- | --- |
| omitted / `''` | `https://api.openai.com/v1/chat/completions` |
| `https://llm.example.com/v1/` | `https://llm.example.com/v1/chat/completions` |
| `https://llm.example.com/v1/chat/completions` | unchanged |
| `https://llm.example.com` | `https://llm.example.com/chat/completions` |

Note the last row: unlike the other two adapters, this one never inserts a `/v1` segment. If your provider serves the API under `/v1`, include it in `baseUrl`.

**Streaming** sets `stream: true` and `stream_options: { include_usage: true }` so the final chunk reports usage. Streamed tool-call fragments are re-assembled per index; ids and names merge prefix-aware so providers that repeat or extend fragments never produce duplicates.

**Usage.** Maps `usage.prompt_tokens` / `usage.completion_tokens` / `usage.total_tokens` (total derived when absent).

## OpenAI Responses (`openai_responses`)

```ts
import { createOpenAIResponsesModel } from '@cubence/cube-agent-sdk'

const model = createOpenAIResponsesModel({
  apiKey: process.env.OPENAI_API_KEY!,
  model: 'gpt-4.1',
  maxTokens: 4096, // sent as max_output_tokens
  store: false,    // sent as store (false included)
})
```

`OpenAIResponsesConfig` fields:

- `model: string` — required; trimmed, blank throws.
- `apiKey?` — `Authorization: Bearer <key>` when set and non-empty.
- `baseUrl?` — default `https://api.openai.com`.
- `maxTokens?` — sent as `max_output_tokens` only when set **and** `> 0`.
- `store?: boolean` — sent as `store` whenever set, including `false` (use `store: false` to opt out of provider-side response storage).
- `fetch?`, `defaultHeaders?` — as above.

**Base URL normalization:**

| `baseUrl` | Endpoint used |
| --- | --- |
| omitted / `''` | `https://api.openai.com/v1/responses` |
| `https://example.com` | `https://example.com/v1/responses` |
| `https://example.com/v1` | `https://example.com/v1/responses` |
| `https://example.com/openai/v1` | `https://example.com/openai/v1/responses` |
| `https://example.com/v1/responses` | unchanged |
| `https://example.com/proxy` | `https://example.com/proxy/responses` |

A path that ends in neither `/v1` nor `/responses` gets only `/responses` appended (last row) — again, include the `/v1` segment yourself when your gateway needs it.

**Mapping.** The system prompt and skill instructions become `instructions`; conversation messages become `input` items; tool calls become `function_call` items and tool results `function_call_output`. Assistant messages keep the raw `output` item array under `message.metadata['openai_responses_output']` (wire-compatible with the Go SDK) so reasoning items and call ids replay verbatim on later rounds. Streaming consumes the semantic SSE events (`response.output_text.delta`, `response.reasoning_summary_text.delta`, `response.reasoning_text.delta`, `response.function_call_arguments.*`, `response.completed`, …); reasoning deltas surface as `thinking_delta` stream events.

**Usage.** Accepts `input_tokens`/`output_tokens` or the `prompt_tokens`/`completion_tokens` spellings; total derived when absent.

## Shared adapter behavior

**Custom fetch injection.** Every adapter takes `fetch?: typeof fetch` and defaults to the global fetch. Inject one for unit tests (return canned `Response` objects — no network), corporate proxies, request logging, or Electron setups that must route provider traffic through a bridge. The reliability wrapper is a better place for retries/timeouts than a custom fetch, because it understands the SDK's error taxonomy — see [reliability.md](reliability.md).

**Default headers.** `defaultHeaders` merges into every request, with adapter-required headers winning on conflict. Use it for gateway routing headers, Anthropic beta flags (`'anthropic-beta': …`), or tenant tags. Do not try to override `authorization` / `x-api-key` this way — set `apiKey` instead.

**Sanitized errors.** HTTP failures throw `AgentError` (category `model`, code `model_error`) carrying `providerDiagnostics` — status, endpoint host, request id, rate-limit hints — and a `modelErrorSubcategory` (`auth`, `rate_limited`, `bad_request`, `server_error`, `timeout`, `transport_error`, `decode_error`, `unknown`). Error messages never include request/response bodies, full URLs, or keys. The Anthropic adapter additionally reads at most 16 KB of an error body to extract only the closed-vocabulary `error.type` field (e.g. `overloaded_error`) onto the error `cause`; the OpenAI adapters discard error bodies entirely. See [errors.md](errors.md).

**Construction-time validation.** A blank `model` and a non-absolute `baseUrl` throw immediately (`AgentError('config', 'config', …)`) rather than failing on first use.

## Capabilities

Adapters declare protocol-level capabilities by implementing `ModelCapabilitiesProvider`:

```ts
import { capabilitiesOf, modelSatisfiesCapabilities, selectModelByCapabilities, assertModelCapabilities } from '@cubence/cube-agent-sdk'
import type { ModelCapability } from '@cubence/cube-agent-sdk'

// From src/capabilities.ts:
type ModelCapability =
  | 'tools' | 'streaming' | 'json_mode' | 'structured_output'
  | 'reasoning_metadata' | 'parallel_tool_calls'
  | 'mcp_server_metadata' | 'model_handled_mcp' | 'token_usage'

interface ModelCapabilitiesProvider {
  capabilities(): Iterable<ModelCapability>
}
```

The built-in declarations:

| Capability | `anthropic_messages` | `openai_compatible` | `openai_responses` |
| --- | --- | --- | --- |
| `tools` | yes | yes | yes |
| `streaming` | yes | yes | yes |
| `reasoning_metadata` | yes | no | yes |
| `parallel_tool_calls` | yes | yes | yes |
| `token_usage` | yes | yes | yes |
| `json_mode`, `structured_output` | no | no | no |
| `mcp_server_metadata`, `model_handled_mcp` | no | no | no |

Declarations describe what the *adapter protocol* supports, not what every remote model behind it enables — a chat-completions server may still reject tools at runtime.

Helpers:

- `capabilitiesOf(model)` — the declared set, or `undefined` when the model declares nothing.
- `modelSatisfiesCapabilities(model, required)` — an every-capability check. Models without declarations return `false`, even for an empty requirement (matches the Go SDK).
- `selectModelByCapabilities(models, required)` — first satisfying model, for fallback chains. Models without declarations are skipped; to opt unknown models back in, compose the permissive form yourself: `models.find(m => capabilitiesOf(m) === undefined || modelSatisfiesCapabilities(m, required))`.
- `assertModelCapabilities(model, required, operation?)` — throws `CapabilityMismatchError` (an `AgentError` subclass: category `config`, code `capability_mismatch`, with `missing: string[]` and `metadata` fields) when a declaring model lacks something. Models that declare nothing never throw — the permissive side of the split.
- `capabilityMetadataOf(model)` — diagnostic `{ provider?, apiType?, model? }` identification when the model implements the optional `capabilityMetadata()` method; `undefined` otherwise. Metadata never influences matching; it appears in `CapabilityMismatchError` messages as `(provider=…, api_type=…, model=…)`. The built-in adapters declare it (`anthropic-messages`/`anthropic_messages`, `openai-compatible`/`openai_compatible`, `openai-responses`/`openai_responses`, plus the configured model id), and `createReliableModel` forwards it.

**Agent prechecks.** Before every run the agent asserts the capabilities its configuration implies: registered tools require `'tools'`, configured `mcpServers` metadata requires `'mcp_server_metadata'`, and `runStream` requires `'streaming'`. Mismatches surface as `CapabilityMismatchError`; check with `AgentError.is(err, 'capability_mismatch')`. Models that declare nothing skip all prechecks (only the selection helpers above are strict about declarations).

One practical consequence: **none of the built-in adapters declare `mcp_server_metadata`**, so passing `mcpServers` to an `Agent` backed by a built-in adapter fails the precheck. That is intentional — the built-in adapters expose local tool descriptors and do not forward MCP server metadata to the provider. Bridge MCP servers into agent tools via the MCP client instead ([mcp.md](mcp.md)).

```ts
const required: ModelCapability[] = ['tools', 'streaming', 'reasoning_metadata']
const model = selectModelByCapabilities([primary, fallback], required)
  ?? (() => { throw new Error('no model supports the required features') })()
```

## Custom models

Any object with a `generate` method works — a test double, an in-house gateway client, a wrapper around another SDK:

```ts
import type { Model, ModelRequest, ModelResponse } from '@cubence/cube-agent-sdk'
import type { ModelCapability } from '@cubence/cube-agent-sdk'

const gatewayModel: Model & { capabilities(): ModelCapability[] } = {
  capabilities: () => ['tools', 'token_usage'],
  async generate(request: ModelRequest, options): Promise<ModelResponse> {
    const reply = await callInternalGateway(request, options?.signal)
    return {
      message: { role: 'assistant', content: reply.text },
      ...(reply.calls.length > 0 ? { toolCalls: reply.calls } : {}),
      usage: { inputTokens: reply.in, outputTokens: reply.out, totalTokens: reply.in + reply.out },
    }
  },
}
```

Contracts a custom model should honor:

- **Abort.** Respect `options.signal`; the agent aborts it when the run is canceled.
- **Tool calls.** Return them on `response.toolCalls` (and conventionally mirror them on `message.toolCalls`); the agent executes them and calls you again with the tool results appended to `request.messages`.
- **Multi-round context.** Anything your provider needs replayed verbatim on later rounds belongs in `message.metadata` — the agent preserves it in history and hands it back, and never sends it to observers.
- **Streaming.** To support `runStream`, add a `stream` method yielding `StreamEvent`s and ending with exactly one terminal event (`done` or `error`) once output has begun; connect-time failures may throw instead. A stream that ends without a terminal event is reported to consumers as a `model_error` / `decode_error`. See [streaming.md](streaming.md) for the full event contract.
- **Capabilities.** Optional. Declare them only if you want the agent's prechecks; declaring an incomplete set will make the agent reject configurations your model actually handles.
- **Sanitization.** Keep provider secrets and raw provider error text out of `Error.message`; put structured detail on `AgentError` fields or the `cause` chain.

Because models are plain objects, wrappers compose freely: `createReliableModel(model, …)` adds retry/backoff/rate limiting/budgets around any model, and `EvalRecorder.wrapModel(model)` records exchanges for tests. Both preserve the `stream` method and capability declarations of the wrapped model.

For deterministic tests, the SDK ships `createScriptedModel` (scripted `generate` steps) and `createScriptedStreamModel` (scripted event streams) — see [evals.md](evals.md).

## Usage reporting conventions

`TokenUsage` is `{ inputTokens, outputTokens, totalTokens }`. The conventions, which custom models should follow:

- **Report usage only when you actually know it.** Omit `response.usage` (and the `usage` field on the final `done` stream event) when the provider did not report counts. Do not fabricate estimates.
- **All-zero means unreported.** `isZeroTokenUsage(usage)` is the canonical check; the built-in Anthropic adapter omits usage entirely when everything is zero. `emptyTokenUsage()` builds the zero value.
- **Totals may be derived.** Adapters compute `totalTokens = inputTokens + outputTokens` when the provider omits a total.

Reported usage flows to three places: `after_model` lifecycle events and observer observations (as `tokenUsage`), eval transcripts (`TranscriptModelResponse.usage`), and the reliable-model wrapper, which reserves its token/cost budgets from estimates and then reconciles against the usage you report — accurate usage makes budgets accurate.

See [`examples/model-factory.ts`](../examples/model-factory.ts) for a runnable, network-free tour of the factory, base-URL normalization, custom fetch injection, capability negotiation, and a custom model (no API key required).
