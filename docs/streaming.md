# Streaming

`Agent.runStream` streams a run instead of resolving it in one piece: the returned handle is an async iterable of discriminated-union `StreamEvent`s, forwarded from the provider in real time, plus a `finalMessage()` helper and an `abort()` method. A stream produces **exactly one terminal event** — `done` or `error` — and the final assistant message is committed to the agent's history only after the `done` event has been delivered to you, so interrupted streams never persist partial text. Tool rounds run *inside* the stream: you see tool-call boundaries and the next round's deltas, but only one `done`, carrying the final answer.

## Consuming a stream

```ts
const stream = agent.runStream('Write a short summary.')

for await (const event of stream) {
  switch (event.type) {
    case 'delta':
      process.stdout.write(event.delta)
      break
    case 'thinking_delta':
      // provider reasoning text; caller-visible only, never persisted
      break
    case 'tool_call_start':
      console.log('tool starting:', event.toolCall.name)
      break
    case 'tool_call_done':
      console.log('tool call assembled:', event.toolCall.name)
      break
    case 'done':
      console.log('\nfinish:', event.finish?.reason, 'usage:', event.usage)
      break
    case 'error':
      throw event.error
  }
}
```

The handle's shape (`AgentStream`, from `src/agent.ts`):

```ts
type AgentStream = AsyncIterable<StreamEvent> & {
  /**
   * Resolves the final assistant message. Drains internally when nobody
   * iterates; a concurrent `for await` consumer still receives every event
   * (the drain buffers events for the iterator instead of stealing them).
   */
  finalMessage(): Promise<Message>
  /** Ends the stream silently and releases the run slot, even if iteration never resumes. */
  abort(): void
}
```

`runStream` accepts the same `RunOptions` as `run` (`signal`, `runId`, `skills`, `traceContext`, `streamObservations`). Nothing happens until you start iterating (or call `finalMessage()`): the run slot is acquired and the user message appended on the first pull.

## Event reference

`StreamEvent` (from `src/types.ts`) is a union of six variants:

| Event | Payload | Meaning |
| --- | --- | --- |
| `delta` | `delta: string` | Incremental assistant text. |
| `thinking_delta` | `delta: string` | Incremental provider reasoning text (Anthropic thinking, OpenAI Responses reasoning). Delivered in real time; **never** appended to the final message content or history. |
| `tool_call_start` | `toolCall: StreamToolCallInfo` | A streamed tool call began. Safe boundary metadata only. |
| `tool_call_done` | `toolCall: StreamToolCallInfo` | The provider adapter has seen enough fragments to reconstruct the call. |
| `done` | `message: Message`, `usage?: TokenUsage`, `finish?: { reason?: string }` | Terminal success: the final assistant message, provider token usage when reported, and the provider finish/stop reason when reported. |
| `error` | `error: unknown` | Terminal failure — usually an `AgentError` with sanitized provider diagnostics. |

`StreamToolCallInfo` is `{ id?, name?, index? }` — it deliberately **never includes tool arguments**, so boundary events are safe to forward to UIs and logs. Full arguments exist only on the assembled message inside the run loop (where hooks see them on `before_tool`/`after_tool` events).

**Forward compatibility:** the agent forwards unknown provider event types untouched. Consumers should ignore event types they don't recognize rather than treating them as errors.

Two adapter-level details worth knowing:

- If a provider's `done` message arrives with empty `content` but text deltas were streamed, the agent fills `message.content` with the assembled delta text.
- `thinking_delta` text is never persisted, but the provider's *reasoning metadata* (Anthropic thinking blocks with signatures, Responses reasoning items) may still be preserved on the done message's `metadata` so multi-round context replays correctly — see [models.md](models.md).

## One terminal event

From the consumer's perspective a stream yields at most one `done` **or** one `error`, never both, and nothing after it. The dividing line is whether the stream body got started:

