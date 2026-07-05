# Evals

The eval module makes agent behavior testable without a live provider: scripted models play deterministic model turns, an `EvalRecorder` captures a sanitized `RunTranscript` of everything the agent did, `stableJson` serializes transcripts byte-stably for golden files, and `assert*` helpers turn transcripts into test assertions. Everything is exported from the core entry (`@cubence/cube-agent-sdk`), has zero dependencies, and works in any test runner — the helpers throw plain `Error`s, so vitest, jest, or `node:test` all report them natively.

```ts
import {
  EvalRecorder,
  assertFinalMessage,
  assertToolCalled,
  createScriptedModel,
  stableJson,
} from '@cubence/cube-agent-sdk'
```

## Scripted models

### `createScriptedModel(steps)`

Returns a `Model` that consumes one step per `generate` call, in order. Each `ScriptedModelStep` is either a response or an error:

```ts
import { createScriptedModel } from '@cubence/cube-agent-sdk'

const model = createScriptedModel([
  // Round 1: the model asks for a tool.
  { response: { toolCalls: [{ id: 'call-1', name: 'search_orders', arguments: { customer_id: 'c-42' } }] } },
  // Round 2: the model answers.
  {
    response: {
      message: { content: 'Customer c-42 has 2 open orders.' },
      usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
    },
  },
  // Round 3 (if reached): the model fails with exactly this value.
  { error: new Error('provider unavailable') },
])
```

The `response` accepts either a full `ModelResponse` or the shorthand `{ message?: Partial<Message>; toolCalls?: ToolCall[]; usage?: TokenUsage }`. Shorthand defaults fill in `role: 'assistant'` and `content: ''`, so a tool-call-only turn is just `{ response: { toolCalls: [...] } }`, and an empty step (`{}`) becomes an empty assistant message. An `error` step (any non-null value) makes `generate` reject with **exactly** that value — identity is preserved, so `AgentError` instances keep their category and code.

Copy semantics are strict in both directions:

- Responses are deep-copied at **construction** time (mutating the objects you passed in later has no effect) and each call returns a fresh deep copy.
- Every incoming request is deep-copied into the model's **`requests`** array *before* the exhaustion check, so even the request that exhausted the script is recorded. Use it to assert on what the agent actually sent:

```ts
await agent.run('How many open orders does customer c-42 have?')

model.requests.length            // 2 — one per model round
model.requests[0]?.systemPrompt  // the assembled system prompt
model.requests[1]?.messages      // includes the tool result message from round 1
```

When the script runs out, `generate` rejects with `Error('scripted model exhausted at request N')` — a scripted model never invents a response. Inside an agent run, exhaustion surfaces as a model failure that rejects the run. If the call's `AbortSignal` is already aborted, `generate` rejects with the signal's reason without recording the request.

The returned type is `ScriptedModel` (`Model & { requests: ModelRequest[] }`).

### `createScriptedStreamModel(steps, options?)`

Returns a `ScriptedStreamModel` (`StreamModel & { streamRequests: ModelRequest[] }`) whose `stream` consumes one `ScriptedStreamStep` per call:

```ts
import { createScriptedStreamModel } from '@cubence/cube-agent-sdk'

const model = createScriptedStreamModel([
  {
    events: [
      { type: 'delta', delta: 'All ' },
      { type: 'delta', delta: 'clear.' },
      { type: 'done', message: { role: 'assistant', content: 'All clear.' } },
    ],
  },
  // A mid-stream failure: emit some events, then an error event.
  {
    events: [
      { type: 'delta', delta: 'partial' },
      { type: 'error', error: new Error('stream failed') },
    ],
  },
  // A startup failure: the stream throws before yielding anything.
  { error: new Error('connection refused') },
])
```

Behavior mirrors the generate variant:

- Events are deep-copied at construction and yielded as copies — except `error` events, whose `error` value keeps its identity.
- Exhaustion (`scripted stream model exhausted at request N`) and `error` steps **throw at stream startup**; to script a mid-stream failure, put an `{ type: 'error', ... }` event in `events` instead.
- An already-aborted signal throws at startup; a signal that aborts mid-stream ends the iteration silently.
- Every stream request is deep-copied into `streamRequests` before the exhaustion check (mirroring `ScriptedModel.requests`).
- `generate` rejects by default; pass `options.generateSteps` (an array of `ScriptedModelStep`) to script generate calls from the same model — useful for agents that mix streaming and non-streaming rounds.

