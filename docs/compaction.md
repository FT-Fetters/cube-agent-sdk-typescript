# Compaction

Compaction keeps a long-running agent's context inside a token budget by replacing older messages with a shorter summary before they are sent to the model. It has two halves: a **threshold gate** (`CompactConfig`) that decides *when* the history is too large, and a **`Compactor`** that decides *how* to shrink it. The SDK ships a deterministic local compactor (`summaryCompactor`, the default) and a model-backed one (`modelCompactor`); a compactor is just a function, so custom strategies are one lambda away. All symbols come from the core entry.

## Enabling compaction

```ts
import { Agent } from '@cubence/cube-agent-sdk'

const agent = new Agent({
  model,
  // Compact when the estimated context reaches 80% of 200k tokens;
  // keep the last 4 messages verbatim.
  compact: { maxTokens: 200_000, threshold: 0.8, keepLast: 4 },
})
```

`CompactConfig` fields:

| Field | Meaning | Default |
| --- | --- | --- |
| `maxTokens` | Context token budget. Compaction is **disabled unless > 0**. | unset (disabled) |
| `threshold` | Fraction of `maxTokens` in `(0, 1]` that triggers compaction. | `0.8` |
| `triggerTokens` | Absolute token count that triggers compaction. | unset |
| `keepLast` | Most recent messages the built-in compactors keep verbatim. | `4` |

`threshold` and `triggerTokens` are **mutually exclusive** — setting both throws at `Agent` construction, as do a `threshold` outside `(0, 1]` and a non-positive `triggerTokens`. All three are `AgentError` values with category `config` and code `config`, raised by `validateCompactConfig` (exported if you want to validate configs yourself).

When `compact.maxTokens > 0` and you supply no `compactor`, the agent installs `summaryCompactor({ keepLast: compact.keepLast })` automatically. The pieces are only active together:

- `compact` set but gate never reached → nothing happens.
- `compactor` set but no `compact` config (or `maxTokens` ≤ 0) → the compactor never runs.

## When compaction triggers

The gate (exported as `shouldCompact(messages, config, counter)`) fires when:

```
estimatedTokens(history) >= triggerTokens            // if triggerTokens is set
estimatedTokens(history) >= ceil(maxTokens * threshold)  // otherwise
```

`estimatedTokens` is `estimateMessagesTokens(history, tokenCounter)` — the configured token counter summed over every message in the managed context (the input you just sent is already included).

The agent checks the gate at fixed points inside every run, for both `run` and `runStream`:

1. **After appending your input and resolving skills, before the first model call.** A restored or accumulated oversized history is compacted before the model ever sees it.
2. **After each tool round** — once the round's tool-result messages have been appended, before the next model call. Tool-heavy runs cannot outgrow the budget mid-run.

When the gate fires, the compactor receives a deep copy of the **entire history** and its return value **replaces the entire history** (again deep-copied). Forked agents and subagents inherit the parent's `compact` config and compactor.

## Token counters

`TokenCounter` estimates tokens for the gate; it is a plain function:

```ts
type TokenCounter = (message: Message) => number
```

The default, `approxTokenCounter`, is dependency-free and deliberately rough: `max(words, ceil(chars / 4))` over the trimmed `content`. That is good enough for a threshold trigger but it is **not** a provider tokenizer, and it counts only `message.content` — tool-call arguments and `metadata` in a message are not counted. Leave headroom (the 0.8 default threshold exists for this) or install a real tokenizer:

```ts
import { Agent, type TokenCounter } from '@cubence/cube-agent-sdk'

const counter: TokenCounter = message => myTokenizer.count(message.content)
const agent = new Agent({ model, compact: { maxTokens: 200_000 }, tokenCounter: counter })
```

The same counter also powers the `estimatedTokens` field on `before_model`, `before_compact`, and `after_compact` events and observations, so telemetry and the gate always agree.

## `summaryCompactor` (default)

A deterministic, local, model-free compactor. It replaces the older span with exactly one synthetic `system` message and keeps the last `keepLast` messages verbatim:

```
Conversation compacted: 12 earlier messages were summarized by the SDK.
user: What is the deploy status of…
assistant: The deploy finished at…
...
```

Details worth knowing:

- Each compacted message becomes one `role: content` line — whitespace collapsed, truncated to 80 code points with a trailing ellipsis.
- If the history already fits in `keepLast` messages, it returns the history unchanged.
- Identical input produces identical output, which makes it safe for golden-file tests.
- `keepLast` defaults to 4; non-positive or non-finite values fall back to the default.

It is a placeholder-quality summary: cheap, offline, deterministic — but lossy. Use `modelCompactor` when summary fidelity matters.

