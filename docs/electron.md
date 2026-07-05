# Electron

The SDK is designed for a specific Electron split: **agents run in the main process**, and the renderer is a UI that talks to them over IPC. The core entry (`@cubence/cube-agent-sdk`) has no `node:` imports, so renderers can bundle it for types, payload helpers, and (as a last resort) renderer-side agents; the Node-only pieces — the stdio MCP transport, `FileSessionStore`, and filesystem loaders — live in `@cubence/cube-agent-sdk/node` and belong in main. This guide covers the process architecture, the IPC patterns for streaming, approvals, telemetry, and errors, custom `fetch` injection for proxied networks, session persistence under `userData`, and tying stdio MCP subprocesses to app quit. A runnable, Electron-free version of every pattern here is [`examples/electron-main.ts`](../examples/electron-main.ts).

## Why agents belong in the main process

- **API keys.** The model adapters send credentials on every request (`x-api-key` or `Authorization: Bearer`). A key that reaches a renderer is readable by anything that executes in that renderer — a compromised dependency, injected content, or XSS. Keep `createModel` (and the key) in main; renderers only ever see text deltas, sanitized observations, and error payloads.
- **CORS.** Providers do not serve CORS headers for arbitrary `file://` or `app://` origins, so provider `fetch` calls from a renderer are blocked outright. Main-process `fetch` has no CORS.
- **Node-only features.** Stdio MCP servers are child processes, `FileSessionStore` writes to disk, and `loadSkills`/`loadInstructionFiles` read from it. All of that is `/node`-entry territory.

What crosses the IPC boundary, and how safely:

| Data | Clone-safe? | Notes |
| --- | --- | --- |
| Stream events | All except `error` | `delta`, `thinking_delta`, `tool_call_*`, and `done` (including its `message`) are plain data. Map the `error` event's `error: unknown` to a payload first (below). |
| `Observation` values | Yes | Sanitized by design — IDs, durations, hashes, token counts. Forward verbatim. |
| `AgentError` | **No (as an instance)** | Structured clone reduces it to a bare `Error`; ship extracted fields instead (below). |
| `ApprovalRequest` | Partially | `signal` is an `AbortSignal` (not cloneable) and `call.arguments` / `safety.scopes` / `safety.businessReason` can be sensitive. Send only what the user needs to decide. |
| Hook event payloads | Cloneable but sensitive | Hooks see full messages, tool arguments, and results. Keep them in main; forward observations instead. |

## Streaming a run to the renderer

Run `agent.runStream` in main and forward each event with `webContents.send`. Return a run ID immediately so the renderer can cancel; keep the `AbortController` in main:

```ts
// main process
import { ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'

const controllers = new Map<string, AbortController>()

ipcMain.handle('agent:send', (event, text: string) => {
  const runId = randomUUID()
  const controller = new AbortController()
  controllers.set(runId, controller)
  void forward(event.sender, runId, text, controller.signal).finally(() => controllers.delete(runId))
  return runId // resolve immediately; events arrive on 'agent:stream'
})

ipcMain.on('agent:cancel', (_event, runId: string) => {
  controllers.get(runId)?.abort()
})

async function forward(
  sender: Electron.WebContents,
  runId: string,
  text: string,
  signal: AbortSignal,
): Promise<void> {
  const stream = agent.runStream(text, { signal, runId })
  let sawTerminal = false
  try {
    for await (const event of stream) {
      switch (event.type) {
        case 'delta':
        case 'thinking_delta':
          sender.send('agent:stream', { runId, type: event.type, delta: event.delta })
          break
        case 'tool_call_start':
        case 'tool_call_done':
          // StreamToolCallInfo carries boundary metadata only — never arguments.
          sender.send('agent:stream', { runId, type: event.type, toolName: event.toolCall.name })
          break
        case 'done':
          sawTerminal = true
          sender.send('agent:stream', { runId, type: 'done', message: event.message, usage: event.usage })
          break
        case 'error':
          sawTerminal = true
          sender.send('agent:stream', { runId, type: 'error', error: toAgentErrorPayload(event.error) })
          break
      }
    }
  } finally {
    // A caller abort ends the SDK stream silently (no error event); give the
    // UI an explicit terminal event so it can stop its spinner.
    if (!sawTerminal) sender.send('agent:stream', { runId, type: 'aborted' })
  }
}
```