## Recording a run with `EvalRecorder`

`EvalRecorder` captures one run through three attachment points — install all three to get a complete transcript:

| Attachment | Where | What it captures |
| --- | --- | --- |
| `recorder.observer` | `AgentOptions.observer` (or inside `multiObserver`) | Sanitized `Observation`s in emission order |
| `recorder.hook` | `AgentOptions.hooks` | Approval decisions and tool call outcomes (sanitized immediately; never throws, so it never vetoes anything) |
| `recorder.wrapModel(model)` | Wrap the model you pass to the agent | One request/response (or error) summary per model round, for both `generate` and `stream` |

After the run, call `recordOutcome` yourself — the recorder cannot know whether `agent.run` resolved or rejected — then read the transcript:

```ts
import { Agent, EvalRecorder, createScriptedModel, defineTool } from '@cubence/cube-agent-sdk'

const recorder = new EvalRecorder()
const agent = new Agent({
  id: 'support-eval',                    // fixed ID → deterministic correlation IDs
  model: recorder.wrapModel(model),
  systemPrompt: 'You are a terse support agent.',
  tools: [searchOrders],
  observer: recorder.observer,
  hooks: [recorder.hook],
})

try {
  const message = await agent.run('How many open orders does customer c-42 have?')
  recorder.recordOutcome({ message })
} catch (error) {
  recorder.recordOutcome({ error })      // stored as a string (message + cause chain)
}

const transcript = recorder.transcript() // deep-copied snapshot
```

Notes on the recorder API:

- `wrapModel` preserves the model's shape: wrapping a `StreamModel` returns a `StreamModel`, wrapping a plain `Model` returns a plain `Model`, and declared capabilities (`capabilities()`, plus `capabilityMetadata()` when present) are forwarded. For streams, the summarized exchange is recorded when the `done` or `error` event flows through (or the stream throws); a stream abandoned before either records the request summary with neither response nor error. Each streamed round is *also* recorded per-event under `streamExchanges` — an abandoned stream keeps the events seen so far.
- `recordInput(input)` appends a run input string to the transcript's `inputs`; `recordRun(input, { message?, error? })` is `recordInput` + `recordOutcome` + `transcript()` in one call.
- `recordOutcome({ message?, error? })` replaces any previously recorded outcome. Errors are stored as strings: the error's message joined with its `cause`-chain messages (`AgentError` messages are structural, so the chain is what keeps transcripts informative); non-`Error` values go through `String(value)`.
- `transcript()` returns a deep-copied snapshot — safe to mutate, safe to call at any point.
- `reset()` clears observations, events, model exchanges, stream exchanges, inputs, and outcome so one recorder can record another run. A recorder has no notion of run boundaries: two concurrent runs feeding one recorder interleave in a single transcript, so use one recorder per run (or `reset()` between sequential runs).

## The `RunTranscript` shape

```ts
interface RunTranscript {
  schemaVersion: number                    // EVAL_TRANSCRIPT_SCHEMA_VERSION === 1
  modelExchanges: TranscriptModelExchange[]
  toolCalls: TranscriptToolCall[]
  observations: Observation[]              // emission order, timing fields stripped
  outcome: TranscriptOutcome
  inputs?: string[]                        // recordInput/recordRun; omitted when empty
  streamExchanges?: TranscriptStreamExchange[] // per-event stream records; omitted when empty
  sessionEvents?: TranscriptSessionEvent[] // replaySessionEvents; omitted when empty
}

interface TranscriptStreamExchange {
  request: { systemPrompt: string; messageCount: number; toolNames: string[] }
  events: TranscriptStreamEvent[]          // sanitized per-event records
  error?: string                           // set when the stream threw
}

interface TranscriptStreamEvent {
  type: string                             // unknown forwarded types recorded by type alone
  delta?: string                           // delta / thinking_delta events
  toolCall?: StreamToolCallInfo            // tool_call_start / tool_call_done (never arguments)
  messageContent?: string                  // done events
  toolCallNames?: string[]
  usage?: TokenUsage
  finish?: StreamFinishMetadata
  error?: string                           // in-band error events, as a string
}

interface TranscriptSessionEvent {
  id: string                               // defaulted to `<sessionId>:<sequence>`
  sessionId: string
  sequence: number
  type: SessionEventType
  runId?: string
  metadata?: Record<string, string>        // timestamps are dropped for determinism
}

interface TranscriptModelExchange {
  request: { systemPrompt: string; messageCount: number; toolNames: string[] }
  response?: { content: string; toolCallNames: string[]; usage?: TokenUsage }
  error?: string
}

interface TranscriptToolCall {
  name: string
  callId: string
  approved?: boolean                       // from the approval decision, when one ran
  approvalReason?: string
  resultContentBytes?: number              // UTF-8 byte length of the tool result
  errorCategory?: ErrorCategory            // e.g. 'approval' for a denied call
  error?: string
}

interface TranscriptOutcome {
  finalMessageContent?: string
  error?: string
}
```

