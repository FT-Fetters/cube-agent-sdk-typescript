# Reliability

`createReliableModel` wraps any `Model` with retry and backoff, per-attempt and total timeouts, a local fixed-window rate limit, a circuit breaker, and token/cost budgets. The wrapper is a plain `Model` itself, so it composes with everything else: hand it to an `Agent`, wrap a scripted test model, or stack it around a custom adapter. It keeps all of its state (rate window, circuit, budget counters) inside the wrapper instance — nothing is shared across wrappers and nothing is distributed.

```ts
import { Agent, createModel, createReliableModel } from '@cubence/cube-agent-sdk'

const model = createModel({
  apiType: 'anthropic_messages',
  apiKey: process.env.ANTHROPIC_API_KEY!,
  model: 'claude-sonnet-4-5',
})

const reliable = createReliableModel(model, {
  maxAttempts: 3,
  perAttemptTimeoutMs: 15_000,
  totalTimeoutMs: 45_000,
  rateLimit: { limit: 60, intervalMs: 60_000 },
  circuitBreaker: { failureThreshold: 5, resetMs: 60_000 },
  tokenBudget: 200_000,
  onEvent: event => console.log(event.type, event.operation, event.attempt),
})

const agent = new Agent({ model: reliable })
```

The result implements `StreamModel` if and only if the wrapped model does, and forwards the wrapped model's declared capabilities (dropping `'streaming'` when the wrapped model cannot stream), so `Agent` capability checks keep working through the wrapper.

Because the wrapper applies per **model call**, an agent run with tool rounds passes through the gates once per round — size rate limits and budgets accordingly.

## Options

All fields of `ReliableModelOptions` are optional; a control is disabled unless its option is set (and valid).

| Option | Type | Default / behavior |
| --- | --- | --- |
| `maxAttempts` | `number` | Total attempts **including the first**. Default `3`; fractions are floored; anything below 1 (or non-finite) falls back to `1`. |
| `backoff` | `(attempt: number) => number` | Delay in ms before the retry that follows failed attempt *n* (1-based). Default: exponential `500 * 2^(n-1)` capped at `8000` (500, 1000, 2000, 4000, 8000, …). Negative returns are clamped to 0. |
| `perAttemptTimeoutMs` | `number` | Bounds each `generate` attempt and each stream **startup** (time to first event). `<= 0` disables. |
| `totalTimeoutMs` | `number` | Bounds the whole operation — all attempts **plus backoff sleeps**. `<= 0` disables. |
| `rateLimit` | `{ limit, intervalMs }` | Local fixed-window rate limit. Excess calls fail with code `reliable_rate_limited`. Ignored unless `limit >= 1` and `intervalMs > 0`. |
| `circuitBreaker` | `{ failureThreshold, resetMs }` | Opens after `failureThreshold` consecutive final transient failures; open circuit rejects with `reliable_circuit_open` until `resetMs` elapses. Ignored unless `failureThreshold >= 1` and `resetMs > 0`. |
| `tokenBudget` | `number` | Cumulative token cap across **all calls through this wrapper**. Ignored unless `>= 1`. |
| `costBudget` | `{ maxCost, inputPricePer1K, outputPricePer1K }` | Cumulative cost cap; prices are per 1,000 tokens (negative prices are treated as 0). Ignored unless `maxCost > 0`. |
| `tokenCounter` | `TokenCounter` | Estimates request tokens before an attempt (system prompt + every message). Default `approxTokenCounter`. |
| `onEvent` | `(event: ReliabilityEvent) => void` | Best-effort safe telemetry callback; exceptions are swallowed. |

## What gets retried

Retries are deliberately conservative. An attempt is retried only when **both** hold: another attempt remains (`attempt < maxAttempts`), and the failure is classified as transient:

- **Caller aborts are never retried.** If the `AbortSignal` fired or the error is an abort error, the failure is final.
- For an `AgentError`, the category must be `'model'`; errors from any other category are final.
- When the error carries `providerDiagnostics.httpStatus`: `408`, `429`, and `5xx` are retried; **any other 4xx is final**, regardless of subcategory.
- Otherwise the `modelErrorSubcategory` decides: `timeout`, `rate_limited`, `server_error`, and `transport_error` are retried; `auth`, `bad_request`, `decode_error`, and `unknown` are final.
- A non-`AgentError` is retried only if it is an `Error` named `TimeoutError`; anything else is final.