Points that matter in an Electron host:

- **Exactly one SDK terminal event** (`done` or `error`) is produced per stream — unless the run is aborted, in which case the stream just ends. The `finally` block above turns that silence into an explicit `aborted` event for the UI.
- **Runs are serialized per agent (FIFO)**, and a stream holds the agent's run slot until it is drained, `break`-ed out of, or `abort()`-ed. A forwarding loop that stalls (e.g. a renderer that never drains a `MessagePort`) blocks the next run on that agent. `webContents.send` is fire-and-forget, so the loop above cannot stall on the renderer.
- **`thinking_delta` is display-only.** Provider reasoning text streams to you but is never persisted to history or snapshots — fine to render, gone after the turn.
- **Guard window teardown.** Check `sender.isDestroyed()` before sending if runs can outlive their window, and abort the run's controller in the window's `closed` handler.
- The `done` event's `message` is a plain `Message` (including `metadata`, which is JSON data) and crosses IPC intact.

See [streaming.md](streaming.md) for the full event contract.

## Approval dialogs over IPC

`ApprovalPolicy` is an async function, so a human-in-the-loop dialog is just a promise that resolves when the user clicks. The policy runs in main; the question goes to the renderer (or a native `dialog.showMessageBox`) and the answer comes back on a correlated channel:

```ts
// main process
import { ipcMain, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import type { ApprovalPolicy } from '@cubence/cube-agent-sdk'

export function rendererApprovalPolicy(win: BrowserWindow): ApprovalPolicy {
  return request =>
    new Promise(resolve => {
      const id = randomUUID()
      const channel = `agent:approval:${id}`
      const finish = (approved: boolean, reason: string): void => {
        ipcMain.removeAllListeners(channel)
        request.signal.removeEventListener('abort', onAbort)
        resolve({ approved, reason })
      }
      // request.signal aborts when the run is canceled: dismiss the dialog
      // and deny, or the policy promise leaks.
      const onAbort = (): void => {
        win.webContents.send('agent:approval:dismiss', { id })
        finish(false, 'run canceled')
      }
      request.signal.addEventListener('abort', onAbort, { once: true })
      ipcMain.once(channel, (_event, approved: boolean) => {
        finish(approved, approved ? 'user approved' : 'user rejected')
      })
      // Send only what the user needs to decide. request.call.arguments,
      // safety.scopes, and safety.businessReason can carry sensitive data;
      // request.signal is not clone-safe at all.
      win.webContents.send('agent:approval:ask', {
        id,
        tool: request.call.name,
        risk: request.risk,
        runId: request.runId,
      })
    })
}
```

The renderer shows the dialog and replies with `ipcRenderer.send('agent:approval:' + id, approved)`.

Behavior to design the UI around:

- **A denial rejects the whole run** with `approval_denied` — it is not fed back to the model. Treat it as an expected outcome in your error handling, not a failure.
- **The run waits as long as the dialog does.** There is no built-in approval timeout; if you want one, race the dialog against a timer that resolves `{ approved: false, reason: 'approval timed out' }`.
- Approval time is measured separately in telemetry (`toolTiming.approvalMs` on `after_tool` observations), so slow humans don't pollute your tool-execution metrics.

Compose the human policy with allowlists so routine calls skip the dialog — see [approvals.md](approvals.md).

## Errors across processes

Electron IPC serializes payloads with structured clone, and **`AgentError` instances do not survive it**: the clone arrives as a bare `Error` whose `name` is `"Error"`, keeping only `message` and `stack` — `code`, `category`, `toolName`, and `providerDiagnostics` are silently dropped, and `AgentError.is` returns `false` on it. Errors thrown from an `ipcMain.handle` handler fare even worse: the renderer receives a re-thrown `Error` carrying only the message text.

The rule: **branch on errors in main, ship fields, not instances.** Every field on `AgentError` is a clone-safe value (strings, numbers, and the plain `providerDiagnostics` object), so a payload built from them crosses intact:

```ts
// main process — shared with the renderer as a type-only import
import { AgentError, type AgentErrorCode, type ErrorCategory, type ProviderDiagnostics } from '@cubence/cube-agent-sdk'

export interface AgentErrorPayload {
  category: ErrorCategory | 'unknown'
  code: AgentErrorCode
  message: string
  toolName?: string
  providerDiagnostics?: ProviderDiagnostics
}

export function toAgentErrorPayload(error: unknown): AgentErrorPayload {
  const found = AgentError.from(error) // first AgentError in the cause chain
  if (found === undefined) {
    return { category: 'unknown', code: 'unknown', message: error instanceof Error ? error.message : String(error) }
  }
  return {
    category: found.category,
    code: found.code,
    message: found.message,
    ...(found.toolName !== undefined ? { toolName: found.toolName } : {}),
    ...(found.providerDiagnostics !== undefined ? { providerDiagnostics: found.providerDiagnostics } : {}),
  }
}
```

In the renderer, branch on the string code — codes are stable API:

```ts
// renderer
if (payload.code === 'approval_denied') showDeniedBanner()
else if (payload.category === 'model') showRetryButton(payload.providerDiagnostics?.retryAfter)
```

If renderer code shares utilities that expect `AgentError` values, rehydrate one — the core entry bundles cleanly in renderers: `new AgentError(payload.category as ErrorCategory, payload.code, payload.message)`. Within any single process, `AgentError.is(err, code)` is the right check (it walks the `cause` chain, like Go's `errors.Is`); it is `instanceof`-based, so it only ever works on the same side of the IPC boundary that threw. See [errors.md](errors.md) for the full code and category tables.

## Telemetry in the renderer

Observations are the one SDK output designed to be forwarded blindly. Every `Observation` field is plain JSON-safe data, and the sanitization contract guarantees no prompts, tool arguments, results, or credentials ever appear in one — so a live "agent activity" panel is a one-liner:

```ts
const agent = new Agent({
  model,
  observer: observation => {
    if (!win.isDestroyed()) win.webContents.send('agent:observation', observation)
  },
})
```

The renderer gets typed lifecycle records (`before_model`, `after_tool`, stream telemetry, token usage, tool timings, approval outcomes) with request-ID parent chaining, enough to render a full run tree. Do **not** build the same panel from hooks: hook events carry full message and tool payloads and belong in main. See [observability.md](observability.md).

## Custom fetch for proxied setups

Every built-in adapter, `createModel`, and the HTTP/SSE MCP transports accept a `fetch` override. In Electron main, the global `fetch` is Node's undici, which ignores OS proxy settings; Electron's `net.fetch` routes through Chromium's network stack instead — system proxies, PAC scripts, and the OS certificate store included:

```ts
import { net } from 'electron'
import { createModel } from '@cubence/cube-agent-sdk'

const model = createModel({
  apiType: 'anthropic_messages',
  apiKey: process.env.ANTHROPIC_API_KEY!,
  model: 'claude-sonnet-4-5',
  fetch: net.fetch.bind(net) as typeof fetch, // cast if your Electron types disagree
})
```

The same option covers header-injecting gateways (wrap `fetch`, add headers, delegate) and test doubles. For a gateway that only changes the host, prefer `baseUrl` — no custom fetch needed. MCP HTTP/SSE configs take the identical override (`MCPServerConfig.fetch`), so MCP traffic can ride the same proxy.

If you genuinely must run an agent **in a renderer** (e.g. everything already flows through a local proxy), the core entry works there — no `node:` imports — and the model's `fetch`/`baseUrl` can point at your local endpoint. Two hard constraints: streaming needs a real `Response` with a readable body, so an `ipcRenderer.invoke`-based fetch bridge cannot stream (a localhost proxy can), and the key question returns — whatever credential the renderer's fetch sends is renderer-readable. Running the agent in main remains the default answer.

## Session persistence under `userData`

`FileSessionStore` is the natural fit for `app.getPath('userData')`: one JSON file per session named `<encodeURIComponent(id)>.json`, atomic writes (temp file + rename), and mutations serialized per store, so a crash never leaves a torn file:

```ts
import { app } from 'electron'
import { join } from 'node:path'
import { AgentError, createSessionRecord, type SessionRecord } from '@cubence/cube-agent-sdk'
import { FileSessionStore } from '@cubence/cube-agent-sdk/node'

const store = new FileSessionStore(join(app.getPath('userData'), 'agent-sessions'))

// On window open: restore if a session exists, otherwise start fresh.
let record: SessionRecord | undefined
try {
  record = await store.loadSession(windowSessionId)
  agent.restore(record.snapshot)
} catch (error) {
  if (!AgentError.is(error, 'session_not_found')) throw error
}

// After each turn (or on window close): re-save, carrying the stored version.
record =
  record !== undefined
    ? await store.saveSession({ ...record, snapshot: agent.snapshot() })
    : await store.saveSession(createSessionRecord(windowSessionId, agent.snapshot()))
```

Details that bite in desktop apps:

- **Keep the record returned by `saveSession`.** Stores use optimistic versioning: a save must carry the stored version (it is then bumped), and a stale version rejects with `session_version_mismatch`. The re-save-the-returned-record pattern above handles it; two windows writing the same session ID will surface the conflict instead of silently clobbering each other. Passing `version: 0` means "overwrite whatever is stored".
- The root directory is created on first write, and a missing root reads as an empty store — no first-run setup code needed. `listSessions()` gives you the IDs for a session picker.
- **Snapshots are plaintext.** The full conversation is stored as readable JSON under the user's profile. `userData` is per-OS-user but not encrypted; if conversations are sensitive, encrypt before persisting (e.g. Electron's `safeStorage`) behind your own `SessionStore` implementation — the interface is five methods.
- Snapshots are wire-compatible with the Go SDK (v1/v2 formats) — see [sessions.md](sessions.md) for the format and migration story.