- **Before the stream body runs**, failures are thrown from iteration (and from `finalMessage()`), not delivered as events: a model without a `stream` method throws `streaming_unsupported`; a `signal` that aborts while queued behind another run throws `run_acquire`; a capability precheck failure throws `capability_mismatch`. These prechecks run *before* the user message is appended, so a failed precheck leaves the context untouched.
- **Once streaming has begun** — including the provider rejecting the initial HTTP request — every failure is delivered as a single terminal `error` event: connect-time HTTP errors, mid-stream provider errors, malformed/truncated streams (a stream ending without a terminal marker becomes a `model_error` with `modelErrorSubcategory: 'decode_error'`), hook rejections, approval denials, and `max_tool_rounds_exceeded`.
- **A caller abort ends the stream silently** — no `error` event, no `done`. See below.

The `error` event's payload is (almost always) an `AgentError`; use `AgentError.from(event.error)` / `AgentError.is(event.error, code)` rather than `instanceof` if events cross process boundaries. After a terminal `error` event, `finalMessage()` rejects with the same error object.

## Commit-after-yield

The agent pushes the final assistant message into history only **after the `done` event has been yielded to you and your loop asks for the next event**. Consequences, all verified by the invariant tests:

- Draining the stream to completion (or awaiting `finalMessage()`) commits the message; the next run sees it in context.
- `break`-ing out of the loop **before** the `done` event — or calling `abort()`, or an external `signal` abort — discards all streamed text; only the user message remains in history.
- `break`-ing *at* the `done` event (inside the loop body that received it) also skips the commit: generator cleanup runs instead of the post-yield code, and a later `finalMessage()` call cannot recover it — the stream closed without committing, so it rejects with code `'aborted'`. If you want the message persisted, let the loop finish naturally. Treat "the loop completed" as the commit signal, not "I saw a `done` event".

This is deliberate: a consumer that stops listening never ends up with history it did not observe. If you need the text you already received from an interrupted stream, you kept the deltas — append your own message with `agent.appendMessage(...)` if that is the behavior you want.

Note the asymmetry for tool rounds: the *intermediate* assistant message carrying tool calls is committed as soon as its round completes (together with the tool result messages), because the following rounds depend on it. Commit-after-yield applies to the final answer.

## Drain, break, or abort — never abandon

The agent serializes runs: `runStream` holds the agent's run slot **for the entire lifetime of the stream**. A stream you neither drain, `break` out of, nor `abort()` keeps the slot forever and blocks every subsequent `run`/`runStream` on that agent.

Safe consumption patterns:

- **`for await … of`** — draining to the end, `break`, `return`, and thrown exceptions all release the provider stream and the run slot (the loop protocol calls the generator's cleanup).
- **`await stream.finalMessage()`** — drains internally; resolves the final message or rejects with the terminal/pre-stream error. Safe to combine with a concurrent `for await` loop: the drain buffers events for the iterator, so the loop still sees every event.
- **`stream.abort()`** — cancels the in-flight provider request immediately (the adapters pass the signal to `fetch`) and finalizes the stream's cleanup, releasing the run slot even if you never resume iteration. If you are mid-loop, the stream simply ends — silently, with no further events.
- **External cancellation** — pass `RunOptions.signal`; aborting it cancels the provider request the same way, but cleanup still runs through your loop's exit (use `abort()` if nothing is iterating).

The dangerous pattern is driving the iterator manually (`stream[Symbol.asyncIterator]()`, calling `.next()` a few times) and then walking away without calling `.return()` or `abort()`. Don't do that.

After an abort (either kind): no terminal event is emitted, nothing is committed, and `finalMessage()` rejects with `AgentError` code `'aborted'` (category `streaming`) since the stream ended before a final assistant message.

## Tool rounds inside a stream

When a streamed round ends in tool calls, the round's `done` event is an internal control point, **not** your final answer — the agent swallows it, executes the tools, and streams the next round:

1. The adapter emits `tool_call_start` / `tool_call_done` boundaries as fragments arrive; you can render "running lookup_account…" states from them (no arguments included).
2. The round's `done` (whose message carries `toolCalls`) is consumed internally. The assistant tool-call message and each tool result are committed to history — later rounds need them.
3. Every tool call runs through the same pipeline as non-streaming runs: schema validation, approval policy, hooks, safety limits (see [tools.md](tools.md) and [approvals.md](approvals.md)).
4. The next round begins streaming; you see its deltas.

Failure behavior matches `run`: model-correctable tool failures (unknown tool, invalid arguments, timeouts, runtime errors) become tool feedback messages and the loop continues — you never see them as stream events. Approval denials and hook rejections are terminal and arrive as the single `error` event (`approval_denied`, `hook_rejected`). Exceeding `maxToolRounds` yields an `error` event with code `max_tool_rounds_exceeded`.

So over a whole multi-round streamed run you observe: boundaries and deltas from every round, but exactly one `done` — the final one.

## `finalMessage()`

```ts
const message = await agent.runStream('Summarize the incident.').finalMessage()
```

- If the stream has not been consumed, it drains internally (events are processed but not delivered anywhere).
- Resolves a deep copy of the final assistant message once the stream completes with `done`.
- Rejects with the terminal error after an `error` event, or with the thrown pre-stream error (`streaming_unsupported`, `run_acquire`, `capability_mismatch`).
- Rejects with `AgentError('streaming', 'aborted', …)` when the stream ended without a final message — after `abort()`, an external signal abort, or an early `break`.

It is also safe to call *after* your own `for await` loop finished — it resolves immediately with the committed final message. Combining live rendering with a promise for the result is the intended pattern:

```ts
const stream = agent.runStream(input)
for await (const event of stream) {
  if (event.type === 'delta') ui.append(event.delta)
}
const final = await stream.finalMessage() // already resolved; no re-drain
```

## Stream telemetry and `streamObservations`

Streaming runs always attach sanitized `StreamTelemetry` to the `after_model` lifecycle event (hooks and observers): `timeToFirstTokenMs`, `deltaCount`, `byteCount` (assistant-text bytes), and `throughputBytesPerSecond`. Telemetry never contains streamed text, thinking text, or tool arguments. When the provider reports usage on `done`, the same counts appear as `tokenUsage`.

Set `streamObservations: true` on the run to additionally emit **observer-only** stream lifecycle observations — they never reach hooks and are off by default:

```ts
const stream = agent.runStream(input, { streamObservations: true })
```

| Observation | When |
| --- | --- |
| `stream_start` | Stream round begins (after `before_model`). |
| `stream_first_delta` | The first text delta of a round arrives (per-delta observations stop here). |
| `stream_done` | A round's provider stream completed. |
| `stream_error` | A round failed; carries the error like other failed observations. |

Each carries the usual correlation fields (`runId`, `requestId`, `round`, parent chaining) plus `streamTelemetry`. See [observability.md](observability.md).

## Writing a streaming model

To make a custom model streamable, implement `stream(request, options)` returning an `AsyncIterable<StreamEvent>`:

- Yield `delta` / `thinking_delta` / boundary events as output arrives, and finish with exactly one terminal event: a `done` whose `message` contains the full assembled content (and `toolCalls` when the model requested tools), or a single `error` event.
- Connect-time failures (before any event) may `throw` instead; the agent converts the throw into the consumer's terminal `error` event.
- Honor `options.signal`: stop yielding promptly when aborted; ending the iterator silently after an abort is correct (the agent treats abort as a silent end, not an error).
- Ending the stream without a terminal event is a contract violation the agent surfaces as `model_error` / `decode_error`.

`createScriptedStreamModel(steps)` from the eval harness implements this contract from a fixed event script — useful both for tests and as a reference implementation.

See [`examples/streaming.ts`](../examples/streaming.ts) for a runnable walkthrough: full event handling, a tool round inside the stream, `finalMessage()`, and `streamObservations` telemetry. It runs against Anthropic when `ANTHROPIC_API_KEY` is set and falls back to a scripted stream model otherwise, so it always runs.