Transcripts are deliberately sanitized so they can be committed as fixtures:

- **Never present:** tool arguments, tool result content, conversation message bodies, raw error objects, or metadata values. (The test suite asserts a serialized transcript contains neither the argument values nor the string `"arguments"`.)
- **Present:** the system prompt, model response content, the final message content, tool names/call IDs, approval outcomes and reasons, result byte counts, error *strings*, token usage, and sanitized `Observation`s (see [observability](observability.md)) with the nondeterministic `durationMs`, `toolTiming`, and `streamTelemetry` fields stripped.

Treat golden files like fixtures that may contain prompt and response text — the sanitization protects tool arguments and results, not your scripted content.

A `toolCalls` entry exists for every tool call that completed its lifecycle, including denied ones: a denial appears with `approved: false`, `errorCategory: 'approval'`, and an `error` string, while the run itself rejects with `AgentError` code `approval_denied`.

## Assertion helpers

All helpers take a `RunTranscript`, throw a descriptive `Error` on mismatch (including what *was* recorded), and return `void` on success.

### `assertToolCalled(transcript, name, times?)`

Without `times`: at least one call of the named tool. With `times`: exactly that many.

```ts
assertToolCalled(transcript, 'search_orders')     // >= 1 call
assertToolCalled(transcript, 'search_orders', 2)  // exactly 2 calls
// Error: expected tool "refund" to be called at least once; recorded tool calls: [search_orders, search_orders]
```

### `assertApprovalDenied(transcript, toolName?)`

Passes if any recorded tool call has `approved: false` — optionally restricted to one tool.

```ts
assertApprovalDenied(transcript)                  // some call was denied
assertApprovalDenied(transcript, 'delete_order')  // that specific tool was denied
```

### `assertObservation(transcript, typeOrPredicate)`

Passes if any recorded observation has the given event type, or satisfies the predicate. Use a predicate to assert on sanitized fields like `tokenUsage`, `approved`, `failed`, or `errorCategory`.

```ts
assertObservation(transcript, 'after_tool')
assertObservation(transcript, o => o.type === 'after_model' && o.tokenUsage?.totalTokens === 20)
assertObservation(transcript, o => o.type === 'after_model' && o.failed)          // model failure
assertObservation(transcript, o => o.type === 'after_approval' && o.approved === false)
```

### `assertFinalMessage(transcript, matcher)`

Asserts the outcome has a final message matching a string (exact equality), a `RegExp`, or a predicate. If the run ended in an error instead, the failure message includes the recorded error.

```ts
assertFinalMessage(transcript, 'Customer c-42 has 2 open orders.')
assertFinalMessage(transcript, /open orders/)
assertFinalMessage(transcript, content => content.startsWith('Customer'))
```

### `assertEventOrder(transcript, types)`

Asserts the event types appear **as a subsequence** of the observed event types — other events may occur in between, but the listed ones must appear in this relative order.

```ts
assertEventOrder(transcript, [
  'before_model', 'after_model',   // round 1
  'before_approval', 'after_approval',
  'before_tool', 'after_tool',
  'before_model', 'after_model',   // round 2
])
```

### `assertFinalError(transcript, matcher)`

