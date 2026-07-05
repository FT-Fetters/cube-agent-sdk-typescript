# Subagents

A parent agent can spawn child agents with `spawnSubagent`, choosing which capabilities each child inherits. Subagents are full `Agent` instances with their own (initially empty) conversation context, their own run serialization, and their own IDs — use them for separate system prompts, cheaper models, narrower tool sets, or parallel fan-out. The parent keeps a registry of its children, relays work with `sendMessageToSubagent`, and collects child-initiated messages from a read-once inbox with `drainSubagentMessages`.

## Spawning

```ts
import { Agent } from '@cubence/cube-agent-sdk'

const parent = new Agent({ model, tools, skills, observer })

const worker = parent.spawnSubagent({
  id: 'worker-1',                       // optional
  systemPrompt: 'You are a focused implementation worker.',
  model: cheapModel,                    // optional; defaults to the parent's model
  inheritTools: ['read_file', 'run_tests'],
  inheritSkills: true,
  inheritMCP: true,
  extraTools: [reportTool],
})
```

All `SubagentOptions` fields are optional:

| Option | Effect |
| --- | --- |
| `id` | Child agent ID; defaults to `<parent-id>-subagent-<n>` (see ID scheme below). |
| `systemPrompt` | Child system prompt; defaults to the **parent's** system prompt. |
| `model` | Child model; defaults to the parent's model. |
| `inheritTools` | `true` for all parent tools, or an array of tool names for a subset. Default: none. |
| `inheritSkills` | `true` for all parent skill registrations, or an array of skill names. Default: none. |
| `inheritMCP` | `true` copies the parent's MCP server metadata. Default: none. |
| `inheritHooks` | `true` copies the parent's hooks. Default: none. |
| `extraTools` | Additional tools registered on the child after the inherited ones. |
| `extraSkills` | Additional skills registered on the child after the inherited ones. |

Unknown names in an `inheritTools` / `inheritSkills` array are **silently skipped** — inheritance is a filter over what the parent actually has, not a promise. Named subsets preserve the parent's registration order, not the order of your array.

## Inheritance rules

Beyond the explicit options, a fixed set of parent configuration is **always inherited** — there is no opt-out:

- `maxToolRounds`
- `approvalPolicy`
- `tokenCounter`
- `observer`
- compaction config and compactor (`compact`, `compactor`)
- `requestIdGenerator`

Always inheriting the observer and request-ID generator is what keeps an agent tree observable as one system: a child's runs emit their own full lifecycle events to the same observer, tagged with the child's `agentId`. Inheritance is inspectable on the child: `child.hasTool(name)`, `child.hasSkill(name)`, `child.activeSkills()`, and `child.mcpServers()`.

Never inherited:

- **Conversation history** — every child starts with an empty context. Use `fork()` instead when you want a copy of the timeline.
- **Instructions** (`AgentOptions.instructions`) — set the child's `systemPrompt` if it needs them.
- **Persistent skill activations** — inherited skills are registered but inactive; call `activateSkill` on the child.
- The parent's subagent registry and inbox — children can spawn their own subagents, forming a tree.

Because the approval policy is always inherited, a child holding write tools enforces the same policy as its parent. Spawn does not accept a different policy; construct a standalone `Agent` if a child must have one.

## ID scheme

- Auto-assigned child IDs are `<parent-id>-subagent-<n>`, where *n* is the parent's current subagent count plus one (`parent-subagent-1`, `parent-subagent-2`, …). Since children are never removed from the registry, defaults never collide.
- An explicit `id` that already exists in this parent's registry throws `AgentError('subagent', 'config')`.
- A child's runs then use the standard run/request ID formats built on its agent ID: runs default to `<child-id>-run-<seq>` and requests to `<child-id>-request-<seq>`, so telemetry from an agent tree stays attributable by ID prefix alone.

Look children up later with `parent.subagent(id)`, which returns the `Agent` or `undefined`.

## Messaging

### Parent → child

`sendMessageToSubagent` runs the child's full run loop (skills, compaction, tools, approvals) with the given input and resolves the child's final assistant message:

```ts
const reply = await parent.sendMessageToSubagent('worker-1', 'Implement the next task.')
console.log(reply.content)

// RunOptions pass through to the child's run:
await parent.sendMessageToSubagent('worker-1', 'Retry it.', { signal, skills: ['review'] })
```

An unknown ID rejects with `AgentError('subagent', 'subagent_not_found')`. Run failures from the child (approval denials, model errors, …) propagate unchanged.

The call is equivalent to `parent.subagent(id).run(input, options)` plus parent-side telemetry — you can always talk to the child directly; it is a normal `Agent`.

### Child → parent: the read-once inbox

A child created by `spawnSubagent` can push status messages to its parent's inbox at any time:

```ts
await worker.sendToParent('Finished the assigned task.')
```

`sendToParent(content)` records `{ from: worker.id, to: parent.id, message: { role: 'assistant', content } }` (a `SubagentMessage`) in the parent's inbox. It throws `AgentError('subagent', 'config')` when the agent has no parent — only `spawnSubagent` establishes the link; `fork()` does not.

The parent drains the inbox explicitly. **Draining is read-once**: each call returns deep copies and clears what it returned.

```ts
const fromWorker = parent.drainSubagentMessages('worker-1') // this child's messages, then clears them
const everything = parent.drainSubagentMessages()           // all children's messages, clears the whole inbox

parent.drainSubagentMessages('worker-1') // [] — already drained
```

Inbox messages do **not** enter the parent's conversation context automatically. If the model should see them, append them yourself:

```ts
for (const item of parent.drainSubagentMessages()) {
  parent.appendMessage({ role: 'user', content: `[${item.from}] ${item.message.content}` })
}
```

### Fan-out

Each agent serializes its own runs, but parent and children are independent, so parallel fan-out is just concurrent sends to *different* children:

```ts
const [a, b] = await Promise.all([
  parent.sendMessageToSubagent('worker-1', 'Check the flagged account.'),
  parent.sendMessageToSubagent('worker-2', 'Draft the incident summary.'),
])
```

Two concurrent sends to the *same* child queue FIFO on that child's run slot.

## `subagent_message` events

Subagent activity is visible to the parent's hooks and observer as events of type `subagent_message`, each carrying `subagentId`:

| Trigger | Payload highlights |
| --- | --- |
| `spawnSubagent` | The spawn itself (no message). |
| `sendMessageToSubagent` success | `durationMs` of the child run and the child's final `message`. |
| `sendMessageToSubagent` failure | `durationMs` (when the child ran) and the `error` — including `subagent_not_found` lookups. |
| `sendToParent` | The recorded `message`. |

These events fire on the **parent** and sit outside any parent run, so their `runId` is empty. When a `requestIdGenerator` is installed, their `RequestIDContext.operation` distinguishes the cases: `subagent.spawn`, `subagent.run`, `subagent.lookup` (failed lookup), and `subagent.parent` (inbox delivery). The child's own run additionally emits its normal `before_model`/`after_tool`/… events under the child's `agentId`.

One subtlety: `spawnSubagent` is synchronous, so its event is emitted detached — a synchronous hook throw still rejects the spawn (as `AgentError('hook', 'hook_rejected')`), but an **async** hook rejection is swallowed for this event only. Everywhere else hooks are awaited as usual.

## Caveats

- **Subagents are ordinary agents.** `snapshot()`, `restore()`, `runStream()`, `activateSkill()`, even `spawnSubagent()` all work on a child. The only extras are the parent link (`sendToParent`) and the parent-side registry.
- **The registry is in-memory and append-only.** There is no `removeSubagent`; children live as long as the parent object. Session snapshots capture conversation context only — after restoring a parent, re-spawn its children.
- **Tool and skill objects are shared by reference** between parent and child (registries are not deep-copied). Stateful tools see calls from every agent that holds them; tool safety `maxConcurrency` limits are enforced per agent.
- Inherited MCP metadata is `MCPServerMetadata` passed to models that handle MCP natively — it does not duplicate or share MCP client connections. Tools bridged from an MCP client are inherited like any other tools.
- A shared reliable model wrapper (see [reliability](reliability.md)) shares its budgets and rate limits across the whole agent tree; wrap models separately for per-child limits.
