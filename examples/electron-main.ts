/**
 * Electron main-process blueprint — runs standalone with NO Electron installed
 * and NO API key.
 *
 * Electron itself is never imported: every Electron touchpoint (webContents.send,
 * approval dialogs, app.getPath('userData'), app quit) enters through the typed
 * `ElectronMainBridge` interface below. The exported functions are real SDK
 * wiring you can paste into a main process; the demo at the bottom drives them
 * with a console-backed bridge, a scripted model, and an inline stdio MCP
 * server, so the file exercises every pattern without keys or binaries.
 *
 * See docs/electron.md for the full guide.
 *
 * Run: node --experimental-strip-types examples/electron-main.ts
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  Agent,
  AgentError,
  createModel,
  createScriptedModel,
  createScriptedStreamModel,
  createSessionRecord,
  defineTool,
  type AgentErrorCode,
  type ApprovalPolicy,
  type ErrorCategory,
  type MCPClient,
  type Model,
  type Observer,
  type ProviderDiagnostics,
  type SessionRecord,
  type ToolRisk,
} from '@cubence/cube-agent-sdk'
import { FileSessionStore, startMCPClient } from '@cubence/cube-agent-sdk/node'

// ---------------------------------------------------------------------------
// The Electron surface this module needs.
//
// In a real main process, wire it to the electron module:
//
//   import { app, dialog, ipcMain } from 'electron'
//
//   const bridge: ElectronMainBridge = {
//     userDataPath: app.getPath('userData'),
//     sendToRenderer: (channel, payload) => win.webContents.send(channel, payload),
//     confirmToolCall: async question => {
//       // Either a native dialog in main…
//       const { response } = await dialog.showMessageBox(win, {
//         type: 'question',
//         buttons: ['Deny', 'Approve'],
//         message: `Allow tool "${question.toolName}" (risk: ${question.risk})?`,
//       })
//       return response === 1
//       // …or an IPC round-trip: send the question (WITHOUT the signal — it is
//       // not clone-safe) to the renderer and await its reply on a channel
//       // keyed by question.approvalId. Use question.signal in main to dismiss
//       // the dialog when the run is canceled.
//     },
//     onWillQuit: handler => {
//       let done = false
//       app.on('will-quit', event => {
//         if (done) return
//         event.preventDefault()
//         void handler().finally(() => {
//           done = true
//           app.quit()
//         })
//       })
//     },
//   }
// ---------------------------------------------------------------------------

/** One tool call awaiting a human decision. */
export interface ToolApprovalQuestion {
  /** Correlation id for dialog IPC round-trips. */
  approvalId: string
  toolName: string
  risk: ToolRisk
  agentId: string
  runId: string
  /**
   * Aborted when the run is canceled — dismiss the dialog then. Keep this in
   * main: AbortSignal does not survive structured clone, so never send it
   * over IPC.
   */
  signal: AbortSignal
}

/** The Electron pieces this module touches, kept injectable. */
export interface ElectronMainBridge {
  /** app.getPath('userData') — the per-user writable directory. */
  userDataPath: string
  /** webContents.send — fire-and-forget; payloads must be structured-clone safe. */
  sendToRenderer(channel: string, payload: unknown): void
  /** Ask the user to approve one tool call (renderer dialog or native dialog). */
  confirmToolCall(question: ToolApprovalQuestion): Promise<boolean>
  /** app.on('will-quit') with async support (preventDefault, await, quit again). */
  onWillQuit(handler: () => Promise<void>): void
}

// ------------------------------------------------------------------- models

/**
 * Build the provider model in main, where the key lives. Returns undefined
 * when no key is configured so callers can degrade gracefully.
 */
export function createMainProcessModel(): Model | undefined {
  const apiKey = process.env['ANTHROPIC_API_KEY']
  if (apiKey === undefined || apiKey === '') return undefined
  return createModel({
    apiType: 'anthropic_messages',
    apiKey,
    model: 'claude-sonnet-4-5',
    // For proxied setups, inject a custom fetch here — e.g. Electron's
    // proxy-aware net stack: fetch: net.fetch.bind(net)
  })
}