Asserts the outcome has a run error matching a string, `RegExp`, or predicate. **A string matcher is a substring match** — run error strings are joined cause chains, so exact matching would be brittle. (This deliberately differs from `assertFinalMessage`, whose string matcher is exact.) If the run produced a final message instead, the failure message quotes it. Pair it with an `assertObservation` predicate on `failed` / `errorCategory` when a test should cover telemetry too.

```ts
assertFinalError(transcript, 'approval denied')      // substring
assertFinalError(transcript, /rate.?limited/)
assertFinalError(transcript, text => text.includes('boom'))
```

### `assertSessionEventOrder(transcript, types)`

Asserts the session event types appear **as a subsequence** of `transcript.sessionEvents` — the session-log counterpart of `assertEventOrder`. Build the transcript with `replaySessionEvents` (below).

```ts
assertSessionEventOrder(transcript, ['run.started', 'snapshot.saved', 'run.completed'])
```

## Replaying saved transcripts and session logs

### `replayRunTranscript(data)`

Parses a saved transcript (`string` or `Uint8Array`, as produced by `stableJson(recorder.transcript())`) back into a `RunTranscript`, so committed golden files can be asserted on directly without re-running the agent. A missing `schemaVersion` defaults to `1`; any other version throws `unsupported eval transcript schema version N`. Top-level collections omitted by `stableJson`'s empty-value dropping are restored as `[]`. Only this SDK's transcript format is accepted — Go SDK transcript files are not compatible (see [go-differences.md](go-differences.md)). Validation is deliberately shallow, mirroring lenient JSON decoding: a hand-crafted document with wrong field types surfaces as assertion failures downstream, not parse errors.

```ts
import { readFile } from 'node:fs/promises'

const replayed = replayRunTranscript(await readFile('golden/refund-run.json'))
assertToolCalled(replayed, 'refund', 1)
assertFinalMessage(replayed, /refund issued/)
```

### `replaySessionEvents(events)`

Builds a transcript from `SessionEvent` records (e.g. `await log.listSessionEvents(sessionId)`) for session-level assertions with `assertSessionEventOrder`. Events must be in replay order — positive, strictly increasing `sequence` values — or it throws `session events are not in replay order at sequence N`. Missing ids default to `<sessionId>:<sequence>`; timestamps are dropped so the result is deterministic.

```ts
const transcript = replaySessionEvents(await store.listSessionEvents('support-thread'))
assertSessionEventOrder(transcript, ['run.started', 'run.completed'])
```

## Golden files with `stableJson`

`stableJson(value)` produces deterministic JSON for byte-for-byte golden comparisons:

- object keys sorted; two-space indentation; exactly one trailing newline
- empty object values omitted — `undefined`, `null`, `''`, `[]`, `{}` — while `0` and `false` are **kept**
- array elements keep their positions (a dropped element becomes `null` rather than shifting its neighbors)
- non-finite numbers and non-JSON values are dropped

```ts
stableJson({ b: 1, a: 'two' })   // '{\n  "a": "two",\n  "b": 1\n}\n'
stableJson({ empty: '', zero: 0 }) // '{\n  "zero": 0\n}\n'
```

Transcripts are designed to make `stableJson(recorder.transcript())` identical across identical runs, but the correlation IDs inside observations (`agentId`, `runId`, `requestId`) only repeat if you follow this checklist:

1. **Fix the agent `id`.** Without one, agents get process-global sequential IDs (`agent-1`, `agent-2`, …), so the transcript would depend on how many agents the test process created first.
2. **Create a fresh `Agent` (and scripted model) per recorded run.** Run IDs default to `<agent-id>-run-<n>` and request IDs to `<agent-id>-request-<n>`, with both counters scoped to the agent instance — a fresh agent restarts them at 1.
3. Don't pass a random `runId` per run or install a `requestIdGenerator` that injects randomness or timestamps.
4. Timing fields (`durationMs`, `toolTiming`, `streamTelemetry`) are already stripped by `transcript()` — you don't need to filter anything yourself.

## Deterministic tests in vitest and jest

The helpers are framework-agnostic. A typical vitest suite:

