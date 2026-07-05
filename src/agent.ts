/**
 * The Agent run loop: prompt assembly, context management, tool execution
 * with approval and safety guardrails, skills, compaction, streaming, and
 * subagents.
 *
 * Runs are serialized per agent (FIFO). Every lifecycle event notifies the
 * observer first (exceptions swallowed) and then the hooks in order; a hook
 * rejection aborts the run with AgentError("hook", "hook_rejected").
 */

import type {
  ActiveSkill,
  MCPServerMetadata,
  Message,
  Model,
  ModelRequest,
  ModelResponse,
  StreamEvent,
  StreamModel,
  StreamToolCallInfo,
  TokenCounter,
  TokenUsage,
  ToolCall,
  ToolDescriptor,
  ToolResult,
} from './types.js'
import { approxTokenCounter, isStreamModel } from './types.js'
import type { StreamTelemetry } from './observability/events.js'
import { AgentError, modelErrorSubcategoryFromError, providerDiagnosticsFromError } from './errors.js'
import { assertModelCapabilities } from './capabilities.js'
import type { ModelCapability } from './capabilities.js'
import type { Tool, ToolRisk } from './tools/tool.js'
import { toolDescriptorOf, toolRiskOf } from './tools/tool.js'
import { toolSchemaHash, validateToolArguments } from './tools/schema.js'
import { createToolLimiter, executeToolWithSafety, toolSafetyMetadataOf } from './tools/safety.js'
import type { ToolLimiter } from './tools/safety.js'
import { allowAllApproval } from './approval.js'
import type { ApprovalDecision, ApprovalPolicy } from './approval.js'
import type {
  AgentEvent,
  AgentEventType,
  Hook,
  Observer,
  RequestIDContext,
  RequestIDGenerator,
  ToolLifecycleTiming,
  ToolSafetyMetadata,
  TraceContext,
} from './observability/events.js'
import { observationFromEvent } from './observability/events.js'
import { estimateMessagesTokens, shouldCompact, summaryCompactor, validateCompactConfig } from './compaction.js'
import type { CompactConfig, Compactor } from './compaction.js'
import { cloneSkill, resolveActiveSkills, skillPromptSection } from './skills.js'
import type { Skill } from './skills.js'
import { createSessionSnapshot, validateSessionSnapshot } from './session.js'
import type { SessionSnapshot } from './session.js'
import { defaultRequestId, defaultRunId, generateRequestId, nextDefaultAgentId } from './internal/ids.js'

/** Construction options for {@link Agent}. */
export interface AgentOptions {
  model: Model
  /** Stable agent identifier; auto-assigned `agent-<n>` when omitted. */
  id?: string
  systemPrompt?: string
  /** Pre-loaded instruction texts appended to the system prompt. */
  instructions?: string[]
  /** Tool-executing rounds allowed per run. Default 4. */
  maxToolRounds?: number
  tools?: Tool[]
  /** Default {@link allowAllApproval}. */
  approvalPolicy?: ApprovalPolicy
  hooks?: Hook[]
  observer?: Observer
  compact?: CompactConfig
  /** Defaults to the summary compactor when `compact.maxTokens > 0`. */
  compactor?: Compactor
  tokenCounter?: TokenCounter
  skills?: Skill[]
  mcpServers?: MCPServerMetadata[]
  requestIdGenerator?: RequestIDGenerator
}

/** Per-run options for {@link Agent.run} and {@link Agent.runStream}. */
export interface RunOptions {
  signal?: AbortSignal
  /** Caller-provided run correlation ID; defaults to `<agent-id>-run-<n>`. */
  runId?: string
  /** Explicit skill names to activate for this run; unknown names fail the run. */
  skills?: string[]
  traceContext?: TraceContext
  /** Emit observer-only stream lifecycle observations (stream_* events). */
  streamObservations?: boolean
}

/** The handle returned by {@link Agent.runStream}. */
export type AgentStream = AsyncIterable<StreamEvent> & {
  /**
   * Resolves the final assistant message. Drains the stream internally if
   * nobody iterates; a concurrent `for await` consumer still receives every
   * event (the drain buffers events for the iterator instead of stealing
   * them).
   */
  finalMessage(): Promise<Message>
  /**
   * Ends the stream silently (no error event is produced) and releases the
   * provider stream and the run slot even if iteration never resumes.
   */
  abort(): void
}

/** Controls how a subagent is created and which capabilities it inherits. */
export interface SubagentOptions {
  /** Defaults to `<parent-id>-subagent-<n>`. */
  id?: string
  systemPrompt?: string
  /** Defaults to the parent's model. */
  model?: Model
  /** `true` for all parent tools, or a named subset (unknown names skipped). */
  inheritTools?: boolean | string[]
  /** `true` for all parent skills, or a named subset (unknown names skipped). */
  inheritSkills?: boolean | string[]
  inheritMCP?: boolean
  inheritHooks?: boolean
  extraTools?: Tool[]
  extraSkills?: Skill[]
}

/** A message sent from a subagent back to its parent. */
export interface SubagentMessage {
  from: string
  to: string
  message: Message
}

interface EventContext {
  runId: string
  trace: TraceContext | undefined
  /** Present on run-scoped contexts; surfaced to hooks via AgentEvent.signal. */
  signal?: AbortSignal
}

interface RunContext extends EventContext {
  signal: AbortSignal
  streamObservations: boolean
}

interface EventInput {
  type: AgentEventType
  requestId?: string
  parentRequestId?: string
  round?: number
  subagentId?: string
  toolName?: string
  toolRisk?: ToolRisk
  toolSchemaHash?: string
  toolSafety?: ToolSafetyMetadata
  skillName?: string
  durationMs?: number
  estimatedTokens?: number
  toolTiming?: ToolLifecycleTiming
  tokenUsage?: TokenUsage
  streamTelemetry?: StreamTelemetry
  approved?: boolean
  approvalReason?: string
  message?: Message
  toolCall?: ToolCall
  toolResult?: ToolResult
  error?: unknown
}

interface StreamRunState {
  final: Message | undefined
  error: unknown
}

interface StreamRoundContext {
  requestId: string
  parentRequestId: string | undefined
  round: number
  estimatedTokens: number
  started: number
}

function elapsedMs(started: number): number {
  return Math.max(1, Date.now() - started)
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Sanitized detail for an Agent-constructed error message. Only an SDK
 * AgentError found on the cause chain contributes text (AgentError messages
 * are sanitized by construction); raw cause text from custom models, tools,
 * hooks, and policies stays on the cause chain and never enters the message.
 */
function sanitizedDetail(cause: unknown): string {
  const found = AgentError.from(cause)
  return found !== undefined ? `: ${found.message}` : ''
}

/**
 * Joins an error's message with its cause-chain messages, mirroring Go's
 * wrapped-error printing. Used only for model-facing tool feedback, which is
 * message content (exempt from the telemetry sanitization invariant) and
 * must stay informative enough for the model to self-correct.
 */
function describeErrorChain(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    const text = current instanceof Error ? current.message : String(current)
    const trimmed = text.trim()
    if (trimmed !== '' && !parts.includes(trimmed)) parts.push(trimmed)
    current = current instanceof Error ? current.cause : undefined
  }
  return parts.join(': ')
}

function toUserMessage(input: string | Message): Message {
  if (typeof input === 'string') return { role: 'user', content: input }
  const cloned = structuredClone(input)
  if (!cloned.role) cloned.role = 'user'
  return cloned
}

function toolResultMessage(result: ToolResult): Message {
  return {
    role: 'tool',
    content: result.content,
    name: result.name,
    toolCallId: result.callId,
    ...(result.metadata !== undefined ? { metadata: structuredClone(result.metadata) } : {}),
  }
}