## `modelCompactor`

Asks a model to summarize the older span, then replaces it with one synthetic `system` message (`Context summary:\n…`) ahead of the kept tail:

```ts
import { Agent, modelCompactor } from '@cubence/cube-agent-sdk'

const agent = new Agent({
  model,
  compact: { maxTokens: 200_000 },
  compactor: modelCompactor({
    model: cheapModel,      // required; any Model with a generate method
    keepLast: 8,            // default 4
    systemPrompt: 'Summarize decisions, open tasks, and user preferences.',
  }),
})
```

- `model` is required — a missing model throws a `config` error at construction, not at compaction time.
- The default `systemPrompt` is: *"Summarize the conversation context for a future agent turn. Preserve decisions, constraints, open tasks, and user preferences."*
- The summarizer call receives only the older span (everything except the kept tail) as its messages, with your summary prompt as the system prompt.
- The run's abort signal is forwarded, so canceling the run also cancels an in-flight summarization.
- An empty summary from the model is replaced with an explicit placeholder rather than silently dropping context markers.
- A summarizer failure rejects with `AgentError` category `compact`, code `compact_failed` — the original failure is on `cause`, and no conversation content leaks into the error message.

Two practical notes: point it at a cheap, fast model — the summarizer runs mid-run and its latency lands inside your user's request; and remember the older span is *sent to that model*, so it must satisfy the same data-handling requirements as your primary model.

## Custom compactors

A `Compactor` is any function of this shape (synchronous is fine):

```ts
import type { Compactor } from '@cubence/cube-agent-sdk'

const compactor: Compactor = (messages, context) => {
  // context: { agentId, signal? } — signal aborts when the run is canceled
  const keep = messages.slice(-6)
  return [{ role: 'system', content: `Trimmed ${messages.length - keep.length} messages.` }, ...keep]
}

const agent = new Agent({ model, compact: { maxTokens: 100_000 }, compactor })
```

The contract:

- Input is a deep copy of the full history; mutating it has no effect on the agent.
- The return value **replaces the whole history** — include everything you want kept, in order. Returning `[]` erases the context.
- The result must be valid conversation state your provider will accept (see the caveats below on tool-call pairing).
- Honor `context.signal` in anything long-running.
- Throwing aborts the run (next section). To "decline" a compaction, return the input unchanged instead — but note the gate will fire again next round.

## Failure aborts the run

Compaction failures are not soft. If the compactor throws (or rejects), the run is rejected with an `AgentError` of category `compact` and code `compact_failed`, wrapping the original failure as `cause`; if the compactor already threw an `AgentError` with category `compact`, it passes through unchanged. There is no fallback to running uncompacted — a context past its budget would fail at the provider anyway, only less predictably.

```ts
import { AgentError } from '@cubence/cube-agent-sdk'

try {
  await agent.run(input)
} catch (err) {
  if (AgentError.is(err, 'compact_failed')) { /* summarizer or custom compactor failed */ }
}
```

## Observability

Each compaction pass emits a `before_compact` event (with `estimatedTokens` for the pre-compaction history) and an `after_compact` event (with `durationMs` and the post-compaction `estimatedTokens`, or the error on failure). Hooks receive the full events and can veto by throwing; observers receive the sanitized observations — counts and timings, never message content.

The synthetic summary message itself is **conversation content**, not telemetry: it lives in the history and is sent to the model on later rounds, but it is never emitted to observers.

## Caveats

- **The gate is token-based; `keepLast` is count-based.** If the kept tail alone still exceeds the trigger limit (huge tool results, giant pastes), the gate fires again next round while the built-in compactors have nothing left to remove — compaction runs repeatedly without shrinking anything. Size `keepLast` and the threshold so a `keepLast`-message tail plus one summary always fits comfortably under the limit, or use a custom compactor that truncates oversized messages.
- **Tool-call pairing.** The built-in compactors slice by message count, so the `keepLast` boundary can separate an assistant message carrying `toolCalls` from its `tool` result messages. Providers that require strict pairing may reject such a history; if you run tool-heavy conversations, choose `keepLast` generously or write a custom compactor that keeps call/result groups intact.
- **Compaction is lossy and one-way.** The agent's own history is rewritten in place. If you need the pre-compaction conversation later, `snapshot()` it before running, or persist snapshots via a `SessionStore` (see [sessions.md](sessions.md)).
- **The approximate counter ignores tool-call payloads.** With `approxTokenCounter`, messages whose weight is in `toolCalls` arguments or `metadata` are undercounted. Prefer a real tokenizer, or compensate with a lower threshold.