The built-in provider adapters attach `providerDiagnostics` and subcategories to their failures, so this classification works out of the box. A custom `Model` implementation should throw `AgentError` values with category `'model'` and an appropriate subcategory (or HTTP status in `providerDiagnostics`) if it wants its transient failures retried.

On a retry, the wrapper sleeps for `backoff(attempt)` milliseconds first. The sleep is interruptible: a caller abort during backoff fails the operation with code `aborted`, and a total-timeout deadline clips or cancels the sleep.

## Gate order: circuit → budget → rate

Before **every attempt** (first or retry, generate or stream startup) three gates run in a fixed order:

1. **Circuit breaker** — an open circuit rejects with `AgentError('model', 'reliable_circuit_open')`.
2. **Budget reservation** — if the estimated input tokens (or their estimated cost) would exceed the remaining budget, the call rejects with `AgentError('model', 'reliable_budget_exceeded')`; the message states which budget (`token` or `cost`) was hit.
3. **Rate limit** — if the fixed window is exhausted, the call rejects with `AgentError('model', 'reliable_rate_limited')` — and **releases the budget reservation it just took**, so rate-limited calls do not consume budget.

Gate rejections throw immediately, **without calling the wrapped model**. They are not retried, they do not consume attempts, and they do not count as circuit failures.

### Rate limiting

The rate limit is a simple fixed window: the window starts on the first gated attempt, allows `limit` attempts, and resets `intervalMs` after it began. It is local, in-memory, and per-wrapper — it protects your process and your provider quota, but it is not a distributed limiter.

### Circuit breaker

The breaker counts **consecutive final failures of the transient class** (the same classification retries use). Non-transient failures — auth errors, bad requests, caller aborts — never trip it. When the count reaches `failureThreshold`, the circuit opens and every call is rejected with `reliable_circuit_open` until `resetMs` elapses; then the circuit closes again with the failure count reset to zero, and the next attempt goes through. Any successful attempt also resets the count.

### Budgets

Budgets are guardrails, not accounting truth:

- Before each attempt the wrapper **estimates** the request's input tokens with `tokenCounter` (system prompt plus every message) and reserves that amount (for cost budgets: `estimate × inputPricePer1K / 1000`).
- On success the reservation is **reconciled to reported usage**: `totalTokens` when positive, else `inputTokens + outputTokens`. Cost is reconciled with the per-1K prices; if the provider reported only `totalTokens`, the wrapper charges the *higher* of the two prices for all of them (worst case). If the model reports no usage at all, the original estimate stands.
- **Failed attempts keep their estimated reservation** — each attempt sent input tokens to the provider, so each one counts.
- For streams, reconciliation happens when the `done` event's usage flows through. If the consumer abandons the stream before `done`, the estimate stands.

Budgets are cumulative across every call through the wrapper for its whole lifetime. Give an agent (or an agent tree — see [subagents](subagents.md)) one shared wrapper to enforce a joint budget, or separate wrappers for separate budgets. Once exceeded, a budget never resets; create a new wrapper for a new budget period.

## Timeouts

- `perAttemptTimeoutMs` bounds a single `generate` call, or the time until a stream produces its **first event**. On expiry the wrapper aborts the in-flight attempt (via the `AbortSignal` it passes to the wrapped model) and raises `AgentError('model', 'model_error')` with `modelErrorSubcategory: 'timeout'` — which is transient, so remaining attempts retry it.
- `totalTimeoutMs` fixes a deadline when the operation begins. The deadline is checked before each attempt, caps each attempt's budget to `min(perAttemptTimeoutMs, remaining)`, and clips backoff sleeps. Hitting it produces the same timeout-classified `model_error`.

Set `perAttemptTimeoutMs` below your transport/provider timeout so the wrapper — not the socket — decides when to retry, and `totalTimeoutMs` to cap what one logical model call may cost in wall-clock time.

## Streaming: startup-only retries

For a wrapped `StreamModel`, gates, timeouts, and retries apply to **stream startup only** — the window up to and including the first event:

- Each startup attempt passes the three gates, then the wrapper requests the stream and awaits the first event under the per-attempt budget.
- A failure before the first event is handled exactly like a failed `generate` attempt: classified, possibly backed off and retried.
- Once the first event arrives, the attempt is a success. From then on **events are forwarded as-is with no retry** — a mid-stream failure propagates to the consumer, because replaying a stream would re-deliver text the consumer already saw.
- If the consumer stops early (`break` out of the loop), the wrapper aborts and releases the underlying provider stream.
- A caller abort is never retried; iterating after the signal already fired rejects with code `aborted`.