function activeSkillOf(skill: Skill): ActiveSkill {
  return {
    name: skill.name,
    instructions: skill.instructions,
    ...(skill.description !== undefined ? { description: skill.description } : {}),
  }
}

function sanitizeToolCallInfo(info: StreamToolCallInfo | undefined): StreamToolCallInfo {
  const out: StreamToolCallInfo = {}
  if (info?.id !== undefined) out.id = info.id
  if (info?.name !== undefined) out.name = info.name
  if (info?.index !== undefined) out.index = info.index
  return out
}

function traceErrorOptions(trace: TraceContext | undefined): { traceId?: string; spanId?: string; traceState?: string } {
  return {
    ...(trace?.traceId !== undefined ? { traceId: trace.traceId } : {}),
    ...(trace?.spanId !== undefined ? { spanId: trace.spanId } : {}),
    ...(trace?.traceState !== undefined ? { traceState: trace.traceState } : {}),
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

function linkAbortSignal(source: AbortSignal | undefined, controller: AbortController): () => void {
  if (source === undefined) return () => {}
  if (source.aborted) {
    controller.abort(source.reason)
    return () => {}
  }
  const onAbort = (): void => {
    controller.abort(source.reason)
  }
  source.addEventListener('abort', onAbort, { once: true })
  return () => {
    source.removeEventListener('abort', onAbort)
  }
}

class StreamTelemetryTracker {
  deltaCount = 0
  private byteCount = 0
  private timeToFirstTokenMs = 0
  private readonly encoder = new TextEncoder()

  constructor(private readonly started: number) {}

  record(delta: string): void {
    if (this.deltaCount === 0) this.timeToFirstTokenMs = elapsedMs(this.started)
    this.deltaCount += 1
    this.byteCount += this.encoder.encode(delta).length
  }

  snapshot(durationMs: number): StreamTelemetry {
    if (this.deltaCount === 0) {
      return { timeToFirstTokenMs: 0, deltaCount: 0, byteCount: 0, throughputBytesPerSecond: 0 }
    }
    return {
      timeToFirstTokenMs: this.timeToFirstTokenMs,
      deltaCount: this.deltaCount,
      byteCount: this.byteCount,
      throughputBytesPerSecond: durationMs > 0 && this.byteCount > 0 ? this.byteCount / (durationMs / 1000) : 0,
    }
  }
}

/**
 * An LLM agent: manages conversation context and drives the model/tool run
 * loop with approvals, hooks, observers, skills, compaction, and subagents.
 */
export class Agent {
  readonly id: string
  readonly model: Model

  #systemPrompt: string
  #instructions: string[]
  #maxToolRounds: number
  #tools = new Map<string, Tool>()
  #skills = new Map<string, Skill>()
  #persistentSkills = new Set<string>()
  #mcpServers: MCPServerMetadata[]
  #approvalPolicy: ApprovalPolicy
  #hooks: Hook[]
  #observer: Observer | undefined
  #compactConfig: CompactConfig | undefined
  #compactor: Compactor | undefined
  #tokenCounter: TokenCounter
  #requestIdGenerator: RequestIDGenerator | undefined
  #limiter: ToolLimiter = createToolLimiter()
  #history: Message[] = []
  #runSeq = 0
  #requestSeq = 0
  #runSlotHeld = false
  #runSlotQueue: Array<{ grant(): void }> = []
  #activeRunSignals = new WeakSet<AbortSignal>()
  #parent: Agent | undefined
  #subagents = new Map<string, Agent>()
  #parentInbox = new Map<string, SubagentMessage[]>()

  constructor(options: AgentOptions) {
    if (options === undefined || options.model === undefined || typeof options.model.generate !== 'function') {
      throw new AgentError('config', 'config', 'agent: a model with a generate method is required')
    }
    this.model = options.model
    const id = options.id?.trim()
    this.id = id !== undefined && id !== '' ? id : nextDefaultAgentId()
    this.#systemPrompt = options.systemPrompt ?? ''
    this.#instructions = [...(options.instructions ?? [])]
    this.#maxToolRounds =
      options.maxToolRounds !== undefined && options.maxToolRounds > 0 ? Math.floor(options.maxToolRounds) : 4
    for (const tool of options.tools ?? []) this.#registerTool(tool)
    for (const skill of options.skills ?? []) this.#registerSkill(skill)
    this.#mcpServers = structuredClone(options.mcpServers ?? [])
    this.#approvalPolicy = options.approvalPolicy ?? allowAllApproval
    this.#hooks = [...(options.hooks ?? [])]
    this.#observer = options.observer
    validateCompactConfig(options.compact)
    this.#compactConfig = options.compact !== undefined ? { ...options.compact } : undefined
    if (options.compactor !== undefined) {
      this.#compactor = options.compactor
    } else if (this.#compactConfig !== undefined && (this.#compactConfig.maxTokens ?? 0) > 0) {
      this.#compactor = summaryCompactor(
        this.#compactConfig.keepLast !== undefined ? { keepLast: this.#compactConfig.keepLast } : {},
      )
    }
    this.#tokenCounter = options.tokenCounter ?? approxTokenCounter
    this.#requestIdGenerator = options.requestIdGenerator
  }

  // ---------------------------------------------------------------- context

  /** Adds an existing message to the managed context (deep-copied). */
  appendMessage(message: Message): void {
    this.#history.push(structuredClone(message))
  }

  /** Returns a deep copy of the managed conversation context. */
  messages(): Message[] {
    return structuredClone(this.#history)
  }

  /** Clears the conversation context. Registries and policies are kept. */
  reset(): void {
    this.#history = []
  }

  /** Captures the context as a wire-compatible session snapshot. */
  snapshot(): SessionSnapshot {
    return createSessionSnapshot(this.#history)
  }

  /** Replaces the context from a validated snapshot (deep-copied). */
  restore(snapshot: SessionSnapshot): void {
    this.#history = validateSessionSnapshot(snapshot).messages
  }

  /** Creates a sibling agent with a copied context and shared registries. */
  fork(id?: string): Agent {
    const forked = new Agent({
      model: this.model,
      ...(id !== undefined ? { id } : {}),
      systemPrompt: this.#systemPrompt,
      instructions: [...this.#instructions],
      maxToolRounds: this.#maxToolRounds,
      tools: [...this.#tools.values()],
      skills: [...this.#skills.values()],
      approvalPolicy: this.#approvalPolicy,
      hooks: [...this.#hooks],
      tokenCounter: this.#tokenCounter,
      mcpServers: structuredClone(this.#mcpServers),
      ...(this.#observer !== undefined ? { observer: this.#observer } : {}),
      ...(this.#compactConfig !== undefined ? { compact: { ...this.#compactConfig } } : {}),
      ...(this.#compactor !== undefined ? { compactor: this.#compactor } : {}),
      ...(this.#requestIdGenerator !== undefined ? { requestIdGenerator: this.#requestIdGenerator } : {}),
    })
    forked.#history = structuredClone(this.#history)
    for (const name of this.#persistentSkills) forked.#persistentSkills.add(name)
    return forked
  }

  // ----------------------------------------------------------------- skills

  /** Persistently activates a registered skill for future runs. */
  activateSkill(name: string): void {
    const trimmed = name.trim()
    if (!this.#skills.has(trimmed)) {
      throw new AgentError('config', 'config', `unknown skill "${trimmed}"`, { agentId: this.id })
    }
    this.#persistentSkills.add(trimmed)
  }

  /** Removes a persistent skill activation. */
  deactivateSkill(name: string): void {
    this.#persistentSkills.delete(name.trim())
  }

  /** Reports whether the agent can activate a named skill. */
  hasSkill(name: string): boolean {
    return this.#skills.has(name.trim())
  }

  /** Returns copies of the persistently activated skills, in registration order. */
  activeSkills(): Skill[] {
    const skills: Skill[] = []
    for (const [name, skill] of this.#skills) {
      if (this.#persistentSkills.has(name)) skills.push(cloneSkill(skill))
    }
    return skills
  }

  /** Reports whether a tool with the given name is registered. */
  hasTool(name: string): boolean {
    return this.#tools.has(name.trim())
  }

  /** Returns a deep copy of the MCP server metadata forwarded to models. */
  mcpServers(): MCPServerMetadata[] {
    return structuredClone(this.#mcpServers)
  }

  // ------------------------------------------------------------------- runs

  /**
   * Appends the input to context, resolves skills, compacts if needed, and
   * drives model/tool rounds until a final assistant message.
   */
  async run(input: string | Message, options: RunOptions = {}): Promise<Message> {
    const runId = this.#resolveRunId(options.runId)
    const release = await this.#acquireRunSlot(runId, options.signal)
    const controller = new AbortController()
    const detach = linkAbortSignal(options.signal, controller)
    this.#activeRunSignals.add(controller.signal)
    const run: RunContext = {
      runId,
      signal: controller.signal,
      trace: options.traceContext,
      streamObservations: options.streamObservations === true,
    }
    try {
      return await this.#runToCompletion(run, input, options)
    } catch (cause) {
      throw this.#normalizeRunError(run, cause)
    } finally {
      this.#activeRunSignals.delete(controller.signal)
      detach()
      release()
    }
  }

  /**
   * Streams a run. The returned stream forwards provider events in real time
   * and produces exactly one terminal event (`done` or `error`); a caller
   * abort ends the stream silently. The run slot is held for the entire
   * stream lifetime; callers must drain, `break`, or `abort()`.
   */
  runStream(input: string | Message, options: RunOptions = {}): AgentStream {
    const controller = new AbortController()
    const state: StreamRunState = { final: undefined, error: undefined }
    const events = this.#streamEvents(input, options, controller, state)
    const agentId = this.id
    // All consumption goes through one shared single-flight pump over the
    // generator: pulled events land in a FIFO buffer served to the iterator,
    // and finalMessage() only drives the pump and watches for completion, so
    // a concurrent finalMessage() never steals events from a `for await`
    // consumer. Without a finalMessage() drain each `next()` still pulls
    // exactly one event, so backpressure is unchanged.
    const buffer: StreamEvent[] = []
    let consumerAttached = false
    let closed = false
    let finished = false
    let pump: Promise<void> | undefined
    const pull = (): Promise<void> => {
      pump ??= events.next().then(
        step => {
          pump = undefined
          if (step.done === true) {
            finished = true
            // Nobody ever iterated: drop the drained events.
            if (!consumerAttached) buffer.length = 0
          } else {
            buffer.push(step.value)
          }
        },
        (cause: unknown) => {
          pump = undefined
          finished = true
          throw cause
        },
      )
      return pump
    }
    const iterator: AsyncIterator<StreamEvent, void, unknown> = {
      async next(): Promise<IteratorResult<StreamEvent, void>> {
        consumerAttached = true
        for (;;) {
          if (closed) return { value: undefined, done: true }
          const buffered = buffer.shift()
          if (buffered !== undefined) return { value: buffered, done: false }
          if (finished) return { value: undefined, done: true }
          await pull()
        }
      },
      async return(): Promise<IteratorResult<StreamEvent, void>> {
        closed = true
        await events.return(undefined)
        return { value: undefined, done: true }
      },
    }
    return {
      [Symbol.asyncIterator]() {
        return iterator
      },
      async finalMessage(): Promise<Message> {
        for (;;) {
          if (finished) break
          try {
            await pull()
          } catch (cause) {
            if (state.error === undefined) state.error = cause
            break
          }
        }
        if (state.final !== undefined) return structuredClone(state.final)
        if (state.error !== undefined) throw state.error
        throw new AgentError('streaming', 'aborted', `agent ${agentId}: stream ended before a final assistant message`, {
          agentId,
        })
      },
      abort(): void {
        closed = true
        controller.abort(new DOMException('The agent stream was aborted', 'AbortError'))
        // Finalize the generator so its finally chain (provider stream
        // release, run slot release) runs even when the consumer never
        // resumes iteration. Abort the controller first so an in-flight
        // provider await unblocks; a serialized return() then runs the
        // generator's finally blocks (or completes a never-started
        // generator without acquiring anything).
        void events.return(undefined).then(undefined, () => {})
      },
    }
  }

  // -------------------------------------------------------------- subagents

  /** Creates a child agent with selected inherited capabilities. */
  spawnSubagent(options: SubagentOptions = {}): Agent {
    const requested = options.id?.trim()
    const id = requested !== undefined && requested !== '' ? requested : `${this.id}-subagent-${this.#subagents.size + 1}`
    if (this.#subagents.has(id)) {
      throw new AgentError('subagent', 'config', `subagent ${id}: already exists`, { agentId: this.id, subagentId: id })
    }
    const child = new Agent({
      model: options.model ?? this.model,
      id,
      systemPrompt: options.systemPrompt ?? this.#systemPrompt,
      maxToolRounds: this.#maxToolRounds,
      tools: [...selectByName(this.#tools, options.inheritTools), ...(options.extraTools ?? [])],
      skills: [...selectByName(this.#skills, options.inheritSkills), ...(options.extraSkills ?? [])],
      approvalPolicy: this.#approvalPolicy,
      tokenCounter: this.#tokenCounter,
      ...(this.#observer !== undefined ? { observer: this.#observer } : {}),
      ...(this.#compactConfig !== undefined ? { compact: { ...this.#compactConfig } } : {}),
      ...(this.#compactor !== undefined ? { compactor: this.#compactor } : {}),
      ...(this.#requestIdGenerator !== undefined ? { requestIdGenerator: this.#requestIdGenerator } : {}),
      ...(options.inheritHooks === true ? { hooks: [...this.#hooks] } : {}),
      ...(options.inheritMCP === true ? { mcpServers: structuredClone(this.#mcpServers) } : {}),
    })
    child.#parent = this
    this.#subagents.set(id, child)
    const context: EventContext = { runId: '', trace: undefined }
    const requestId = this.#nextRequestId(context, {
      eventType: 'subagent_message',
      operation: 'subagent.spawn',
      subagentId: id,
    })
    this.#emitDetached(context, { type: 'subagent_message', subagentId: id, requestId })
    return child
  }

  /** Returns the subagent with the given id, if it exists. */
  subagent(id: string): Agent | undefined {
    return this.#subagents.get(id)
  }

  /** Runs a subagent with a parent-provided message. */
  async sendMessageToSubagent(id: string, input: string | Message, options?: RunOptions): Promise<Message> {
    const context: EventContext = { runId: '', trace: undefined }
    const child = this.#subagents.get(id)
    const requestId = this.#nextRequestId(context, {
      eventType: 'subagent_message',
      operation: child !== undefined ? 'subagent.run' : 'subagent.lookup',
      subagentId: id,
    })
    if (child === undefined) {
      const error = new AgentError('subagent', 'subagent_not_found', `subagent ${id}: not found`, {
        agentId: this.id,
        subagentId: id,
        requestId,
      })
      await this.#emit(context, { type: 'subagent_message', subagentId: id, requestId, error })
      throw error
    }
    const started = Date.now()
    let response: Message
    try {
      response = await child.run(input, options)
    } catch (cause) {
      await this.#emit(context, {
        type: 'subagent_message',
        subagentId: id,
        requestId,
        durationMs: elapsedMs(started),
        error: cause,
      })
      throw cause
    }
    await this.#emit(context, {
      type: 'subagent_message',
      subagentId: id,
      requestId,
      durationMs: elapsedMs(started),
      message: structuredClone(response),
    })
    return response
  }

  /** Records a message in the parent's inbox. Fails when the agent has no parent. */
  async sendToParent(content: string): Promise<void> {
    const parent = this.#parent
    if (parent === undefined) {
      throw new AgentError('subagent', 'config', `agent ${this.id}: has no parent agent`, { agentId: this.id })
    }
    const message: Message = { role: 'assistant', content }
    parent.#recordSubagentMessage({ from: this.id, to: parent.id, message })
    const context: EventContext = { runId: '', trace: undefined }
    const requestId = parent.#nextRequestId(context, {
      eventType: 'subagent_message',
      operation: 'subagent.parent',
      subagentId: this.id,
    })
    await parent.#emit(context, {
      type: 'subagent_message',
      subagentId: this.id,
      requestId,
      message: structuredClone(message),
    })
  }

  /** Returns and clears messages sent by subagents (read-once). */
  drainSubagentMessages(id?: string): SubagentMessage[] {
    if (id !== undefined) {
      const list = this.#parentInbox.get(id) ?? []
      this.#parentInbox.delete(id)
      return structuredClone(list)
    }
    const all: SubagentMessage[] = []
    for (const list of this.#parentInbox.values()) all.push(...list)
    this.#parentInbox.clear()
    return structuredClone(all)
  }

  // ----------------------------------------------------------- registration

  #registerTool(tool: Tool): void {
    const name = tool.name?.trim()
    if (name === undefined || name === '') {
      throw new AgentError('config', 'config', 'agent: tool name is required')
    }
    this.#tools.set(name, tool)
  }

  #registerSkill(skill: Skill): void {
    const name = skill.name?.trim()
    if (name === undefined || name === '') {
      throw new AgentError('config', 'config', 'agent: skill name is required')
    }
    this.#skills.set(name, name === skill.name ? skill : { ...skill, name })
  }

  // ------------------------------------------------------- run serialization

  #resolveRunId(runId: string | undefined): string {
    const trimmed = runId?.trim()
    if (trimmed !== undefined && trimmed !== '') return trimmed
    this.#runSeq += 1
    return defaultRunId(this.id, this.#runSeq)
  }

  #acquireRunSlot(runId: string, signal: AbortSignal | undefined): Promise<() => void> {
    if (signal !== undefined && this.#activeRunSignals.has(signal)) {
      return Promise.reject(
        new AgentError('config', 'run_active', `agent ${this.id}: a run is already active on this agent`, {
          agentId: this.id,
          runId,
          operation: 'run.acquire',
        }),
      )
    }
    if (signal?.aborted) {
      return Promise.reject(this.#runAcquireError(runId, signal.reason))
    }
    if (!this.#runSlotHeld) {
      this.#runSlotHeld = true
      return Promise.resolve(this.#createRelease())
    }
    return new Promise<() => void>((resolve, reject) => {
      const entry = {
        grant: (): void => {
          cleanup()
          resolve(this.#createRelease())
        },
      }
      const onAbort = (): void => {
        const index = this.#runSlotQueue.indexOf(entry)
        if (index >= 0) this.#runSlotQueue.splice(index, 1)
        reject(this.#runAcquireError(runId, signal?.reason))
      }
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#runSlotQueue.push(entry)
    })
  }

  #createRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.#runSlotQueue.shift()
      if (next !== undefined) next.grant()
      else this.#runSlotHeld = false
    }
  }

  #runAcquireError(runId: string, cause: unknown): AgentError {
    return new AgentError('config', 'run_acquire', `agent ${this.id}: run aborted before acquiring the run slot`, {
      agentId: this.id,
      runId,
      operation: 'run.acquire',
      ...(cause !== undefined ? { cause } : {}),
    })
  }

  #normalizeRunError(run: RunContext, cause: unknown): unknown {
    if (!run.signal.aborted) return cause
    const found = AgentError.from(cause)
    if (found !== undefined && found.code === 'aborted') return cause
    return new AgentError(found?.category ?? 'config', 'aborted', `agent ${this.id}: run aborted`, {
      cause,
      agentId: this.id,
      runId: run.runId,
      ...traceErrorOptions(run.trace),
    })
  }

  #abortedError(run: RunContext): AgentError {
    return new AgentError('config', 'aborted', `agent ${this.id}: run aborted`, {
      agentId: this.id,
      runId: run.runId,
      ...traceErrorOptions(run.trace),
    })
  }

  // ---------------------------------------------------------- non-stream run

  async #runToCompletion(run: RunContext, input: string | Message, options: RunOptions): Promise<Message> {
    this.#assertCapabilities('run', false)
    const userMessage = toUserMessage(input)
    this.#history.push(userMessage)
    const activeSkills = await this.#activateRunSkills(run, userMessage, options)
    await this.#maybeCompact(run, 1, undefined)

    let previousRequestId: string | undefined
    for (let round = 1; ; round += 1) {
      if (run.signal.aborted) throw this.#abortedError(run)
      const parentSpread = previousRequestId !== undefined ? { parentRequestId: previousRequestId } : {}
      const request = this.#buildModelRequest(activeSkills)
      const requestId = this.#nextRequestId(run, {
        eventType: 'before_model',
        operation: 'model.generate',
        round,
        ...parentSpread,
      })
      const estimatedTokens = this.#estimateRequestTokens(request)
      await this.#emit(run, { type: 'before_model', requestId, round, estimatedTokens, ...parentSpread })
      const started = Date.now()
      let response: ModelResponse
      try {
        response = await this.model.generate(request, { signal: run.signal })
      } catch (cause) {
        const error = this.#wrapModelError(run, cause, 'model.generate', requestId, previousRequestId, round)
        await this.#emit(run, {
          type: 'after_model',
          requestId,
          round,
          durationMs: elapsedMs(started),
          estimatedTokens,
          error,
          ...parentSpread,
        })
        throw error
      }
      const durationMs = elapsedMs(started)
      const message = structuredClone(response.message)
      if (!message.role) message.role = 'assistant'
      const toolCalls = structuredClone(response.toolCalls ?? [])
      await this.#emit(run, {
        type: 'after_model',
        requestId,
        round,
        durationMs,
        estimatedTokens,
        message,
        ...(response.usage !== undefined ? { tokenUsage: { ...response.usage } } : {}),
        ...parentSpread,
      })

      if (toolCalls.length === 0) {
        this.#history.push(message)
        return structuredClone(message)
      }
      if (round > this.#maxToolRounds) {
        throw new AgentError(
          'tool',
          'max_tool_rounds_exceeded',
          `agent ${this.id}: max tool rounds ${this.#maxToolRounds} exceeded`,
          {
            agentId: this.id,
            runId: run.runId,
            requestId,
            round,
            ...parentSpread,
            ...traceErrorOptions(run.trace),
          },
        )
      }
      message.toolCalls = toolCalls
      this.#history.push(structuredClone(message))
      for (const call of toolCalls) {
        let result: ToolResult
        try {
          result = await this.#executeTool(run, call, round, requestId)
        } catch (cause) {
          const feedback = this.#toolErrorFeedback(run, call, cause)
          if (feedback === undefined) throw cause
          this.#history.push(feedback)
          continue
        }
        this.#history.push(toolResultMessage(result))
      }
      await this.#maybeCompact(run, round, requestId)
      previousRequestId = requestId
    }
  }

  async #activateRunSkills(run: RunContext, userMessage: Message, options: RunOptions): Promise<Skill[]> {
    const { skills, cleanedInput } = resolveActiveSkills(
      userMessage.content,
      [...this.#skills.values()],
      this.#persistentSkills,
      options.skills ?? [],
    )
    if (cleanedInput !== userMessage.content) userMessage.content = cleanedInput
    for (const skill of skills) {
      await this.#emit(run, { type: 'skill_activated', skillName: skill.name })
    }
    return skills
  }

  // -------------------------------------------------------------- streaming

  async *#streamEvents(
    input: string | Message,
    options: RunOptions,
    controller: AbortController,
    state: StreamRunState,
  ): AsyncGenerator<StreamEvent, void, unknown> {
    const runId = this.#resolveRunId(options.runId)
    let release: () => void
    try {
      release = await this.#acquireRunSlot(runId, options.signal)
    } catch (cause) {
      state.error = cause
      throw cause
    }
    const detach = linkAbortSignal(options.signal, controller)
    const signal = controller.signal
    this.#activeRunSignals.add(signal)
    const run: RunContext = {
      runId,
      signal,
      trace: options.traceContext,
      streamObservations: options.streamObservations === true,
    }
    try {
      yield* this.#streamBody(run, input, options, state)
    } catch (cause) {
      if (state.error === undefined) state.error = cause
      throw cause
    } finally {
      this.#activeRunSignals.delete(signal)
      detach()
      controller.abort(new DOMException('The agent stream was released', 'AbortError'))
      release()
    }
  }

  async *#streamBody(
    run: RunContext,
    input: string | Message,
    options: RunOptions,
    state: StreamRunState,
  ): AsyncGenerator<StreamEvent, void, unknown> {
    // Capability and streaming prechecks run before the user message is
    // appended so a failed precheck leaves the context untouched.
    this.#assertCapabilities('run_stream', true)
    if (!isStreamModel(this.model)) {
      const requestId = this.#nextRequestId(run, {
        eventType: 'after_model',
        operation: 'stream.unsupported',
        round: 1,
      })
      const error = new AgentError('streaming', 'streaming_unsupported', `agent ${this.id}: model does not support streaming`, {
        agentId: this.id,
        runId: run.runId,
        requestId,
        round: 1,
        ...traceErrorOptions(run.trace),
      })
      // Streaming rejection happens before normal model hooks can run, so it
      // is recorded through observer-only telemetry without mutating context.
      this.#observe(run, { type: 'after_model', requestId, round: 1, error })
      this.#observeStream(run, { type: 'stream_error', requestId, round: 1, error })
      throw error
    }
    const streamModel: StreamModel = this.model
    const userMessage = toUserMessage(input)
    this.#history.push(userMessage)
    let activeSkills: Skill[]
    try {
      activeSkills = await this.#activateRunSkills(run, userMessage, options)
      await this.#maybeCompact(run, 1, undefined)
    } catch (cause) {
      // Failures after the user message is appended are part of the run
      // proper: surface them as the single terminal error event, exactly
      // like the identical skill/hook/compaction failures after a tool
      // round (invariant 10). A caller abort still ends silently.
      if (run.signal.aborted) return
      state.error = cause
      yield { type: 'error', error: cause }
      return
    }

    let previousRequestId: string | undefined
    for (let round = 1; ; round += 1) {
      if (run.signal.aborted) return
      const parentSpread = previousRequestId !== undefined ? { parentRequestId: previousRequestId } : {}
      const request = this.#buildModelRequest(activeSkills)
      const requestId = this.#nextRequestId(run, {
        eventType: 'before_model',
        operation: 'model.stream',
        round,
        ...parentSpread,
      })
      const estimatedTokens = this.#estimateRequestTokens(request)
      const started = Date.now()
      const roundContext: StreamRoundContext = {
        requestId,
        parentRequestId: previousRequestId,
        round,
        estimatedTokens,
        started,
      }
      const tracker = new StreamTelemetryTracker(started)

      try {
        await this.#emit(run, { type: 'before_model', requestId, round, estimatedTokens, ...parentSpread })
      } catch (cause) {
        const terminal = await this.#streamFailure(run, state, roundContext, tracker, cause, false)
        if (terminal !== undefined) yield terminal
        return
      }
      this.#observeStream(run, { type: 'stream_start', requestId, round, estimatedTokens, ...parentSpread })

      let iterator: AsyncIterator<StreamEvent>
      try {
        iterator = streamModel.stream(request, { signal: run.signal })[Symbol.asyncIterator]()
      } catch (cause) {
        const terminal = await this.#streamFailure(run, state, roundContext, tracker, cause, true)
        if (terminal !== undefined) yield terminal
        return
      }

      let assembled = ''
      let pendingToolMessage: Message | undefined
      try {
        streamLoop: for (;;) {
          if (run.signal.aborted) return
          let step: IteratorResult<StreamEvent>
          try {
            step = await iterator.next()
          } catch (cause) {
            const terminal = await this.#streamFailure(run, state, roundContext, tracker, cause, true)
            if (terminal !== undefined) yield terminal
            return
          }
          if (step.done === true) {
            const cause = new AgentError('model', 'model_error', `agent ${this.id}: model stream ended without a terminal event`, {
              agentId: this.id,
              runId: run.runId,
              requestId,
              round,
              operation: 'model.stream',
              modelErrorSubcategory: 'decode_error',
              ...traceErrorOptions(run.trace),
            })
            const terminal = await this.#streamFailure(run, state, roundContext, tracker, cause, true)
            if (terminal !== undefined) yield terminal
            return
          }
          const event = step.value
          switch (event.type) {
            case 'delta': {
              tracker.record(event.delta)
              if (tracker.deltaCount === 1) {
                const durationMs = elapsedMs(started)
                this.#observeStream(run, {
                  type: 'stream_first_delta',
                  requestId,
                  round,
                  estimatedTokens,
                  durationMs,
                  streamTelemetry: tracker.snapshot(durationMs),
                  ...parentSpread,
                })
              }
              assembled += event.delta
              if (run.signal.aborted) return
              yield { type: 'delta', delta: event.delta }
              break
            }
            case 'thinking_delta': {
              // Thinking deltas are caller-visible reasoning text but never
              // part of the assistant message committed to context.
              if (run.signal.aborted) return
              yield { type: 'thinking_delta', delta: event.delta }
              break
            }
            case 'tool_call_start':
            case 'tool_call_done': {
              if (run.signal.aborted) return
              yield { type: event.type, toolCall: sanitizeToolCallInfo(event.toolCall) }
              break
            }
            case 'done': {
              const message = structuredClone(event.message)
              if (!message.role) message.role = 'assistant'
              if (message.content === '' && assembled !== '') message.content = assembled
              const durationMs = elapsedMs(started)
              const usage = event.usage
              try {
                await this.#emit(run, {
                  type: 'after_model',
                  requestId,
                  round,
                  durationMs,
                  estimatedTokens,
                  streamTelemetry: tracker.snapshot(durationMs),
                  message,
                  ...(usage !== undefined ? { tokenUsage: { ...usage } } : {}),
                  ...parentSpread,
                })
              } catch (cause) {
                const terminal = await this.#streamFailure(run, state, roundContext, tracker, cause, false)
                if (terminal !== undefined) yield terminal
                return
              }
              this.#observeStream(run, {
                type: 'stream_done',
                requestId,
                round,
                durationMs,
                estimatedTokens,
                streamTelemetry: tracker.snapshot(durationMs),
                ...(usage !== undefined ? { tokenUsage: { ...usage } } : {}),
                ...parentSpread,
              })
              if (run.signal.aborted) return
              if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
                // A done event with tool calls is an internal control point,
                // not the final streamed answer: swallow it and run tools.
                pendingToolMessage = message
                break streamLoop
              }
              yield {
                type: 'done',
                message: structuredClone(message),
                ...(usage !== undefined ? { usage: { ...usage } } : {}),
                ...(event.finish !== undefined ? { finish: { ...event.finish } } : {}),
              }
              // Commit only after the consumer received the final done event
              // so breaking or aborting never persists the message.
              this.#history.push(structuredClone(message))
              state.final = structuredClone(message)
              return
            }
            case 'error': {
              const cause = event.error ?? new Error('model stream reported an error')
              const terminal = await this.#streamFailure(run, state, roundContext, tracker, cause, true)
              if (terminal !== undefined) yield terminal
              return
            }
            default: {
              // Unknown provider event types are forwarded untouched so
              // consumers can stay forward-compatible.
              if (run.signal.aborted) return
              yield structuredClone(event)
              break
            }
          }
        }
      } finally {
        const releaseStream = iterator.return
        if (releaseStream !== undefined) {
          try {
            await releaseStream.call(iterator)
          } catch {
            // The provider stream is being released; failures are irrelevant.
          }
        }
      }

      if (run.signal.aborted || pendingToolMessage === undefined) return
      if (round > this.#maxToolRounds) {
        const cause = new AgentError(
          'tool',
          'max_tool_rounds_exceeded',
          `agent ${this.id}: max tool rounds ${this.#maxToolRounds} exceeded`,
          { agentId: this.id, runId: run.runId, requestId, round, ...traceErrorOptions(run.trace) },
        )
        const terminal = await this.#streamFailure(run, state, roundContext, tracker, cause, false)
        if (terminal !== undefined) yield terminal
        return
      }
      this.#history.push(structuredClone(pendingToolMessage))
      for (const call of pendingToolMessage.toolCalls ?? []) {
        let result: ToolResult
        try {
          result = await this.#executeTool(run, call, round, requestId)
        } catch (cause) {
          const feedback = this.#toolErrorFeedback(run, call, cause)
          if (feedback !== undefined) {
            this.#history.push(feedback)
            continue
          }
          const terminal = await this.#streamFailure(run, state, roundContext, tracker, cause, false)
          if (terminal !== undefined) yield terminal
          return
        }
        if (run.signal.aborted) return
        this.#history.push(toolResultMessage(result))
      }
      try {
        await this.#maybeCompact(run, round, requestId)
      } catch (cause) {
        const terminal = await this.#streamFailure(run, state, roundContext, tracker, cause, false)
        if (terminal !== undefined) yield terminal
        return
      }
      previousRequestId = requestId
    }
  }

  /**
   * Converts a mid-stream failure into the single terminal error event, or
   * undefined when the run signal aborted (silent end). Emits `after_model`
   * with the error when `emitAfterModel` is set and the failure is not a
   * hook rejection (hooks cannot be re-entered to report their own failure).
   */
  async #streamFailure(
    run: RunContext,
    state: StreamRunState,
    roundContext: StreamRoundContext,
    tracker: StreamTelemetryTracker,
    cause: unknown,
    emitAfterModel: boolean,
  ): Promise<StreamEvent | undefined> {
    if (run.signal.aborted) return undefined
    const parentSpread =
      roundContext.parentRequestId !== undefined ? { parentRequestId: roundContext.parentRequestId } : {}
    let error: unknown =
      AgentError.from(cause) !== undefined
        ? cause
        : this.#wrapModelError(run, cause, 'model.stream', roundContext.requestId, roundContext.parentRequestId, roundContext.round)
    const durationMs = elapsedMs(roundContext.started)
    if (emitAfterModel && AgentError.from(error)?.category !== 'hook') {
      try {
        await this.#emit(run, {
          type: 'after_model',
          requestId: roundContext.requestId,
          round: roundContext.round,
          durationMs,
          estimatedTokens: roundContext.estimatedTokens,
          streamTelemetry: tracker.snapshot(durationMs),
          error,
          ...parentSpread,
        })
      } catch (hookCause) {
        error = hookCause
      }
    }
    this.#observeStream(run, {
      type: 'stream_error',
      requestId: roundContext.requestId,
      round: roundContext.round,
      durationMs,
      estimatedTokens: roundContext.estimatedTokens,
      streamTelemetry: tracker.snapshot(durationMs),
      error,
      ...parentSpread,
    })
    if (run.signal.aborted) return undefined
    state.error = error
    return { type: 'error', error }
  }

  // ------------------------------------------------------------------ tools

  async #executeTool(run: RunContext, call: ToolCall, round: number, parentRequestId: string): Promise<ToolResult> {
    const requestId = this.#nextRequestId(run, {
      eventType: 'before_approval',
      operation: 'tool.call',
      round,
      parentRequestId,
      toolName: call.name,
    })
    const started = Date.now()
    const timing: ToolLifecycleTiming = { validationMs: 0, approvalMs: 0, executionMs: 0 }
    const estimatedTokens = this.#estimateToolCallTokens(call)
    const chain = { requestId, parentRequestId, round }

    const tool = this.#tools.get(call.name)
    if (tool === undefined) {
      const error = new AgentError('tool', 'tool_not_found', `tool ${call.name}: not found`, {
        agentId: this.id,
        runId: run.runId,
        toolName: call.name,
        requestId,
        parentRequestId,
        round,
        ...traceErrorOptions(run.trace),
      })
      await this.#emit(run, {
        type: 'after_tool',
        toolName: call.name,
        toolRisk: 'unspecified',
        ...chain,
        durationMs: elapsedMs(started),
        estimatedTokens,
        toolTiming: { ...timing },
        toolCall: structuredClone(call),
        error,
      })
      throw error
    }

    const risk = toolRiskOf(tool)
    const safetyMetadata = toolSafetyMetadataOf(tool)
    const schemaHash = toolSchemaHash(toolDescriptorOf(tool))
    const toolFields = {
      toolName: call.name,
      toolRisk: risk,
      ...(schemaHash !== '' ? { toolSchemaHash: schemaHash } : {}),
      ...(safetyMetadata !== undefined ? { toolSafety: safetyMetadata } : {}),
      ...chain,
    }
    const errorContext = {
      agentId: this.id,
      runId: run.runId,
      toolName: call.name,
      requestId,
      parentRequestId,
      round,
      ...traceErrorOptions(run.trace),
    }

    if (tool.parameters !== undefined) {
      const validationStarted = Date.now()
      try {
        validateToolArguments(tool.name, tool.parameters, call.arguments)
      } catch (cause) {
        timing.validationMs = elapsedMs(validationStarted)
        await this.#emit(run, {
          type: 'after_tool',
          ...toolFields,
          durationMs: elapsedMs(started),
          estimatedTokens,
          toolTiming: { ...timing },
          toolCall: structuredClone(call),
          error: cause,
        })
        throw cause
      }
      timing.validationMs = elapsedMs(validationStarted)
    }

    // Approval events carry a redacted tool call: id and name only.
    const redactedCall = (): ToolCall => ({ id: call.id, name: call.name, arguments: {} })
    await this.#emit(run, { type: 'before_approval', ...toolFields, estimatedTokens, toolCall: redactedCall() })

    const approvalStarted = Date.now()
    let decision: ApprovalDecision
    try {
      decision = await this.#approvalPolicy({
        agentId: this.id,
        runId: run.runId,
        call: structuredClone(call),
        risk,
        safety: structuredClone(tool.safety ?? {}),
        signal: run.signal,
      })
    } catch (cause) {
      timing.approvalMs = elapsedMs(approvalStarted)
      const error = new AgentError('approval', 'approval_denied', `tool ${call.name}: approval policy failed${sanitizedDetail(cause)}`, {
        cause,
        ...errorContext,
      })
      await this.#emit(run, {
        type: 'after_approval',
        ...toolFields,
        durationMs: timing.approvalMs,
        estimatedTokens,
        approved: false,
        toolCall: redactedCall(),
        error,
      })
      await this.#emit(run, {
        type: 'after_tool',
        ...toolFields,
        durationMs: elapsedMs(started),
        estimatedTokens,
        toolTiming: { ...timing },
        toolCall: structuredClone(call),
        error,
      })
      throw error
    }
    timing.approvalMs = elapsedMs(approvalStarted)
    const approved = decision.approved === true
    const reasonSpread = decision.reason !== undefined ? { approvalReason: decision.reason } : {}
    if (!approved) {
      const error = new AgentError(
        'approval',
        'approval_denied',
        `tool ${call.name}: approval denied${decision.reason !== undefined && decision.reason !== '' ? `: ${decision.reason}` : ''}`,
        errorContext,
      )
      await this.#emit(run, {
        type: 'after_approval',
        ...toolFields,
        durationMs: timing.approvalMs,
        estimatedTokens,
        approved: false,
        ...reasonSpread,
        toolCall: redactedCall(),
        error,
      })
      await this.#emit(run, {
        type: 'after_tool',
        ...toolFields,
        durationMs: elapsedMs(started),
        estimatedTokens,
        toolTiming: { ...timing },
        toolCall: structuredClone(call),
        error,
      })
      throw error
    }
    await this.#emit(run, {
      type: 'after_approval',
      ...toolFields,
      durationMs: timing.approvalMs,
      estimatedTokens,
      approved: true,
      ...reasonSpread,
      toolCall: redactedCall(),
    })

    await this.#emit(run, { type: 'before_tool', ...toolFields, estimatedTokens, toolCall: structuredClone(call) })
    const executionStarted = Date.now()
    let result: ToolResult | undefined
    let failure: AgentError | undefined
    try {
      result = await executeToolWithSafety(
        tool,
        structuredClone(call),
        { call: structuredClone(call), signal: run.signal, agentId: this.id, runId: run.runId },
        this.#limiter,
        this.#activeRunSignals,
      )
    } catch (cause) {
      const found = AgentError.from(cause)
      failure =
        found !== undefined && found === cause
          ? found
          : new AgentError('tool', 'tool_execution', `tool ${call.name}: execution failed${sanitizedDetail(cause)}`, {
              cause,
              ...errorContext,
            })
    }
    timing.executionMs = elapsedMs(executionStarted)
    await this.#emit(run, {
      type: 'after_tool',
      ...toolFields,
      durationMs: elapsedMs(started),
      estimatedTokens: this.#estimateToolCallTokens(call, result),
      toolTiming: { ...timing },
      toolCall: structuredClone(call),
      ...(result !== undefined ? { toolResult: structuredClone(result) } : {}),
      ...(failure !== undefined ? { error: failure } : {}),
    })
    if (failure !== undefined) throw failure
    return result!
  }

  /**
   * Model-correctable tool failures become a normal tool feedback message;
   * approval and hook failures — and any failure after the run signal
   * aborted — stay terminal (verified against Go toolErrorFeedbackResult).
   */
  #toolErrorFeedback(run: RunContext, call: ToolCall, error: unknown): Message | undefined {
    if (run.signal.aborted) return undefined
    const category = AgentError.from(error)?.category
    if (category === 'approval' || category === 'hook') return undefined
    return {
      role: 'tool',
      name: call.name,
      toolCallId: call.id,
      content: `Tool call failed: ${describeErrorChain(error)}. Fix the arguments or choose another approach.`,
    }
  }

  // ------------------------------------------------------------- compaction

  async #maybeCompact(run: RunContext, round: number, parentRequestId: string | undefined): Promise<void> {
    const config = this.#compactConfig
    const compactor = this.#compactor
    if (config === undefined || compactor === undefined) return
    if (!shouldCompact(this.#history, config, this.#tokenCounter)) return
    const total = estimateMessagesTokens(this.#history, this.#tokenCounter)
    const parentSpread = parentRequestId !== undefined ? { parentRequestId } : {}
    const requestId = this.#nextRequestId(run, {
      eventType: 'before_compact',
      operation: 'compact.context',
      round,
      ...parentSpread,
    })
    await this.#emit(run, { type: 'before_compact', requestId, round, estimatedTokens: total, ...parentSpread })
    const started = Date.now()
    let compacted: Message[]
    try {
      compacted = await compactor(structuredClone(this.#history), { agentId: this.id, signal: run.signal })
    } catch (cause) {
      const found = AgentError.from(cause)
      const error =
        found !== undefined && found.category === 'compact'
          ? cause
          : new AgentError('compact', 'compact_failed', `agent ${this.id}: compaction failed`, {
              cause,
              agentId: this.id,
              runId: run.runId,
              requestId,
              round,
              ...(parentRequestId !== undefined ? { parentRequestId } : {}),
              ...traceErrorOptions(run.trace),
            })
      await this.#emit(run, {
        type: 'after_compact',
        requestId,
        round,
        durationMs: elapsedMs(started),
        estimatedTokens: total,
        error,
        ...parentSpread,
      })
      throw error
    }
    this.#history = structuredClone(compacted)
    await this.#emit(run, {
      type: 'after_compact',
      requestId,
      round,
      durationMs: elapsedMs(started),
      estimatedTokens: estimateMessagesTokens(this.#history, this.#tokenCounter),
      ...parentSpread,
    })
  }

  // ----------------------------------------------------------- model plumbing

  #assertCapabilities(operation: 'run' | 'run_stream', streaming: boolean): void {
    const required: ModelCapability[] = []
    if (this.#tools.size > 0) required.push('tools')
    if (this.#mcpServers.length > 0) required.push('mcp_server_metadata')
    if (streaming) required.push('streaming')
    assertModelCapabilities(this.model, required, operation)
  }

  #buildModelRequest(activeSkills: Skill[]): ModelRequest {
    const sections: string[] = []
    const prompt = this.#systemPrompt.trim()
    if (prompt !== '') sections.push(prompt)
    for (const instruction of this.#instructions) {
      const text = instruction.trim()
      if (text !== '') sections.push(`Additional instructions:\n${text}`)
    }
    const skillSection = skillPromptSection(activeSkills)
    if (skillSection !== '') sections.push(skillSection)
    const descriptors: ToolDescriptor[] = [...this.#tools.values()].map(toolDescriptorOf)
    return {
      agentId: this.id,
      systemPrompt: sections.join('\n\n'),
      messages: structuredClone(this.#history),
      ...(descriptors.length > 0 ? { tools: descriptors } : {}),
      ...(this.#mcpServers.length > 0 ? { mcpServers: structuredClone(this.#mcpServers) } : {}),
      ...(activeSkills.length > 0 ? { activeSkills: activeSkills.map(activeSkillOf) } : {}),
    }
  }

  #wrapModelError(
    run: RunContext,
    cause: unknown,
    operation: 'model.generate' | 'model.stream',
    requestId: string,
    parentRequestId: string | undefined,
    round: number,
  ): AgentError {
    const found = AgentError.from(cause)
    const subcategory = modelErrorSubcategoryFromError(cause)
    const diagnostics = providerDiagnosticsFromError(cause)
    return new AgentError(
      found?.category ?? 'model',
      found?.code ?? 'model_error',
      `agent ${this.id}: model call failed${sanitizedDetail(cause)}`,
      {
        cause,
        operation,
        agentId: this.id,
        runId: run.runId,
        requestId,
        round,
        ...(parentRequestId !== undefined ? { parentRequestId } : {}),
        ...(subcategory !== undefined ? { modelErrorSubcategory: subcategory } : {}),
        ...(diagnostics !== undefined ? { providerDiagnostics: diagnostics } : {}),
        ...traceErrorOptions(run.trace),
      },
    )
  }

  #estimateRequestTokens(request: ModelRequest): number {
    return (
      estimateMessagesTokens(request.messages, this.#tokenCounter) +
      this.#tokenCounter({ role: 'system', content: request.systemPrompt })
    )
  }

  #estimateToolCallTokens(call: ToolCall, result?: ToolResult): number {
    let content = call.name
    if (call.arguments !== undefined && Object.keys(call.arguments).length > 0) {
      content += ` ${safeStringify(call.arguments)}`
    }
    if (result !== undefined && result.content !== '') content += ` ${result.content}`
    return this.#tokenCounter({ role: 'assistant', content })
  }

  // ------------------------------------------------------------- correlation

  #nextRequestId(
    context: EventContext,
    metadata: {
      eventType: AgentEventType
      operation: string
      round?: number
      parentRequestId?: string
      toolName?: string
      subagentId?: string
    },
  ): string {
    this.#requestSeq += 1
    const sequence = this.#requestSeq
    const fallback = defaultRequestId(this.id, sequence)
    if (this.#requestIdGenerator === undefined) return fallback
    const idContext: RequestIDContext = {
      agentId: this.id,
      runId: context.runId,
      eventType: metadata.eventType,
      operation: metadata.operation,
      sequence,
      round: metadata.round ?? 0,
      ...(context.trace?.traceId !== undefined ? { traceId: context.trace.traceId } : {}),
      ...(context.trace?.spanId !== undefined ? { spanId: context.trace.spanId } : {}),
      ...(context.trace?.traceState !== undefined ? { traceState: context.trace.traceState } : {}),
      ...(metadata.parentRequestId !== undefined ? { parentRequestId: metadata.parentRequestId } : {}),
      ...(metadata.toolName !== undefined ? { toolName: metadata.toolName } : {}),
      ...(metadata.subagentId !== undefined ? { subagentId: metadata.subagentId } : {}),
    }
    return generateRequestId(this.#requestIdGenerator, idContext, fallback)
  }

  // ------------------------------------------------------------------ events

  async #emit(context: EventContext, input: EventInput): Promise<void> {
    const event = this.#composeEvent(context, input)
    this.#notifyObserver(event)
    for (const hook of this.#hooks) {
      try {
        await hook(event)
      } catch (cause) {
        throw this.#hookRejected(event, cause)
      }
    }
  }

  /**
   * Synchronous emit used by {@link spawnSubagent}: synchronous hook throws
   * propagate; asynchronous hook rejections are detached and swallowed.
   */
  #emitDetached(context: EventContext, input: EventInput): void {
    const event = this.#composeEvent(context, input)
    this.#notifyObserver(event)
    for (const hook of this.#hooks) {
      try {
        const outcome = hook(event)
        if (outcome !== undefined && typeof outcome.then === 'function') {
          void outcome.then(undefined, () => {})
        }
      } catch (cause) {
        throw this.#hookRejected(event, cause)
      }
    }
  }

  /** Observer-only emission; never reaches hooks. */
  #observe(context: EventContext, input: EventInput): void {
    this.#notifyObserver(this.#composeEvent(context, input))
  }

  /** Observer-only stream lifecycle emission, gated on streamObservations. */
  #observeStream(run: RunContext, input: EventInput): void {
    if (!run.streamObservations) return
    this.#observe(run, input)
  }

  #notifyObserver(event: AgentEvent): void {
    const observer = this.#observer
    if (observer === undefined) return
    try {
      observer(observationFromEvent(event))
    } catch {
      // Observers must never alter execution; exceptions are swallowed.
    }
  }

  #composeEvent(context: EventContext, input: EventInput): AgentEvent {
    const event: AgentEvent = {
      type: input.type,
      agentId: this.id,
      runId: context.runId,
      requestId: input.requestId ?? '',
      round: input.round ?? 0,
    }
    const trace = context.trace
    if (trace?.traceId !== undefined) event.traceId = trace.traceId
    if (trace?.spanId !== undefined) event.spanId = trace.spanId
    if (trace?.traceState !== undefined) event.traceState = trace.traceState
    // Hooks get the run signal for safe re-entrancy (observations never do).
    if (context.signal !== undefined) event.signal = context.signal
    if (input.parentRequestId !== undefined) event.parentRequestId = input.parentRequestId
    if (input.subagentId !== undefined) event.subagentId = input.subagentId
    if (input.toolName !== undefined) event.toolName = input.toolName
    if (input.toolRisk !== undefined) event.toolRisk = input.toolRisk
    if (input.toolSchemaHash !== undefined) event.toolSchemaHash = input.toolSchemaHash
    if (input.toolSafety !== undefined) event.toolSafety = { ...input.toolSafety }
    if (input.skillName !== undefined) event.skillName = input.skillName
    if (input.durationMs !== undefined) event.durationMs = input.durationMs
    if (input.estimatedTokens !== undefined) event.estimatedTokens = input.estimatedTokens
    if (input.toolTiming !== undefined) event.toolTiming = { ...input.toolTiming }
    if (input.tokenUsage !== undefined) event.tokenUsage = { ...input.tokenUsage }
    if (input.streamTelemetry !== undefined) event.streamTelemetry = { ...input.streamTelemetry }
    if (input.approved !== undefined) event.approved = input.approved
    if (input.approvalReason !== undefined) event.approvalReason = input.approvalReason
    // Deep-clone at the hook egress boundary (invariant 12): hooks must not
    // be able to mutate the message committed to history, and later run
    // bookkeeping must not mutate a message a hook retained.
    if (input.message !== undefined) event.message = structuredClone(input.message)
    if (input.toolCall !== undefined) event.toolCall = input.toolCall
    if (input.toolResult !== undefined) event.toolResult = input.toolResult
    if (input.error !== undefined && input.error !== null) {
      event.error = input.error
      const found = AgentError.from(input.error)
      if (found !== undefined) event.errorCategory = found.category
      const subcategory = modelErrorSubcategoryFromError(input.error)
      if (subcategory !== undefined) event.modelErrorSubcategory = subcategory
      const diagnostics = providerDiagnosticsFromError(input.error)
      if (diagnostics !== undefined) event.providerDiagnostics = { ...diagnostics }
    }
    return event
  }

  #hookRejected(event: AgentEvent, cause: unknown): AgentError {
    return new AgentError('hook', 'hook_rejected', `hook rejected ${event.type} event${sanitizedDetail(cause)}`, {
      cause,
      agentId: this.id,
      runId: event.runId,
      requestId: event.requestId,
      round: event.round,
      ...(event.parentRequestId !== undefined ? { parentRequestId: event.parentRequestId } : {}),
      ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
      ...(event.subagentId !== undefined ? { subagentId: event.subagentId } : {}),
      ...(event.traceId !== undefined ? { traceId: event.traceId } : {}),
      ...(event.spanId !== undefined ? { spanId: event.spanId } : {}),
      ...(event.traceState !== undefined ? { traceState: event.traceState } : {}),
    })
  }

  // ---------------------------------------------------------------- inboxes

  #recordSubagentMessage(message: SubagentMessage): void {
    const list = this.#parentInbox.get(message.from)
    if (list === undefined) this.#parentInbox.set(message.from, [structuredClone(message)])
    else list.push(structuredClone(message))
  }
}

function selectByName<T>(registry: Map<string, T>, selection: boolean | string[] | undefined): T[] {
  if (selection === true) return [...registry.values()]
  if (Array.isArray(selection)) {
    const wanted = new Set(selection)
    const selected: T[] = []
    for (const [name, value] of registry) {
      if (wanted.has(name)) selected.push(value)
    }
    return selected
  }
  return []
}
