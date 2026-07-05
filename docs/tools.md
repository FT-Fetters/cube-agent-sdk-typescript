# Tools

Tools are plain objects with an `execute` function that a model can request. For every tool call in a run the SDK follows one pipeline: look the tool up, validate arguments against the tool's schema (when it declares one), run the approval policy, execute under the tool's declared safety limits, and append the result — or a corrective failure message — to the conversation so the model can continue. This guide covers defining tools, the JSON-Schema subset used for argument validation, the `ToolSafety` guardrails, wrapping third-party tools, risk labels, and exactly which failures feed back to the model versus which ones abort the run. Approval policies themselves are covered in [approvals.md](approvals.md).

## Defining a tool

`defineTool` is a typed convenience over the `Tool` interface. `TArgs` types the handler's first parameter:

```ts
import { defineTool } from '@cubence/cube-agent-sdk'

const payInvoice = defineTool<{ account_id: string; amount: number }>({
  name: 'pay_invoice',
  description: 'Pay an open invoice from an account',
  risk: 'write', // 'read' | 'write' | 'destructive' | 'unspecified'
  parameters: {
    type: 'object',
    required: ['account_id', 'amount'],
    properties: {
      account_id: { type: 'string', description: 'Application account identifier' },
      amount: { type: 'number', minimum: 0.5, maximum: 1000 },
    },
  },
  safety: { timeoutMs: 2_000, maxConcurrency: 4, maxResultBytes: 4_096 },
  execute: async (args, context) => {
    // args is typed as { account_id: string; amount: number }
    return `paid ${args.amount} from ${args.account_id}`
  },
})

const agent = new Agent({ model, tools: [payInvoice] })
```

Everything you need to know about the contract:

- **`name` is required** and trimmed; registering a tool with an empty name throws `AgentError('config', 'config')` at construction. Tools live in a per-agent map keyed by trimmed name, so a later tool with the same name silently replaces an earlier one.
- **The model sees `name`, `description`, `parameters`, and the effective `risk`** (see `toolDescriptorOf`; risk resolves as `safety.risk`, then `tool.risk`, then `'unspecified'` — Go's precedence). The `risk` field is visible to custom `Model` implementations on `ModelRequest.tools` for risk-aware decisions, but the built-in provider adapters never serialize it to the wire. `safety` limits, scopes, and business reasons remain SDK/approval/telemetry concerns and are never sent anywhere — if the model must know a constraint, say so in `description`.
- **`execute` may be sync or async** and may return either a plain `string` (becomes `ToolResult.content`) or a full `ToolResult`. Missing or empty `callId`/`name` on a returned `ToolResult` are filled from the call; missing `content` becomes `''`; `metadata` is preserved.
- **The second parameter is a `ToolExecutionContext`**: `{ call, signal, agentId, runId }`. `call` is the raw `ToolCall` (id, name, arguments). `signal` aborts on run cancellation *and* on tool timeout — long-running tools should honor it.
- **`args` is a deep copy** of the model's arguments; mutating it does not affect history or telemetry.

`TArgs` is a compile-time convenience only — `defineTool` performs an unchecked cast. The runtime guarantee comes from `parameters`: keep the schema and the type argument in sync, and remember that even schema-valid arguments are untrusted model output.

Tools are registered at construction (`AgentOptions.tools`); `agent.hasTool(name)` reports whether a name is registered. Subagents receive tools via `spawnSubagent({ inheritTools, extraTools })`.

## The parameters schema

`ToolParametersSchema` is a deliberately small JSON Schema subset. The SDK both sends it to the provider and validates incoming arguments against it before approval and execution. If a tool declares no `parameters`, the SDK skips preflight validation entirely and calls `execute` with whatever the model sent.

Supported `type` values: `'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array'`.

| Keyword | Applies to | Enforced as |
| --- | --- | --- |
| `properties` | object | per-property validation; properties that are absent, `undefined`, or `null` are skipped |
| `required` | object | listed names must be present and non-`null` (`null` counts as missing) |
| `additionalProperties` | object | only `false` is enforced: keys outside `properties` fail with `unexpected parameter` |
| `items` | array | item schema applied to every element (including `null` elements) |
| `minItems` / `maxItems` | array | element count bounds |
| `minLength` / `maxLength` | string | length in **Unicode code points**, not UTF-16 units — `'𝒳𝒳𝒳'` has length 3 |
| `pattern` | string | JavaScript `RegExp`, **unanchored** (substring search): `'b+'` matches `'aaabbbccc'`; anchor with `^…$` yourself. An uncompilable pattern fails validation (`invalid pattern constraint`); an empty pattern is ignored |
| `minimum` / `maximum` | number, integer | inclusive bounds |
| `enum` | any | membership, checked *after* the type and constraint checks. Numeric types compare numerically (`2.0` matches `2`); other types use deep JSON equality, so object enum members from raw MCP schemas work. An empty `enum` array is no constraint |
| `default` | any | **descriptor-only**: forwarded to the provider, never injected into `args`. An omitted optional parameter stays omitted — apply defaults inside `execute` |
| `description` | any | descriptor-only |

Validation semantics worth knowing:

- **`integer` accepts integer-valued floats.** `5.0` passes (`Number.isInteger`), `5.5` fails with `expected integer`. `NaN` and `Infinity` fail for both `number` and `integer`.
- **Missing `type` is inferred, not rejected.** A subschema without `type` validates as an object when it has non-empty `properties` or `required`, as an array when `items` is an object, and otherwise accepts any value (free-form). This keeps raw MCP JSON Schemas usable.
- **Unknown keywords are ignored.** `$schema`, `title`, `format`, `examples`, `anyOf`, `unevaluatedProperties`, and anything else not in the table flow through without effect — validation is lenient by design so MCP schemas need no rewriting. But **unsupported `type` values fail closed**: `{ type: 'null' }` (or any other unlisted type string) rejects every value with `unsupported schema type`.
- **Validation stops at the first failure.** For objects, `required` names are checked first (in declaration order of the `required` array), then `properties` in declaration order, then `additionalProperties`.

### Validation errors

A failure throws `ToolValidationError` — an `AgentError` with category `'schema'` and code `'tool_validation'` — carrying two structured fields:

- `path`: the exact failing parameter. The root is `$`, object properties append `.name`, array elements append `[i]` — e.g. `$.account_id`, `$.items[2].name`. A failure of the root arguments object itself (e.g. a root `array` schema) reports `$`.
- `reason`: a stable phrase such as `missing required parameter`, `expected string`, `failed minLength constraint`, `failed enum constraint`, `unexpected parameter`.

The message is `` `tool <name>: invalid argument at <path>: <reason>` ``. Error messages and fields **never contain the rejected value** — safe to log even when arguments carry secrets.

Inside a run you normally never catch this error: it becomes model feedback (see [the failure loop](#tool-failures-feedback-loop-vs-terminal-errors)). You can also call the validator directly, e.g. in tests:

```ts
import { validateToolArguments, ToolValidationError } from '@cubence/cube-agent-sdk'

try {
  validateToolArguments('pay_invoice', payInvoice.parameters!, { amount: 1 })
} catch (err) {
  if (err instanceof ToolValidationError) {
    console.log(err.path)   // "$.account_id"
    console.log(err.reason) // "missing required parameter"
  }
}
```

## Safety guardrails: `ToolSafety`

Each tool can declare SDK-enforced limits and approval context in `safety`. Limits set to `0`, negative values, or omitted are disabled.

| Field | Enforced as | Failure code |
| --- | --- | --- |
| `timeoutMs` | maximum wall-clock time for one call | `tool_timeout` |
| `maxConcurrency` | maximum in-flight executions of this tool name on one agent | `tool_concurrency_limit_exceeded` |
| `maxResultBytes` | maximum UTF-8 byte length of `ToolResult.content` | `tool_result_too_large` |
| `scopes` | not enforced — passed to approval policies; telemetry sees only count + hash | — |
| `businessReason` | not enforced — passed to approval policies; telemetry sees only a hash | — |
| `risk` | feeds the tool's effective risk (see [risk labels](#risk-labels)) | — |

All three failure codes are `AgentError`s with category `'tool'`, carrying `toolName`, `agentId`, and `runId`. A tool that *throws* (or rejects) fails with category `'tool'`, code `'tool_execution'`, with the original error preserved as `cause`.

### Timeouts

With `timeoutMs` set, execution races a timer. On expiry the call fails with `tool_timeout` (message `` `tool <name>: timed out after <n>ms` ``) and the **tool-facing signal is aborted** with that error as the abort reason. The SDK cannot kill your function — a timed-out execution keeps running in the background (its eventual result or rejection is discarded), so cooperative cancellation matters:

```ts
const lookup = defineTool({
  name: 'slow_lookup',
  description: 'Query a slow dependency',
  risk: 'read',
  safety: { timeoutMs: 2_000 },
  execute: async (args, context) => {
    const response = await fetch(url, { signal: context.signal }) // stops on timeout or run abort
    return await response.text()
  },
})
```

Without `timeoutMs`, the tool receives the run's signal directly (aborts only on run cancellation). If the *run* is aborted while a timed call is in flight, the call rejects with the raw abort reason — that failure is terminal, not model feedback.

Out-of-range values are handled sanely: `timeoutMs: Infinity` means no timeout, and finite values above Node's timer maximum (`2^31 − 1` ms, about 24.8 days) clamp to that maximum instead of overflowing. Either way, `context.signal` inside a timed tool is interchangeable with the run's signal for re-entrancy detection: `agent.run(input, { signal: context.signal })` from inside the tool fails fast with `run_active`.

### Concurrency

`maxConcurrency` is counted **per agent, per tool name** (each `Agent` — including each subagent — has its own counter). There is no queue: when the limit is reached, the call fails immediately with `tool_concurrency_limit_exceeded`. The slot is taken synchronously before the tool's first `await` and released only when the underlying execution *settles* — a timed-out tool therefore keeps holding its slot until the orphaned execution finishes. A hung tool with a timeout can exhaust its own concurrency budget; honoring `context.signal` releases slots promptly.

### Result size

`maxResultBytes` measures the UTF-8 byte length of the normalized `ToolResult.content` — code points like `€` count as 3 bytes. `metadata` is never counted. Only successful executions are size-checked; the oversized content is discarded and never appended to the conversation.

### Scopes and business reasons

`scopes` (application-defined boundaries like `{ kind: 'tenant', value: tenantId }`) and `businessReason` (a reason or ticket ID for side effects) are audit context, not enforcement. Approval policies receive the raw values in `request.safety`; hooks and observers only ever see the derived `ToolSafetyMetadata` — `timeoutConfigured`, `timeoutMs`, `maxConcurrency`, `maxResultBytes`, `scopeCount`, `scopeHash`, `businessReasonHash`. Scope kinds/values are trimmed and fully empty scopes dropped before hashing; hashes are order-insensitive and byte-compatible with the Go SDK. See [approvals.md](approvals.md#scope-aware-approval) for policy patterns.

## Wrapping third-party tools: `withToolSafety`

Tools from MCP clients or other libraries usually declare no limits. Wrap them instead of rewriting them:

```ts
import { withToolSafety } from '@cubence/cube-agent-sdk'

const guarded = withToolSafety(mcpTool, {
  risk: 'read',
  timeoutMs: 2_000,
  maxResultBytes: 8_192,
  scopes: [{ kind: 'mcp_server', value: 'filesystem-readonly' }],
})
```

Merge semantics are field-level: the wrapped tool's existing `safety` is kept, and each field you pass replaces the corresponding field. A `risk` you pass (or one already in the merged safety) is also lifted to the wrapper's top-level `risk`; otherwise the original tool's `risk` is preserved. Name, description, parameters, and `execute` pass through unchanged — the enforcement itself happens in the agent pipeline, so a wrapped tool behaves identically to one that declared the limits itself.

## Risk labels

`ToolRisk` is `'read' | 'write' | 'destructive' | 'unspecified'`. A tool's *effective* risk (see `toolRiskOf`) resolves as: `tool.safety.risk`, else the explicit `tool.risk`, else `'unspecified'` — the same precedence as the Go SDK.

Risk drives two things:

- **Approval**: policies receive it as `request.risk`, and `allowRisksApproval('read', 'write')` denies `'unspecified'` — an undeclared risk is not treated as safe.
- **Telemetry**: every tool lifecycle event carries `toolRisk`, and the effective risk is folded into the Go-compatible `toolSchemaHash` reported to observers.

Declare a risk on every tool you ship. The label is a claim you make about your own function — the SDK cannot verify that a tool marked `'read'` is actually side-effect free.

## Tool failures: feedback loop vs terminal errors

For one tool call the pipeline is: lookup → schema validation → `before_approval` → policy → `after_approval` → `before_tool` → execution under safety limits → `after_tool`. When a step fails, the SDK distinguishes failures the *model* can plausibly fix from failures that mean the *application* said no:

| Failure | Code (category) | Outcome |
| --- | --- | --- |
| Unknown tool name | `tool_not_found` (`tool`) | feedback |
| Schema validation | `tool_validation` (`schema`) | feedback |
| Timeout | `tool_timeout` (`tool`) | feedback |
| Concurrency limit | `tool_concurrency_limit_exceeded` (`tool`) | feedback |
| Oversized result | `tool_result_too_large` (`tool`) | feedback |
| Tool threw/rejected | `tool_execution` (`tool`) | feedback |
| Approval denied, or policy threw | `approval_denied` (`approval`) | **run fails** |
| Hook threw on a tool lifecycle event | `hook_rejected` (`hook`) | **run fails** |
| Run signal aborted | (abort reason) | **run fails** |
| Too many tool rounds | `max_tool_rounds_exceeded` (`tool`) | **run fails** |

“Feedback” means the SDK appends a `role: 'tool'` message answering the call:

```
Tool call failed: <error message>. Fix the arguments or choose another approach.
```

and continues to the next tool call and the next model round — the model can correct its arguments, pick a different tool, or answer without one. The rule is by error *category*: `approval` and `hook` failures are terminal (rethrown from `agent.run`), everything else feeds back — unless the run's signal has already aborted, in which case any failure is terminal. Denials are terminal by design: the model never learns that arguments were rejected by policy and gets no chance to talk its way past a guardrail.

Two caveats:

- **Feedback still costs a round.** Each model response that requests tools consumes one of `maxToolRounds` (default 4, configurable via `AgentOptions.maxToolRounds`). A model stuck re-sending bad arguments fails the run with `max_tool_rounds_exceeded` once the budget is spent.
- **Feedback messages enter history.** They are persisted in session snapshots like any tool result, so a restored session replays them faithfully.

Terminal failures are structured — check codes, not messages:

```ts
import { AgentError } from '@cubence/cube-agent-sdk'

try {
  await agent.run(input)
} catch (err) {
  if (AgentError.is(err, 'approval_denied')) { /* expected policy outcome */ }
  if (AgentError.is(err, 'max_tool_rounds_exceeded')) { /* model looped */ }
}
```

## Telemetry

Every tool call emits `before_approval` / `after_approval` (with a call redacted to id + name), then `before_tool` / `after_tool` (with the full call — hooks only; observers get sanitized observations). `after_tool` carries `toolTiming` (`validationMs`, `approvalMs`, `executionMs`), the effective `toolRisk`, the Go-compatible `toolSchemaHash`, and `toolSafety` metadata (hashes, never raw scopes or reasons). Failed calls carry the error, so both feedback and terminal failures are fully reconstructable from telemetry. See [observability.md](observability.md).

## Runnable example

[`examples/tool-schema.ts`](../examples/tool-schema.ts) runs entirely offline (a scripted model stands in for a provider, no API key needed):

```
node --experimental-strip-types examples/tool-schema.ts
```

It demonstrates the validation semantics above (paths, code-point lengths, unanchored patterns, integer-valued floats, ignored keywords, non-injected defaults), a timeout with cooperative cancellation, `withToolSafety`, and the self-correction feedback loop end to end.
