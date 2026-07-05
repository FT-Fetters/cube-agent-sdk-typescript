# Getting started

This guide takes you from `npm install` to a running agent: installing the package, building a first agent with `createModel` and `Agent`, understanding what one `run` does, and — because every built-in adapter is just a convenience — implementing your own `Model` object for tests, local inference servers, or providers the SDK does not ship an adapter for. Everything here imports from the core entry `@cubence/cube-agent-sdk`; deeper topics (tools, streaming, approvals, sessions, …) get their own guides, linked at the end.

## Install

```
npm install @cubence/cube-agent-sdk
```

- Requires Node.js >= 18.17, or any Electron with Node 18+. The package has **zero runtime dependencies**.
- Ships both ESM and CJS builds; `import` and `require` both work.
- Two entry points:
  - `@cubence/cube-agent-sdk` — the environment-agnostic core, built only on `fetch`, `ReadableStream`, and `AbortSignal`. No `node:` imports, so it bundles cleanly for Electron renderers.
  - `@cubence/cube-agent-sdk/node` — Node-only extras: the stdio MCP transport, `FileSessionStore`, and filesystem loaders for skills and instruction files.

This guide uses only the core entry.

## A minimal agent

```ts
import { Agent, createModel } from '@cubence/cube-agent-sdk'

const model = createModel({
  apiType: 'anthropic_messages', // or 'openai_compatible' | 'openai_responses'
  apiKey: process.env.ANTHROPIC_API_KEY!,
  model: 'claude-sonnet-4-5',
})

const agent = new Agent({
  model,
  systemPrompt: 'You are a focused support agent.',
})

const reply = await agent.run('Say hello.')
console.log(reply.content)
```

Three pieces:

1. **`createModel`** builds one of the built-in provider adapters from a plain config object — useful when the provider choice comes from configuration rather than code. It returns a `StreamModel` (all three adapters implement both `generate` and `stream`).
2. **`new Agent(options)`** binds the model to an agent. Only `model` is required; construction validates the options and throws `AgentError` (category `config`) on bad input — for example a model without a `generate` method.
3. **`agent.run(input)`** appends the input to the conversation, calls the model (executing tools if the model requests them), and resolves with the final assistant `Message`. Read the text from `reply.content`.

What to know about `run`:

- A string input becomes `{ role: 'user', content: input }`. You can also pass a full `Message` object (it is deep-copied; a missing `role` defaults to `'user'`).
- The result is a deep copy of the final assistant message — mutating it never affects agent state.
- **Agents are stateful.** Consecutive `run` calls extend the same conversation. Inspect it with `agent.messages()` (deep copy), clear it with `agent.reset()`, persist it with `agent.snapshot()`, or branch it with `agent.fork()` — see [sessions.md](sessions.md).
- **Runs are serialized per agent** (FIFO). A second concurrent `run`/`runStream` call waits for the first to finish rather than interleaving.
- Per-run options: `agent.run(input, { signal, runId, skills, traceContext, streamObservations })`. Aborting the `signal` rejects the run with an `AgentError` — code `'aborted'` mid-run, or `'run_acquire'` when the abort lands before the queued run started.

Frequently used `Agent` options (see the source docs on `AgentOptions` for the full list):

| Option | Default | Notes |
| --- | --- | --- |
| `model` | — (required) | Any object implementing `Model`. |
| `id` | `agent-<n>` | Stable identifier used in telemetry and error context. |
| `systemPrompt` | `''` | Sent as the system prompt on every model call. |
| `instructions` | `[]` | Extra texts appended to the system prompt as `Additional instructions:` sections. |
| `maxToolRounds` | `4` | Tool-executing rounds per run; exceeding it fails the run with code `'max_tool_rounds_exceeded'`. |
| `tools` | `[]` | See [tools.md](tools.md). |
| `approvalPolicy` | `allowAllApproval` | Install an explicit policy before shipping tools — see [approvals.md](approvals.md). |
| `hooks`, `observer` | none | See [observability.md](observability.md). |
| `compact`, `compactor`, `tokenCounter` | off | See [compaction.md](compaction.md). |
| `skills` | `[]` | See [skills.md](skills.md). |
| `mcpServers` | `[]` | Server metadata forwarded to models that handle MCP themselves — see [mcp.md](mcp.md). |

