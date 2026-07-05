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

### `createScriptedStreamModel(steps)`

Returns a `StreamModel` whose `stream` consumes one `ScriptedStreamStep` per call:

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
- `generate` is **not** scripted — it always rejects, telling you to use `createScriptedModel`. Script generate and stream behavior with two separate models.
- Unlike `ScriptedModel`, the stream model does not expose a `requests` array.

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

- `wrapModel` preserves the model's shape: wrapping a `StreamModel` returns a `StreamModel`, wrapping a plain `Model` returns a plain `Model`, and declared capabilities (`capabilities()`) are forwarded. For streams, the exchange is recorded when the `done` or `error` event flows through (or the stream throws); a stream abandoned before either records the request summary with neither response nor error.
- `recordOutcome({ message?, error? })` replaces any previously recorded outcome. Errors are stored as strings: the error's message joined with its `cause`-chain messages (`AgentError` messages are structural, so the chain is what keeps transcripts informative); non-`Error` values go through `String(value)`.
- `transcript()` returns a deep-copied snapshot — safe to mutate, safe to call at any point.
- `reset()` clears observations, events, model exchanges, and outcome so one recorder can record another run. A recorder has no notion of run boundaries: two concurrent runs feeding one recorder interleave in a single transcript, so use one recorder per run (or `reset()` between sequential runs).

## The `RunTranscript` shape

```ts
interface RunTranscript {
  schemaVersion: number                    // EVAL_TRANSCRIPT_SCHEMA_VERSION === 1
  modelExchanges: TranscriptModelExchange[]
  toolCalls: TranscriptToolCall[]
  observations: Observation[]              // emission order, timing fields stripped
  outcome: TranscriptOutcome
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

There is no `assertFinalError` helper: assert on `transcript.outcome.error` directly (it is a plain string), and pair it with an `assertObservation` predicate on `failed` / `errorCategory` so tests cover both user-visible behavior and telemetry.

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
- The stream recorder summarizes what the *model* emitted, not what the consumer saw: breaking out of `agent.runStream` early can leave an exchange with no response recorded.
- The transcript schema is versioned (`schemaVersion: 1`, exported as `EVAL_TRANSCRIPT_SCHEMA_VERSION`); regenerate golden files when it changes.
- Unlike the Go SDK, TS transcripts never include tool arguments or result content, and there are no `ReplayRunTranscript`/`ReplaySessionEvents` helpers — replay session event logs via the [sessions](sessions.md) store APIs and assert with your test runner. See [go-differences.md](go-differences.md).

A complete runnable walkthrough — tool-using run, denial run, determinism proof, and a scripted stream — lives in [`examples/evals.ts`](../examples/evals.ts).