```ts
import { describe, expect, it } from 'vitest'
import {
  Agent, EvalRecorder, assertEventOrder, assertFinalMessage, assertToolCalled,
  createScriptedModel, stableJson,
} from '@cubence/cube-agent-sdk'
import type { RunTranscript } from '@cubence/cube-agent-sdk'

async function recordRun(): Promise<RunTranscript> {
  const recorder = new EvalRecorder()
  const model = createScriptedModel([
    { response: { toolCalls: [{ id: 'call-1', name: 'search_orders', arguments: { customer_id: 'c-42' } }] } },
    { response: { message: { content: 'Customer c-42 has 2 open orders.' } } },
  ])
  const agent = new Agent({
    id: 'support-eval',
    model: recorder.wrapModel(model),
    tools: [searchOrders],
    observer: recorder.observer,
    hooks: [recorder.hook],
  })
  recorder.recordOutcome({ message: await agent.run('orders for c-42?') })
  return recorder.transcript()
}

describe('support agent', () => {
  it('answers via the orders tool', async () => {
    const transcript = await recordRun()
    assertToolCalled(transcript, 'search_orders', 1)
    assertFinalMessage(transcript, /2 open orders/)
    assertEventOrder(transcript, ['before_model', 'after_tool', 'after_model'])
  })

  it('matches the golden transcript', async () => {
    const transcript = await recordRun()
    // Vitest writes the file on first run and diffs on later runs;
    // update with `vitest -u`.
    await expect(stableJson(transcript)).toMatchFileSnapshot('__golden__/support-run.json')
  })
})
```

In jest (which has no file-snapshot matcher), compare against a committed golden file and regenerate behind an environment flag:

```ts
import { readFileSync, writeFileSync } from 'node:fs'

it('matches the golden transcript', async () => {
  const actual = stableJson(await recordRun())
  const goldenPath = new URL('./__golden__/support-run.json', import.meta.url)
  if (process.env.UPDATE_GOLDEN) writeFileSync(goldenPath, actual)
  expect(actual).toBe(readFileSync(goldenPath, 'utf8'))
})
```

Failure paths script the same way — an `error` step for model failures, a denying policy for approval outcomes — and `recordOutcome({ error })` captures the rejection:

```ts
it('records a model failure', async () => {
  const recorder = new EvalRecorder()
  const agent = new Agent({
    id: 'failure-eval',
    model: recorder.wrapModel(createScriptedModel([{ error: new Error('boom') }])),
    observer: recorder.observer,
    hooks: [recorder.hook],
  })
  const error = await agent.run('hello').then(
    () => { throw new Error('expected the run to reject') },
    cause => cause,
  )
  recorder.recordOutcome({ error })
  const transcript = recorder.transcript()
  expect(transcript.modelExchanges[0]?.error).toBe('boom')
  expect(transcript.outcome.error).toContain('boom')
})
```

## Caveats

- **One recorder, one run.** The recorder aggregates everything it sees; concurrent runs through a shared recorder produce an interleaved transcript. Use a fresh recorder per run, or `reset()` between sequential runs.
- **Install all three attachment points.** Without `wrapModel`, `modelExchanges` is empty; without `recorder.hook`, `toolCalls` is empty; without `recorder.observer`, `observations` is empty. Missing pieces don't error — they just record nothing.
- **`recordOutcome` is manual.** Forgetting it leaves `outcome` empty, and `assertFinalMessage` will fail with "expected a final message".
- Scripted steps are consumed **across runs**: one model instance handed to two runs continues from where the first run left off (this is occasionally useful — see `examples/approval-observer.ts` — but usually you want a fresh model per run).
- The recorder's hook never throws, so it never vetoes operations; keep veto logic in separate hooks.
- The stream recorder summarizes what the *model* emitted, not what the consumer saw: breaking out of `agent.runStream` early can leave an exchange with no response recorded (the per-event `streamExchanges` record keeps whatever events had flowed by then).
- The transcript schema is versioned (`schemaVersion: 1`, exported as `EVAL_TRANSCRIPT_SCHEMA_VERSION`); regenerate golden files when it changes. Golden files of *streamed* runs recorded before `streamExchanges` existed need one regeneration — non-stream golden files are byte-identical.
- Unlike the Go SDK, TS transcripts never include tool arguments or result content, and `replayRunTranscript` reads only TS-format transcripts. The full list of eval deviations lives in [go-differences.md](go-differences.md).

A complete runnable walkthrough — tool-using run, denial run, determinism proof, and a scripted stream — lives in [`examples/evals.ts`](../examples/evals.ts).