## Configuring providers with `createModel`

`createModel` accepts one provider-agnostic `ModelConfig` shape and dispatches on `apiType`:

```ts
import type { ModelConfig } from '@cubence/cube-agent-sdk'

// The full shape (from src/providers/factory.ts):
interface ModelConfig {
  apiType: 'openai_compatible' | 'openai_responses' | 'anthropic_messages'
  model: string        // model name sent in the request body
  apiKey?: string      // credential; which header depends on the adapter
  baseUrl?: string     // provider base URL; each adapter applies its own default
  maxTokens?: number   // output token limit; adapters map it to their own field
  fetch?: typeof fetch // custom fetch implementation (tests, proxies, Electron nets)
}
```

| `apiType` | Adapter | Default `baseUrl` | Credential header | `maxTokens` maps to |
| --- | --- | --- | --- | --- |
| `anthropic_messages` | `AnthropicMessagesModel` | `https://api.anthropic.com` | `x-api-key` (omitted when empty) | `max_tokens`, **default 4096** |
| `openai_compatible` | `OpenAICompatibleModel` | `https://api.openai.com/v1` | `Authorization: Bearer` (omitted when unset) | `max_tokens`, unset by default |
| `openai_responses` | `OpenAIResponsesModel` | `https://api.openai.com` | `Authorization: Bearer` (omitted when unset) | `max_output_tokens`, unset by default |

Notes:

- **`baseUrl` is forgiving.** Each adapter normalizes a provider root or a full endpoint URL: Anthropic accepts a root, `/v1`, or full `/v1/messages` URL; the OpenAI-compatible adapter accepts a root or a full `/chat/completions` URL; the Responses adapter accepts a root, `/v1`, or full `/v1/responses` URL.
- **`openai_compatible` is not OpenAI-only.** It works against any endpoint following the `/chat/completions` request/response shape — local inference servers, Azure-compatible gateways. Point `baseUrl` at the server and omit `apiKey` for keyless local servers.
- **`createModel` covers only the shared options.** Adapter-specific knobs — `temperature` and `defaultHeaders` on the OpenAI-compatible adapter, `anthropicVersion` and `thinking` on the Anthropic adapter, `store` on the Responses adapter — require constructing the adapter class directly (`new AnthropicMessagesModel({...})` etc.). See [models.md](models.md).

Failure modes:

- An unknown `apiType` throws an `AgentError` with category `'config'` and code `'model_api_unsupported'` — check with `AgentError.is(err, 'model_api_unsupported')`.
- An empty (or whitespace-only) `model` name and an invalid `baseUrl` throw from the adapter constructor (category `'config'`, code `'config'`); `createModel` propagates these unchanged.
- API keys are **not** validated at construction. A bad or missing key fails on the first `run` with a model error carrying sanitized `providerDiagnostics` (HTTP status, endpoint host, request ID — never response bodies or the key). See [errors.md](errors.md).

## Bring your own `Model`

The built-in adapters are conveniences, not requirements. An agent accepts any object implementing the `Model` contract:

```ts
import type { Model, ModelCallOptions, ModelRequest, ModelResponse } from '@cubence/cube-agent-sdk'

// From src/types.ts:
interface Model {
  generate(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse>
}
```

- `request` carries the fully assembled prompt for one model call: `agentId`, `systemPrompt` (system prompt + instructions + active-skill sections joined together), `messages` (a deep copy of the conversation), plus `tools`, `mcpServers`, and `activeSkills` when present.
- The response is `{ message, toolCalls?, usage? }`. A missing `message.role` defaults to `'assistant'`. Returning `toolCalls` makes the agent validate, approve, and execute those tools, append the results as `role: 'tool'` messages, and call `generate` again — until a response without tool calls ends the run.
- `options.signal` is an `AbortSignal` that fires when the run is canceled; honor it if your model does anything cancelable.