// ------------------------------------------------------- errors across IPC

/**
 * Plain, structured-clone-safe projection of an AgentError. Error INSTANCES
 * do not survive Electron IPC (a cloned AgentError degrades to a bare Error:
 * name becomes "Error" and code/category are dropped), so main extracts the
 * fields and ships this payload instead. Renderers branch on `payload.code`
 * — codes are stable API.
 */
export interface AgentErrorPayload {
  category: ErrorCategory | 'unknown'
  code: AgentErrorCode
  message: string
  toolName?: string
  runId?: string
  providerDiagnostics?: ProviderDiagnostics
}

/** Extract clone-safe fields from any error chain (AgentError.from analogue). */
export function toAgentErrorPayload(error: unknown): AgentErrorPayload {
  const found = AgentError.from(error)
  if (found === undefined) {
    return {
      category: 'unknown',
      code: 'unknown',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  return {
    category: found.category,
    code: found.code,
    message: found.message,
    ...(found.toolName !== undefined ? { toolName: found.toolName } : {}),
    ...(found.runId !== undefined ? { runId: found.runId } : {}),
    ...(found.providerDiagnostics !== undefined ? { providerDiagnostics: found.providerDiagnostics } : {}),
  }
}

// ---------------------------------------------------------------- approvals

/**
 * An ApprovalPolicy that routes every tool call to the user via the bridge.
 * Only names/risk/ids cross to the UI — never request.call.arguments or
 * safety scopes wholesale; both can carry sensitive application data.
 */
export function createRendererApprovalPolicy(bridge: ElectronMainBridge): ApprovalPolicy {
  let approvalSeq = 0
  return async request => {
    approvalSeq += 1
    const approved = await bridge.confirmToolCall({
      approvalId: `approval-${approvalSeq}`,
      toolName: request.call.name,
      risk: request.risk,
      agentId: request.agentId,
      runId: request.runId,
      signal: request.signal,
    })
    return { approved, reason: approved ? 'user approved' : 'user rejected' }
  }
}

// ------------------------------------------------------------ observability

/**
 * Forward sanitized telemetry to the renderer for a live activity panel.
 * Observations are plain JSON-safe data by design (ids, durations, hashes,
 * token counts — never prompts, arguments, or credentials), so they can be
 * sent over IPC verbatim. Hook events are NOT sanitized; keep those in main.
 */
export function createRendererObserver(bridge: ElectronMainBridge, channel = 'agent:observation'): Observer {
  return observation => {
    bridge.sendToRenderer(channel, observation)
  }
}

// ---------------------------------------------------------------- streaming

/** Wire shape for stream events forwarded to the renderer — all clone-safe. */
export type RendererStreamEvent =
  | { type: 'delta'; delta: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'tool_call_start'; toolName?: string }
  | { type: 'tool_call_done'; toolName?: string }
  | { type: 'done'; content: string }
  | { type: 'error'; error: AgentErrorPayload }
  | { type: 'aborted' }

/**
 * Run a streaming turn in main and forward each event to the renderer.
 * Exactly one terminal event reaches the renderer: 'done', 'error', or
 * 'aborted' (when the caller's signal cancels the run, the SDK stream ends
 * silently — the finally block turns that into an explicit event for the UI).
 */
export async function streamRunToRenderer(
  agent: Agent,
  input: string,
  bridge: ElectronMainBridge,
  options: { channel?: string; signal?: AbortSignal } = {},
): Promise<void> {
  const channel = options.channel ?? 'agent:stream'
  const send = (event: RendererStreamEvent): void => bridge.sendToRenderer(channel, event)
  const stream = agent.runStream(input, options.signal !== undefined ? { signal: options.signal } : {})
  let sawTerminal = false
  try {
    for await (const event of stream) {
      switch (event.type) {
        case 'delta':
        case 'thinking_delta':
          send({ type: event.type, delta: event.delta })
          break
        case 'tool_call_start':
        case 'tool_call_done':
          // StreamToolCallInfo is boundary metadata only — never arguments.
          send({ type: event.type, ...(event.toolCall.name !== undefined ? { toolName: event.toolCall.name } : {}) })
          break
        case 'done':
          sawTerminal = true
          send({ type: 'done', content: event.message.content })
          break
        case 'error':
          sawTerminal = true
          send({ type: 'error', error: toAgentErrorPayload(event.error) })
          break
        default:
          break // Ignore unknown event types (forward compatibility).
      }
    }
  } finally {
    if (!sawTerminal) send({ type: 'aborted' })
  }
}

// ----------------------------------------------------------------- sessions

/** Save/restore agent conversations under Electron's userData directory. */
export interface SessionHost {
  store: FileSessionStore
  /** Snapshot the agent and persist it, bumping the optimistic version. */
  save(agent: Agent, sessionId: string): Promise<SessionRecord>
  /** Restore a saved conversation into the agent; false when none exists. */
  restore(agent: Agent, sessionId: string): Promise<boolean>
}

export function createSessionHost(bridge: ElectronMainBridge): SessionHost {
  // One JSON file per session under userData; writes are atomic.
  const store = new FileSessionStore(join(bridge.userDataPath, 'agent-sessions'))
  // Track the last saved record per session so re-saves carry the stored
  // version (optimistic concurrency) instead of failing with
  // session_version_mismatch.
  const latest = new Map<string, SessionRecord>()
  return {
    store,
    async save(agent, sessionId) {
      const previous = latest.get(sessionId)
      const record =
        previous !== undefined
          ? { ...previous, snapshot: agent.snapshot() }
          : createSessionRecord(sessionId, agent.snapshot())
      const saved = await store.saveSession(record)
      latest.set(sessionId, saved)
      return saved
    },
    async restore(agent, sessionId) {
      try {
        const record = await store.loadSession(sessionId)
        latest.set(sessionId, record)
        agent.restore(record.snapshot)
        return true
      } catch (error) {
        if (AgentError.is(error, 'session_not_found')) return false
        throw error
      }
    },
  }
}

// -------------------------------------------------------------- MCP lifetime

/**
 * Track stdio MCP clients and close them all before the app quits. close()
 * ends the child's stdin and sends SIGTERM, escalating to SIGKILL after two
 * seconds — nothing reaps the subprocess for you, so this MUST be tied to
 * app quit or the server outlives the app.
 */
export function createMCPRegistry(bridge: ElectronMainBridge): {
  track(client: MCPClient): MCPClient
  closeAll(): Promise<void>
} {
  const clients = new Set<MCPClient>()
  const closeAll = async (): Promise<void> => {
    await Promise.allSettled([...clients].map(client => client.close()))
    clients.clear()
  }
  bridge.onWillQuit(closeAll)
  return {
    track(client) {
      clients.add(client)
      return client
    },
    closeAll,
  }
}

// ---------------------------------------------------------------------------
// Demo: drive every export with a console bridge. No Electron, no API key.
// ---------------------------------------------------------------------------

// A minimal MCP stdio server inlined via `node -e`: initialize handshake,
// empty tools/list, and ping. Stands in for a real server binary.
const FAKE_MCP_SERVER = `
const rl = require('node:readline').createInterface({ input: process.stdin })
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  const result = msg.method === 'initialize'
    ? { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'demo', version: '0.0.1' } }
    : msg.method === 'tools/list' ? { tools: [] } : {}
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n')
})
`

async function demo(): Promise<void> {
  const userDataPath = await mkdtemp(join(tmpdir(), 'electron-main-demo-'))
  const quitHandlers: Array<() => Promise<void>> = []

  // Console-backed stand-in for the Electron wiring shown at the top.
  const bridge: ElectronMainBridge = {
    userDataPath,
    sendToRenderer: (channel, payload) => {
      console.log(`[renderer <- ${channel}]`, JSON.stringify(payload))
    },
    confirmToolCall: async question => {
      const approved = question.risk === 'read'
      console.log(`[dialog] ${question.toolName} (risk: ${question.risk}) -> ${approved ? 'approve' : 'deny'}`)
      return approved
    },
    onWillQuit: handler => {
      quitHandlers.push(handler)
    },
  }

  // A real app calls createMainProcessModel(); the demo stays key-free.
  const liveModel = createMainProcessModel()
  console.log(
    liveModel !== undefined
      ? 'ANTHROPIC_API_KEY is set — a real app would use the live model.'
      : 'No ANTHROPIC_API_KEY — using scripted models (nothing else changes).',
  )

  // --- 1. Streaming a turn to the renderer over "IPC" ----------------------
  const streamModel = createScriptedStreamModel([
    {
      events: [
        { type: 'delta', delta: 'Hello ' },
        { type: 'delta', delta: 'from the main process.' },
        { type: 'done', message: { role: 'assistant', content: 'Hello from the main process.' } },
      ],
    },
  ])
  const chatAgent = new Agent({
    model: streamModel,
    id: 'chat',
    observer: createRendererObserver(bridge),
  })
  await streamRunToRenderer(chatAgent, 'Say hello.', bridge)

  // --- 2. Approval dialogs + error payloads across "IPC" -------------------
  const lookup = defineTool<{ account_id: string }>({
    name: 'lookup_account',
    description: 'Read account status',
    risk: 'read',
    parameters: {
      type: 'object',
      required: ['account_id'],
      properties: { account_id: { type: 'string', description: 'Account identifier' } },
    },
    execute: async args => `account ${args.account_id} is active`,
  })
  const wipe = defineTool({
    name: 'wipe_workspace',
    description: 'Delete all local workspace data',
    risk: 'destructive',
    parameters: { type: 'object', properties: {} },
    execute: async () => 'gone',
  })

  const toolModel = createScriptedModel([
    { response: { toolCalls: [{ id: '1', name: 'lookup_account', arguments: { account_id: 'a1' } }] } },
    { response: { message: { content: 'Account a1 is active.' } } },
    { response: { toolCalls: [{ id: '2', name: 'wipe_workspace', arguments: {} }] } },
  ])
  const workAgent = new Agent({
    model: toolModel,
    id: 'work',
    tools: [lookup, wipe],
    approvalPolicy: createRendererApprovalPolicy(bridge),
  })

  const reply = await workAgent.run('Check account a1.') // read tool -> approved
  console.log('[run] reply:', reply.content)

  try {
    await workAgent.run('Now wipe the workspace.') // destructive tool -> denied
  } catch (error) {
    // approval_denied is an expected policy outcome. Ship the FIELDS to the
    // renderer, never the Error instance (it would not survive the clone).
    bridge.sendToRenderer('agent:error', toAgentErrorPayload(error))
    console.log('[run] denied as expected:', AgentError.is(error, 'approval_denied'))
  }

  // --- 3. Session persistence under userData -------------------------------
  const sessions = createSessionHost(bridge)
  const saved = await sessions.save(workAgent, 'window-1')
  console.log(`[session] saved "window-1" v${saved.version} (${saved.snapshot.messages.length} messages)`)

  const restoredAgent = new Agent({ model: toolModel, id: 'work-restored' })
  const found = await sessions.restore(restoredAgent, 'window-1')
  console.log(`[session] restored: ${found} (${restoredAgent.messages().length} messages)`)

  const resaved = await sessions.save(restoredAgent, 'window-1') // version bumps
  console.log(`[session] re-saved v${resaved.version}`)
  console.log('[session] missing id restores as:', await sessions.restore(restoredAgent, 'no-such-window'))

  // --- 4. stdio MCP lifecycle tied to app quit ------------------------------
  const registry = createMCPRegistry(bridge)
  const mcp = registry.track(
    await startMCPClient({
      name: 'demo-server',
      transport: 'stdio',
      command: process.execPath, // the current Node binary
      args: ['-e', FAKE_MCP_SERVER],
    }),
  )
  await mcp.health()
  console.log('[mcp] connected:', mcp.name, mcp.serverInfo)

  // Simulate Electron's will-quit: run every registered shutdown handler.
  for (const handler of quitHandlers) await handler()
  console.log('[mcp] closed on quit')

  await rm(userDataPath, { recursive: true, force: true })
  console.log('demo complete')
}

demo().catch(err => {
  console.error(err)
  process.exit(1)
})