```ts
import { createReliableModel } from '@cubence/cube-agent-sdk'
import type { StreamModel } from '@cubence/cube-agent-sdk'

const reliable = createReliableModel(streamingModel, {
  maxAttempts: 3,
  perAttemptTimeoutMs: 10_000, // bounds time-to-first-event per attempt
}) as StreamModel // wrapper streams iff the wrapped model does

for await (const event of reliable.stream(request)) {
  if (event.type === 'delta') process.stdout.write(event.delta)
}
```

## The ReliabilityEvent stream

`onEvent` receives a `ReliabilityEvent` for each lifecycle step. Events carry **safe fields only** — never prompts, messages, tool arguments, or raw provider error text — and are correlation-free by design (no run or request IDs):

```ts
interface ReliabilityEvent {
  type: ReliabilityEventType        // see below
  operation: 'generate' | 'stream'  // which entrypoint
  attempt: number                   // 1-based attempt the event refers to
  delayMs?: number                  // set on retry_scheduled
  errorCategory?: ErrorCategory     // on failures, when the error is an AgentError
  modelErrorSubcategory?: ModelErrorSubcategory // on failures; 'unknown' if unclassifiable
}
```

| Type | Meaning |
| --- | --- |
| `attempt_start` | All three gates passed; the wrapped model is about to be called. |
| `attempt_failure` | One attempt failed (always emitted, whether or not a retry follows). |
| `retry_scheduled` | A retry will run after `delayMs` of backoff. |
| `final_failure` | The operation is failing: retries exhausted, non-retryable error, abort, or total timeout. |
| `success` | A `generate` returned, or a stream started (first event arrived). |
| `budget_rejected` | The budget gate rejected the attempt (no model call). |
| `rate_rejected` | The rate gate rejected the attempt (no model call). |
| `circuit_rejected` | The circuit gate rejected the attempt (no model call). |

A retried failure therefore looks like: `attempt_start(1)` → `attempt_failure(1)` → `retry_scheduled(1, delayMs)` → `attempt_start(2)` → `success(2)`. An exhausted operation ends with `attempt_failure(n)` immediately followed by `final_failure(n)`. Gate rejections emit only their `*_rejected` event — no `attempt_start`.

`onEvent` exceptions are swallowed: observation can never alter model behavior. Failure events derive `modelErrorSubcategory` from the error (HTTP 408 → `timeout`, 429 → `rate_limited`, 5xx → `server_error`, else the error's own subcategory, falling back to `unknown`), so alerting can group on subcategory without parsing messages.

## Error codes

All wrapper-generated failures are `AgentError` values with category `'model'`; check them with `AgentError.is`:

```ts
import { AgentError } from '@cubence/cube-agent-sdk'

try {
  await agent.run(input)
} catch (err) {
  if (AgentError.is(err, 'reliable_circuit_open')) scheduleRetryLater()
  else if (AgentError.is(err, 'reliable_rate_limited')) backOffLocally()
  else if (AgentError.is(err, 'reliable_budget_exceeded')) stopSpending()
}
```

| Code | Source |
| --- | --- |
| `reliable_circuit_open` | Circuit gate rejection. |
| `reliable_budget_exceeded` | Budget gate rejection (message names the `token` or `cost` budget). |
| `reliable_rate_limited` | Rate gate rejection. |
| `model_error` + `modelErrorSubcategory: 'timeout'` | Per-attempt or total timeout. |
| `aborted` | The caller's `AbortSignal` fired before an attempt started or during backoff. (An abort *mid-attempt* surfaces the wrapped model's own abort error instead — either way, no retry.) |

Failures from the wrapped model itself pass through unchanged after retries are exhausted — the original error, with its own diagnostics, is what you catch.

## Caveats

- **State is per wrapper instance.** Two wrappers around the same model have independent rate windows, circuits, and budgets. Conversely, one wrapper shared by several agents shares all three.
- **Everything is in-memory.** Restarting the process resets the rate window, closes the circuit, and forgets budget consumption. For fleet-level limits you need an external system.
- The wrapper never dedupes or replays requests; retries re-send the same `ModelRequest`, which is safe for model calls (they are read-only from the wrapper's perspective) but means a flaky provider can bill you for each attempt.
- Retries multiply worst-case latency: with defaults, 3 attempts plus 500 + 1000 ms of backoff. Always pair `maxAttempts` with `totalTimeoutMs` in latency-sensitive paths.
- Token estimation uses `approxTokenCounter` by default (`max(words, chars / 4)` per message) — good enough for guardrails, not for billing. Supply a real `tokenCounter` if your budget must be tight.