A minimal deterministic model — handy for tests and offline development:

```ts
const echoModel: Model = {
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const lastUser = [...request.messages].reverse().find(m => m.role === 'user')
    return {
      message: { role: 'assistant', content: `You said: "${lastUser?.content ?? ''}"` },
    }
  },
}

const agent = new Agent({ model: echoModel })
```

Two optional extensions:

- **Streaming.** Implement `stream(request, options?): AsyncIterable<StreamEvent>` (the `StreamModel` interface) to enable `agent.runStream`. Detection is structural — the agent checks for the presence of a `stream` function (`isStreamModel`); calling `runStream` on a generate-only model fails with code `'streaming_unsupported'`. See [streaming.md](streaming.md).
- **Capabilities.** Implement `capabilities(): Iterable<ModelCapability>` (the `ModelCapabilitiesProvider` interface) to declare protocol-level support such as `'tools'` or `'streaming'`. If declared, the agent asserts requirements before each run — `'tools'` when tools are registered, `'mcp_server_metadata'` when MCP server metadata is attached, `'streaming'` for `runStream` — and throws `CapabilityMismatchError` (code `'capability_mismatch'`) on a mismatch. Models that declare nothing skip the prechecks; note the standalone selection helpers (`modelSatisfiesCapabilities`, `selectModelByCapabilities`) are stricter and never match undeclared models — see [models.md](models.md). The built-in adapters declare their capabilities.

For scripted multi-step models (fixed tool-call sequences, golden transcripts), use `createScriptedModel` from the eval toolkit instead of hand-rolling one — see [evals.md](evals.md).

## Run the quickstart

A runnable version of this guide lives at [`examples/quickstart.ts`](../examples/quickstart.ts):

```
node --experimental-strip-types examples/quickstart.ts
```

(The flag runs `.ts` sources directly on Node 22.6+; the SDK itself only needs Node 18.17 — on older Node, compile first or use a TypeScript runner.) Without `ANTHROPIC_API_KEY` set, the example runs the custom-model part and exits 0; with the key set, it also performs one real Anthropic Messages call.

## Caveats

- **One run at a time.** Runs on a single agent queue FIFO. Reusing the exact same `AbortSignal` object for a second run while the first is still active is rejected immediately with code `'run_active'`.
- **Failed runs do not roll back context.** The user message is appended before the model call, and completed tool rounds stay in history even when a later round fails. If you need to retry from a clean state, take `agent.snapshot()` before the run and `restore` it on failure.
- **The default approval policy approves everything.** `allowAllApproval` exists for compatibility; install an explicit policy before exposing tools to real users — see [approvals.md](approvals.md).
- **Keep API keys out of Electron renderers.** Construct models and run agents in the main process; ship UI events over IPC. If you must run in a renderer against a local proxy, inject a custom `fetch` via the model config. See [electron.md](electron.md).
- **Output limits differ by adapter.** Only the Anthropic adapter applies a `maxTokens` default (4096); the OpenAI adapters send no limit unless you set one, so the provider default applies.

## Next steps

1. Register tools with schemas and risk labels — [tools.md](tools.md).
2. Pick or configure a provider adapter in depth, or wrap one with retries and budgets — [models.md](models.md), [reliability.md](reliability.md).
3. Stream responses with `runStream` — [streaming.md](streaming.md).
4. Install an explicit approval policy before shipping tools — [approvals.md](approvals.md).
5. Persist conversations across restarts — [sessions.md](sessions.md).
6. Bridge MCP servers into tools — [mcp.md](mcp.md).
7. Attach observers and hooks for telemetry — [observability.md](observability.md).
8. Test agents without a provider — [evals.md](evals.md).
9. Coming from the Go SDK? Deliberate API differences are listed in [go-differences.md](go-differences.md).
