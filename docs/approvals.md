# Approvals

Every tool call an agent executes first passes through an `ApprovalPolicy`. The policy sees the full tool call (name and arguments), the tool's declared risk class, and its `ToolSafety` metadata, and returns an `ApprovalDecision`. Policies are plain functions and may be async, which makes them the natural human-in-the-loop bridge: an Electron main process can await a renderer dialog before a tool runs. The default policy is `allowAllApproval` for compatibility — production agents should always install an explicit one.

## The policy contract

```ts
import type { ApprovalDecision, ApprovalPolicy, ApprovalRequest } from '@cubence/cube-agent-sdk'

// From src/approval.ts:
interface ApprovalRequest {
  agentId: string
  runId: string
  call: ToolCall            // { id, name, arguments } — a deep copy; mutating it has no effect
  risk: ToolRisk            // 'read' | 'write' | 'destructive' | 'unspecified'
  safety: ToolSafety        // declared safety metadata, including raw scopes and businessReason
  signal: AbortSignal       // aborted when the run is canceled
}

interface ApprovalDecision {
  approved: boolean
  reason?: string
}

type ApprovalPolicy = (request: ApprovalRequest) => ApprovalDecision | Promise<ApprovalDecision>
```

Install a policy per agent:

```ts
import { Agent } from '@cubence/cube-agent-sdk'

const agent = new Agent({ model, tools, approvalPolicy: myPolicy })
```

Approval sits between argument validation and execution. The full pipeline for one tool call is:

1. Tool lookup (`tool_not_found` becomes model feedback, not a run failure).
2. Argument validation against the tool's JSON Schema (failures become model feedback).
3. `before_approval` lifecycle event.
4. **Your policy runs.**
5. `after_approval` lifecycle event with the decision.
6. `before_tool` event, execution under safety limits, `after_tool` event.

The `risk` field is the tool's effective risk: `safety.risk`, else the tool's explicit `risk`, else `'unspecified'` (see `toolRiskOf`; same precedence as the Go SDK). Both `call` and `safety` are deep copies — a policy can inspect them freely without affecting the actual execution.

## Built-in policies

All built-ins come from the core entry:

```ts
import {
  allowAllApproval,
  denyAllApproval,
  allowToolsApproval,
  denyToolsApproval,
  allowRisksApproval,
  requireAllApprovals,
} from '@cubence/cube-agent-sdk'
```

| Policy | Behavior |
| --- | --- |
| `allowAllApproval` | Approves every call. The default. |
| `denyAllApproval` | Rejects every call (reason: `all tool calls denied by policy`). |
| `allowToolsApproval(...names)` | Approves only the named tools; everything else is denied. |
| `denyToolsApproval(...names)` | Blocks the named tools; approves the rest. |
| `allowRisksApproval(...risks)` | Approves only the listed risk classes. |
| `requireAllApprovals(...policies)` | AND-composition of other policies (below). |

Note that `allowRisksApproval('read', 'write')` denies tools with risk `'unspecified'` — an undeclared risk is not treated as safe. Declare `risk` on every tool you ship.

## Deny-by-default composition

`requireAllApprovals` composes policies with AND semantics: every policy must approve. Policies run sequentially in argument order, and the first denial — or the first thrown error — wins; later policies are not consulted.

```ts
import { allowRisksApproval, allowToolsApproval, requireAllApprovals } from '@cubence/cube-agent-sdk'

// A tool runs only if it is on the allowlist AND read-only.
const policy = requireAllApprovals(
  allowToolsApproval('lookup_account', 'search_docs'),
  allowRisksApproval('read'),
)
```

Because composition is sequential, put cheap synchronous checks (name and risk filters) before expensive ones (database lookups, human prompts) so denied calls never reach the slow policy.

When every policy approves, `requireAllApprovals` returns a bare `{ approved: true }`: approve-side `reason` strings from the composed policies are discarded. Only a denial's `reason` propagates (unchanged, from the first denying policy). If you want an audit reason on approvals in telemetry, set it in a single top-level custom policy instead.

There is no OR-combinator; express "any of" logic inside a single custom policy.

## Scope-aware approval

Tools that cause side effects can declare application-defined scopes and a business reason through `ToolSafety`. Policies receive these raw values in `request.safety`; telemetry only ever sees counts and hashes (`scopeCount`, `scopeHash`, `businessReasonHash`).

```ts
import { defineTool } from '@cubence/cube-agent-sdk'
import type { ApprovalPolicy } from '@cubence/cube-agent-sdk'

const writeLedger = defineTool<{ entry: string }>({
  name: 'write_ledger',
  description: 'Append an entry to the tenant ledger',
  risk: 'write',
  safety: {
    timeoutMs: 2_000,
    maxConcurrency: 2,
    maxResultBytes: 4_096,
    scopes: [{ kind: 'tenant', value: tenantId }],
    businessReason: changeTicketId,
  },
  parameters: {
    type: 'object',
    required: ['entry'],
    properties: { entry: { type: 'string' } },
  },
  execute: async args => appendLedger(args.entry),
})

const scopePolicy: ApprovalPolicy = request => {
  if (request.risk !== 'read' && (request.safety.scopes ?? []).length === 0) {
    return { approved: false, reason: 'side-effecting tools require a scope' }
  }
  if (request.risk === 'destructive' && !request.safety.businessReason) {
    return { approved: false, reason: 'destructive tools require a business reason' }
  }
  return { approved: true, reason: 'scope policy approved' }
}
```

For third-party tools (e.g. bridged from MCP) attach scopes without rewriting the tool:

```ts
import { withToolSafety } from '@cubence/cube-agent-sdk'

const guarded = withToolSafety(mcpTool, {
  risk: 'write',
  scopes: [{ kind: 'mcp_server', value: 'ledger' }],
})
```

## Human-in-the-loop (Electron)

Because policies are async, a policy in the Electron main process can await a renderer decision. Keep the agent (and API keys) in main; send only what the dialog needs over IPC:

```ts
// main process
import type { ApprovalPolicy } from '@cubence/cube-agent-sdk'

const humanPolicy: ApprovalPolicy = async request => {
  if (request.risk === 'read') return { approved: true } // don't prompt for reads

  const approved = await askRenderer({
    // Send a minimal, purpose-built payload — not the raw request.
    tool: request.call.name,
    risk: request.risk,
    runId: request.runId,
  })
  return { approved, reason: approved ? 'user approved' : 'user rejected' }
}

function askRenderer(prompt: { tool: string; risk: string; runId: string }): Promise<boolean> {
  return new Promise(resolve => {
    const channel = `approval:${prompt.runId}:${crypto.randomUUID()}`
    ipcMain.once(channel, (_event, approved: boolean) => resolve(approved))
    mainWindow.webContents.send('approval:request', { channel, ...prompt })
  })
}
```

Two things matter for long-lived human prompts:

- **Honor `request.signal`.** The signal aborts when the run is canceled. The SDK awaits your policy unconditionally, so a policy that ignores the signal keeps the (already-canceled) run pending until the human answers. Add an `abort` listener that settles the promise (deny is a safe default) and dismisses the dialog.
- **Decisions are structured-clone-safe.** `ApprovalDecision` is a plain object, so it crosses `ipcMain`/`ipcRenderer` intact. So does everything in the minimal prompt payload above.

If nobody may ever approve a class of call, prefer denying it in the policy over prompting — a denial produces a structured, expected error (next section), while a dialog that is always rejected trains users to click through.

## Denial is terminal

Most tool failures — unknown tool, invalid arguments, timeouts, runtime errors — are fed back to the model as a tool message so it can self-correct. **Approval denials are not.** A denial aborts the run immediately with a structured error of category `approval` and code `approval_denied`; the model never learns the arguments were rejected and gets no chance to retry:

```ts
import { AgentError } from '@cubence/cube-agent-sdk'

try {
  await agent.run(input)
} catch (err) {
  if (AgentError.is(err, 'approval_denied')) {
    // Expected policy outcome, not a bug. err carries agentId, runId,
    // toolName, requestId, and round for correlation.
  }
}
```

The decision's `reason` is appended to the error message (`tool close_account: approval denied: destructive tools require a human workflow`).

A policy that **throws** (or returns a rejected promise) is also treated as a denial: the run fails with the same `approval_denied` code, the message notes the policy failed, and the original error is preserved as `cause`. Fail-closed is deliberate — a crashing policy never lets a tool through. This also means `requireAllApprovals` stops at the first policy that throws.

## What telemetry sees

Approval has its own lifecycle events, `before_approval` and `after_approval`, delivered to hooks and (as sanitized `Observation` values) to observers:

- The `toolCall` on approval events is **redacted to `id` and `name`** — `arguments` is always `{}`, even for hooks. Only `before_tool` / `after_tool` events carry the full call.
- `after_approval` carries `approved: boolean`, the policy's `reason` as `approvalReason`, and the policy's duration as `durationMs`; the same duration later appears as `toolTiming.approvalMs` on `after_tool`.
- `ToolSafety` appears only as `ToolSafetyMetadata`: limit values, `scopeCount`, `scopeHash`, `businessReasonHash` — never raw scope values or the business reason.
- On denial, both `after_approval` and `after_tool` fire with the `approval_denied` error attached, so a denied call is still fully reconstructable from telemetry.

## Testing policies

The eval harness records approval outcomes without exposing arguments. `TranscriptToolCall` carries `approved` and `approvalReason`, and `assertApprovalDenied` asserts a denial occurred:

```ts
import { EvalRecorder, assertApprovalDenied, createScriptedModel } from '@cubence/cube-agent-sdk'

const recorder = new EvalRecorder()
const agent = new Agent({
  model: recorder.wrapModel(scriptedModel),
  tools,
  approvalPolicy: policy,
  observer: recorder.observer,
  hooks: [recorder.hook],
})

await agent.run('close the account').catch(() => {}) // denial is expected
assertApprovalDenied(recorder.transcript(), 'close_account')
```

See [`examples/approval-observer.ts`](../examples/approval-observer.ts) for a complete runnable walkthrough (no API key required): a scripted model drives one approved read call and one denied destructive call, with an observer printing the sanitized approval telemetry.

## Security notes

- **Do not log raw `ApprovalRequest` values.** `call.arguments` is model-generated input, and `safety.scopes` / `safety.businessReason` can contain sensitive application identifiers (tenant IDs, ticket numbers). Log the fields the SDK itself considers safe: tool name, risk, decision, and the hashes from `ToolSafetyMetadata`.
- **`reason` strings are not private.** The decision reason flows into hook events, observer observations (`approvalReason`), eval transcripts, and the thrown error message. Keep reasons descriptive but free of secrets and user data.
- Approval runs *after* argument validation, so a policy can trust that `call.arguments` matched the tool's schema (when the tool declares one) — but schema-valid arguments are still untrusted model output.
- **The policy follows the agent's lineage.** Both `fork()` and `spawnSubagent()` copy the parent's `approvalPolicy` into the child, and `SubagentOptions` has no policy override. To constrain a subagent more tightly, restrict what it inherits (`inheritTools`) or branch on `request.agentId` inside the shared policy — subagent IDs default to `<parent-id>-subagent-<n>`.
