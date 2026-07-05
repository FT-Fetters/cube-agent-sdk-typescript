# @cubence/cube-agent-sdk

TypeScript agent SDK for Node.js and Electron — a ground-up redesign of [cube-agent-sdk](https://github.com/FT-Fetters/cube-agent-sdk) (Go) for the JavaScript ecosystem.

Build production agents with tools, streaming, approvals, sessions, MCP, and observability over Anthropic and OpenAI models. **Zero runtime dependencies.**

- **Environment-agnostic core** — built on `fetch`, `ReadableStream`, and `AbortSignal`. No `node:` imports, so the main entry bundles cleanly for Electron renderers.
- **Node extras behind `/node`** — stdio MCP transport, file-backed session store, and filesystem loaders live in `@cubence/cube-agent-sdk/node`.
- **Typed errors, sanitized telemetry** — stable error codes instead of string matching; observers receive correlation IDs, timings, and hashes, never prompts, tool arguments, or credentials.
- **Go-interoperable** — session snapshots and telemetry hashes are wire-compatible with the Go SDK.

```
npm install @cubence/cube-agent-sdk
```

Requires Node.js >= 18.17 (or any Electron with Node 18+).

## Quick start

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

Any object implementing `Model` (a `generate` method, optionally `stream`) works as a model — the built-in adapters are conveniences, not requirements.

## Streaming

`runStream` returns an async iterable of discriminated-union events plus a `finalMessage()` helper:

```ts
const stream = agent.runStream('Write a short summary.')

for await (const event of stream) {
  switch (event.type) {
    case 'delta':           process.stdout.write(event.delta); break
    case 'thinking_delta':  /* provider reasoning text, never persisted */ break
    case 'tool_call_start': console.log('tool starting:', event.toolCall.name); break
    case 'done':            console.log('\nusage:', event.usage); break
    case 'error':           throw event.error
  }
}
```

Breaking out of the loop (or calling `stream.abort()`) cancels the provider stream and discards undelivered text — the final assistant message is committed to history only after the `done` event is delivered to you.

## Tools

Tools are plain objects. `defineTool` gives you typed arguments; the SDK validates arguments against the schema, runs approval, enforces safety limits, executes, and feeds results back to the model:

```ts
import { defineTool } from '@cubence/cube-agent-sdk'

const lookup = defineTool<{ account_id: string }>({
  name: 'lookup_account',
  description: 'Read account status',
  risk: 'read', // 'read' | 'write' | 'destructive' | 'unspecified'
  parameters: {
    type: 'object',
    required: ['account_id'],
    properties: {
      account_id: { type: 'string', description: 'Application account identifier' },
    },
  },
  safety: {
    timeoutMs: 2_000,
    maxConcurrency: 8,
    maxResultBytes: 4_096,
  },
  execute: async args => `account ${args.account_id} is active`,
})

const agent = new Agent({ model, tools: [lookup] })
```

Validation failures, timeouts, and runtime tool errors are fed back to the model as a tool message (`Tool call failed: … Fix the arguments or choose another approach.`) so it can self-correct. Only **approval denials** and **hook rejections** abort the run.

Wrap third-party tools (e.g. from MCP) with safety limits instead of rewriting them:

```ts
import { withToolSafety } from '@cubence/cube-agent-sdk'

const guarded = withToolSafety(mcpTool, {
  risk: 'read',
  timeoutMs: 2_000,
  maxResultBytes: 8_192,
  scopes: [{ kind: 'mcp_server', value: 'filesystem-readonly' }],
})
```

## Approvals

Every tool call passes an `ApprovalPolicy`. Policies are async functions — perfect for routing to a human in an Electron renderer:

```ts
import { allowRisksApproval, allowToolsApproval, requireAllApprovals } from '@cubence/cube-agent-sdk'

// Deny-by-default composition
const policy = requireAllApprovals(
  allowToolsApproval('lookup_account'),
  allowRisksApproval('read'),
)

// Or a human-in-the-loop policy (Electron main process)
const humanPolicy = async request => {
  const approved = await askRendererForApproval({
    tool: request.call.name,
    risk: request.risk,
  })
  return { approved, reason: approved ? 'user approved' : 'user rejected' }
}

const agent = new Agent({ model, tools: [lookup], approvalPolicy: policy })
```

A denial rejects the run with a structured error: `AgentError.is(err, 'approval_denied')`.

## Sessions

An agent owns one conversation timeline. Snapshot it, persist it, restore it, or fork it:

```ts
import { MemorySessionStore, createSessionRecord, snapshotToJSON } from '@cubence/cube-agent-sdk'

const snapshot = agent.snapshot()               // deep-copied, JSON-safe
const branch = agent.fork('what-if')            // isolated copy

const store = new MemorySessionStore()          // or FileSessionStore from /node
const saved = await store.saveSession(createSessionRecord('session-123', snapshot))

const next = new Agent({ model })
next.restore((await store.loadSession('session-123')).snapshot)
```

`SessionStore` is a small interface — implement it for Redis, Postgres, SQLite, or anything else. Stores use optimistic versioning (`session_version_mismatch` on conflict) and an append-only `SessionEventLog` for lifecycle records.

Snapshots read the Go SDK's v1 wire format and write v2; pass `snapshotToJSON(snapshot, { target: 1 })` to emit a snapshot the Go SDK can restore.

## MCP

Bridge MCP servers into agent tools. HTTP and SSE transports are environment-agnostic; stdio needs the `/node` entry:

```ts
import { startMCPClient } from '@cubence/cube-agent-sdk/node'

const client = await startMCPClient({
  name: 'filesystem',
  transport: 'stdio', // or 'http' | 'sse' (also available from the core entry)
  command: 'mcp-filesystem',
  args: ['--root', '.'],
})

const tools = (await client.tools()).map(tool => withToolSafety(tool, { risk: 'read', timeoutMs: 2_000 }))
const agent = new Agent({ model, tools, approvalPolicy: allowRisksApproval('read') })
// … later
await client.close()
```

Clients handshake (`initialize`), paginate `tools/list`, keep the raw MCP JSON Schema on descriptors, and never retry `tools/call` (side-effect safety). Transient failures on startup/list/health get a short retry window.

## Observability

Two extension points with a hard privacy boundary:

- **Hooks** see full event payloads (message, tool call, result, error) and can veto by throwing.
- **Observers** receive sanitized `Observation` values — IDs, durations, token counts, hashes, categories — and can never affect the run.

```ts
import { loggerObserver, metricsObserver, multiObserver, samplingObserver } from '@cubence/cube-agent-sdk'

const observer = samplingObserver({
  child: multiObserver(
    loggerObserver(),                       // structured console/logger records, stable `agent.*` keys
    metricsObserver({ sink: myMetricSink }) // counters + durations with low-cardinality labels
  ),
  ratio: 0.1,
  alwaysSampleFailures: true,
})

const agent = new Agent({
  model,
  observer,
  hooks: [
    async event => {
      if (event.type === 'before_tool' && event.toolRisk === 'destructive') {
        throw new Error('destructive tools require a separate workflow')
      }
    },
  ],
})
```

Every run has a run ID; every event a request ID with parent chaining (tool events → their model round; round N+1 → round N), so a full run is reconstructable from telemetry alone. Attach W3C-style trace context per run: `agent.run(input, { traceContext: { traceId, spanId } })`.

## Reliability

Wrap any model with retry, backoff, timeouts, rate limiting, circuit breaking, and budgets:

```ts
import { createReliableModel } from '@cubence/cube-agent-sdk'

const reliable = createReliableModel(model, {
  maxAttempts: 3,
  perAttemptTimeoutMs: 15_000,
  totalTimeoutMs: 45_000,
  rateLimit: { limit: 60, intervalMs: 60_000 },
  circuitBreaker: { failureThreshold: 5, resetMs: 60_000 },
  tokenBudget: 200_000,
  onEvent: event => console.log(event.type, event.attempt),
})
```

Retries are conservative: timeouts, 408/429, and 5xx only — never auth failures, bad requests, or anything after a stream has started.

## Compaction, skills, subagents

```ts
const agent = new Agent({
  model,
  // Compact history when it grows past 80% of maxTokens; keep the last 4 messages.
  compact: { maxTokens: 200_000, threshold: 0.8, keepLast: 4 },
  compactor: modelCompactor({ model: cheapModel }), // or the default summaryCompactor
  // Reusable instruction bundles, activated explicitly, by trigger phrase, or inline (+review).
  skills: [{ name: 'review', instructions: 'Inspect changes for bugs and missing tests.', triggerPhrases: ['review'] }],
})

// Isolated child agents with capability inheritance
const worker = agent.spawnSubagent({
  systemPrompt: 'You are a focused implementation worker.',
  inheritTools: ['lookup_account'],
})
const result = await agent.sendMessageToSubagent(worker.id, 'Check the flagged account.')
```

## Testing your agents

Scripted models and a transcript recorder make agent behavior testable without a provider:

```ts
import { EvalRecorder, assertToolCalled, createScriptedModel } from '@cubence/cube-agent-sdk'

const model = createScriptedModel([
  { response: { toolCalls: [{ id: '1', name: 'lookup_account', arguments: { account_id: 'a1' } }] } },
  { response: { message: { content: 'done' } } },
])

const recorder = new EvalRecorder()
const agent = new Agent({ model: recorder.wrapModel(model), tools: [lookup], observer: recorder.observer, hooks: [recorder.hook] })
await agent.run('check a1')

const transcript = recorder.transcript()
assertToolCalled(transcript, 'lookup_account')
```

`stableJson(transcript)` produces byte-stable golden files.

## Electron guidance

- **Keep API keys in the main process.** Provider calls from a renderer expose keys and hit CORS. Run agents in main; ship UI events over IPC.
- **Branch on errors in main, ship fields over IPC — not instances.** `AgentError` instances do not survive structured clone (the renderer gets a bare `Error`; `code`/`category` are dropped). Check with `AgentError.is(err, code)` in the process that caught the error, then send the fields you need (`code`, `category`, `providerDiagnostics`, …) — all clone-safe values. Observations are plain objects and cross IPC intact.
- Async approval policies are the natural human-in-the-loop bridge: policy in main awaits a renderer dialog.
- If you must run in a renderer (e.g. against a local proxy), the core entry has no Node dependencies; inject a custom `fetch` via the model config to route through your bridge.

## Error handling

```ts
import { AgentError } from '@cubence/cube-agent-sdk'

try {
  await agent.run(input)
} catch (err) {
  if (AgentError.is(err, 'approval_denied')) { /* expected policy outcome */ }
  const info = AgentError.from(err)
  console.log(info?.category, info?.code, info?.providerDiagnostics?.httpStatus)
}
```

Categories (`model`, `tool`, `approval`, `mcp`, `session`, …) and codes (`approval_denied`, `max_tool_rounds_exceeded`, `reliable_circuit_open`, …) are stable API. Provider failures carry sanitized diagnostics (status, host, request ID, rate-limit hints) — never response bodies or keys.

## Documentation

Guides live in [`docs/`](docs/): getting started, tools, models, streaming, sessions, approvals, MCP, observability, reliability, compaction, skills, subagents, evals, errors, and Electron integration. Runnable examples live in [`examples/`](examples/).

## Relationship to the Go SDK

This SDK preserves the Go SDK's capabilities and behavioral contracts (run-loop semantics, sanitization guarantees, session compatibility, telemetry hash formats) while adopting TypeScript idioms: async iterables instead of channels, `AbortSignal` instead of `context.Context`, options objects instead of functional options, and a typed error class instead of sentinel errors. Deliberate deviations are documented in [`docs/go-differences.md`](docs/go-differences.md).

## License

MIT