## Stdio MCP lifecycle tied to app quit

`startMCPClient` from `/node` spawns the MCP server as a child process (with `{ ...process.env, ...config.env }`). **Nothing reaps that subprocess for you** — if the app quits without `close()`, the server can outlive it. `close()` ends the child's stdin and sends `SIGTERM`, escalating to `SIGKILL` after two seconds, so shutdown is bounded but asynchronous. Tie it to `will-quit`:

```ts
import { app } from 'electron'
import { startMCPClient } from '@cubence/cube-agent-sdk/node'
import type { MCPClient } from '@cubence/cube-agent-sdk'

const mcpClients: MCPClient[] = []

mcpClients.push(
  await startMCPClient({
    name: 'filesystem',
    transport: 'stdio',
    command: 'mcp-filesystem',
    args: ['--root', app.getPath('documents')],
  }),
)

let mcpClosed = false
app.on('will-quit', event => {
  if (mcpClosed) return
  event.preventDefault()
  void Promise.allSettled(mcpClients.map(client => client.close())).then(() => {
    mcpClosed = true
    app.quit()
  })
})
```

`close()` is idempotent, so closing again on a second quit path is harmless. Runtime failure modes to plan for:

- If the server process dies mid-run, every in-flight call rejects with `mcp_process_exited` (the exit code or signal is in the message), and the SDK never retries `tools/call` — the affected tool call fails back to the model as a correctable tool message. Recovery means starting a **new** client and re-registering its bridged tools; the old client's `tools()` cache is dead with its process.
- `client.health()` is a cheap liveness probe (MCP `ping`) if you want a status indicator in the UI.
- Spawn servers at app startup or window creation — not per run. The handshake (`initialize` + `tools/list`) is work you want to pay once.

See [mcp.md](mcp.md) for transports, tool bridging, and `withToolSafety` wrapping.

## Caveats

- **One run at a time per agent.** Runs queue FIFO per agent; passing the *same* `AbortSignal` into a second concurrent run on one agent rejects with `run_active`, and aborting while queued rejects with `run_acquire`. Give each window/conversation its own `Agent` (or `fork()`), and never leak an undrained `AgentStream` — it holds the run slot.
- **Keep `contextIsolation` on.** Expose narrow, channel-specific functions via `contextBridge` in a preload script; never expose the `Agent`, the store, or raw `ipcRenderer` to page code.
- **The privacy boundary is yours to keep.** The SDK guarantees observations and error payloads are safe to display; hook events, `ApprovalRequest.call.arguments`, and raw tool results are not sanitized — forwarding them to a renderer (or renderer devtools logs) re-opens the hole the split exists to close.
- **Deltas are chatty.** Every provider chunk becomes one IPC message. That is fine for a chat pane; if you fan events out to several windows, coalesce deltas on a `requestAnimationFrame`-ish cadence in the renderer rather than throttling in main, so `finalMessage` semantics stay untouched.
