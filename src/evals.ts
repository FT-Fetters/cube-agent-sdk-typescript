/**
 * Deterministic eval harness: scripted models for tests, a run recorder
 * producing sanitized transcripts (with per-event stream exchange records),
 * stable JSON for golden files, replay helpers for saved transcripts and
 * session event logs, and assertion helpers over recorded transcripts.
 *
 * Transcripts never contain tool arguments; errors are stored as strings and
 * nondeterministic timing fields are stripped so identical runs produce
 * byte-identical transcripts.
 */

import type {
  Message,
  Model,
  ModelCallOptions,
  ModelRequest,
  ModelResponse,
  StreamEvent,
  StreamFinishMetadata,
  StreamModel,
  StreamToolCallInfo,
  TokenUsage,
  ToolCall,
} from './types.js'
import { isStreamModel } from './types.js'
import type { ModelCapabilitiesProvider } from './capabilities.js'
import type { ErrorCategory } from './errors.js'
import type { AgentEvent, AgentEventType, Hook, Observation, Observer } from './observability/events.js'
import type { SessionEvent, SessionEventType } from './session.js'

/** Schema version of {@link RunTranscript}. */
export const EVAL_TRANSCRIPT_SCHEMA_VERSION = 1

/** A scripted model response: a full ModelResponse or a partial shorthand. */
export type ScriptedResponse =
  | ModelResponse
  | { message?: Partial<Message>; toolCalls?: ToolCall[]; usage?: TokenUsage }

/** One deterministic generate result for {@link createScriptedModel}. */
export interface ScriptedModelStep {
  response?: ScriptedResponse
  /** When set (non-null), generate rejects with exactly this value. */
  error?: unknown
}

/** One deterministic stream result for {@link createScriptedStreamModel}. */
export interface ScriptedStreamStep {
  events?: StreamEvent[]
  /** When set (non-null), the stream fails at startup with exactly this value. */
  error?: unknown
}

/** A deterministic scripted model exposing the requests it has received. */
export type ScriptedModel = Model & { requests: ModelRequest[] }

/**
 * Creates a model that consumes one step per generate call, in order.
 * Every received request is deep-copied into `requests` before the
 * exhaustion check, so the failing request is recorded too.
 */
export function createScriptedModel(steps: ScriptedModelStep[]): ScriptedModel {
  const script = steps.map(step => ({
    response: normalizeScriptedResponse(step.response),
    error: step.error,
  }))
  const requests: ModelRequest[] = []
  let index = 0
  return {
    requests,
    async generate(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse> {
      throwIfAborted(options?.signal)
      requests.push(structuredClone(request))
      if (index >= script.length) {
        throw new Error(`scripted model exhausted at request ${requests.length}`)
      }
      const step = script[index]!
      index += 1
      if (step.error !== undefined && step.error !== null) throw step.error
      return structuredClone(step.response)
    },
  }
}

/** Options for {@link createScriptedStreamModel}. */
export interface ScriptedStreamModelOptions {
  /** When set, scripts `generate` calls too; without it generate rejects. */
  generateSteps?: ScriptedModelStep[]
}

/** A deterministic scripted stream model exposing the stream requests it has received. */
export type ScriptedStreamModel = StreamModel & { streamRequests: ModelRequest[] }

/**
 * Creates a stream model that consumes one step per stream call, in order.
 * Exhaustion and scripted errors fail the stream at startup; scripted events
 * are yielded as deep copies. Every stream request is deep-copied into
 * `streamRequests` before the exhaustion check, so the failing request is
 * recorded too. Generate calls reject unless `generateSteps` is provided.
 */
export function createScriptedStreamModel(
  steps: ScriptedStreamStep[],
  options?: ScriptedStreamModelOptions,
): ScriptedStreamModel {
  const script = steps.map(step => ({
    events: (step.events ?? []).map(cloneStreamEvent),
    error: step.error,
  }))
  const streamRequests: ModelRequest[] = []
  const generateModel = options?.generateSteps !== undefined ? createScriptedModel(options.generateSteps) : undefined
  let index = 0
  return {
    streamRequests,
    async generate(request: ModelRequest, callOptions?: ModelCallOptions): Promise<ModelResponse> {
      if (generateModel === undefined) {
        throw new Error('scripted stream model does not script generate calls; use createScriptedModel')
      }
      return generateModel.generate(request, callOptions)
    },
    async *stream(request: ModelRequest, callOptions?: ModelCallOptions): AsyncGenerator<StreamEvent, void, unknown> {
      throwIfAborted(callOptions?.signal)
      streamRequests.push(structuredClone(request))
      if (index >= script.length) {
        throw new Error(`scripted stream model exhausted at request ${streamRequests.length}`)
      }
      const step = script[index]!
      index += 1
      if (step.error !== undefined && step.error !== null) throw step.error
      for (const event of step.events) {
        if (callOptions?.signal?.aborted) return
        yield cloneStreamEvent(event)
      }
    },
  }
}

/** Sanitized summary of one model request: no message or argument content. */
export interface TranscriptModelRequest {
  systemPrompt: string
  messageCount: number
  toolNames: string[]
}

/** Sanitized summary of one model response. */
export interface TranscriptModelResponse {
  content: string
  toolCallNames: string[]
  usage?: TokenUsage
}

/** One recorded model round: request summary plus response or error string. */
export interface TranscriptModelExchange {
  request: TranscriptModelRequest
  response?: TranscriptModelResponse
  error?: string
}

/** One recorded tool call: identity, approval outcome, and result size only. */
export interface TranscriptToolCall {
  name: string
  callId: string
  approved?: boolean
  approvalReason?: string
  resultContentBytes?: number
  errorCategory?: ErrorCategory
  error?: string
}

/** The final run result: message content or an error string. */
export interface TranscriptOutcome {
  finalMessageContent?: string
  error?: string
}

/**
 * One sanitized stream event: type plus safe metadata only. `type` is a
 * plain string because unknown provider event types are forwarded and
 * recorded by type alone.
 */
export interface TranscriptStreamEvent {
  type: string
  delta?: string
  toolCall?: StreamToolCallInfo
  messageContent?: string
  toolCallNames?: string[]
  usage?: TokenUsage
  finish?: StreamFinishMetadata
  error?: string
}

/** One recorded stream round: request summary, per-event records, and any thrown error. */
export interface TranscriptStreamExchange {
  request: TranscriptModelRequest
  events: TranscriptStreamEvent[]
  /** Set when the stream threw (startup or mid-iteration), as a string. */
  error?: string
}

/** A session lifecycle record replayed into a transcript; timestamps are dropped for determinism. */
export interface TranscriptSessionEvent {
  id: string
  sessionId: string
  sequence: number
  type: SessionEventType
  runId?: string
  metadata?: Record<string, string>
}

/** A sanitized, deterministic record of one agent run for eval assertions. */
export interface RunTranscript {
  schemaVersion: number
  modelExchanges: TranscriptModelExchange[]
  toolCalls: TranscriptToolCall[]
  /** Observations in emission order, with timing fields stripped. */
  observations: Observation[]
  outcome: TranscriptOutcome
  /** Run inputs recorded via {@link EvalRecorder.recordInput}; omitted when empty. */
  inputs?: string[]
  /** Per-event stream records for streamed rounds; omitted when empty. */
  streamExchanges?: TranscriptStreamExchange[]
  /** Session events replayed via {@link replaySessionEvents}; omitted when empty. */
  sessionEvents?: TranscriptSessionEvent[]
}

interface RecordedEvent {
  type: AgentEventType
  requestId: string
  toolName: string | undefined
  callId: string | undefined
  approved: boolean | undefined
  approvalReason: string | undefined
  resultContentBytes: number | undefined
  errorCategory: ErrorCategory | undefined
  error: string | undefined
}

/**
 * Captures a run for eval assertions and golden files. Install `observer`
 * and `hook` on the agent and wrap its model with `wrapModel`; after the run
 * call {@link recordOutcome} and read {@link transcript}.
 */
export class EvalRecorder {
  #observations: Observation[] = []
  #events: RecordedEvent[] = []
  #modelExchanges: TranscriptModelExchange[] = []
  #streamExchanges: TranscriptStreamExchange[] = []
  #inputs: string[] = []
  #outcome: TranscriptOutcome = {}

  /** Records sanitized observations; pass as AgentOptions.observer. */
  readonly observer: Observer = observation => {
    this.#observations.push(structuredClone(observation))
  }

  /** Records sanitized lifecycle events; pass in AgentOptions.hooks. Never throws. */
  readonly hook: Hook = event => {
    this.#events.push(sanitizeEvent(event))
  }

  /** Wraps a model so every generate/stream exchange is recorded. */
  wrapModel(model: StreamModel): StreamModel
  wrapModel(model: Model): Model
  wrapModel(model: Model): Model {
    const generate = async (request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse> => {
      const summary = summarizeModelRequest(request)
      try {
        const response = await model.generate(request, options)
        this.#modelExchanges.push({ request: summary, response: summarizeModelResponse(response) })
        return response
      } catch (cause) {
        this.#modelExchanges.push({ request: summary, error: describeError(cause) })
        throw cause
      }
    }
    const wrapped: Model = { generate }
    if (isStreamModel(model)) {
      ;(wrapped as StreamModel).stream = (request, options) => this.#recordStream(model, request, options)
    }
    if (declaresCapabilities(model)) {
      ;(wrapped as Model & ModelCapabilitiesProvider).capabilities = () => model.capabilities()
      const metadata = model.capabilityMetadata
      if (typeof metadata === 'function') {
        ;(wrapped as Model & ModelCapabilitiesProvider).capabilityMetadata = () => metadata.call(model)
      }
    }
    return wrapped
  }

  /** Records one run input string; inputs appear on the transcript in order. */
  recordInput(input: string): void {
    this.#inputs.push(input)
  }

  /** Records the final run result; errors are stored as strings. */
  recordOutcome(outcome: { message?: Message; error?: unknown }): void {
    const next: TranscriptOutcome = {}
    if (outcome.message !== undefined) next.finalMessageContent = outcome.message.content
    if (outcome.error !== undefined && outcome.error !== null) next.error = describeError(outcome.error)
    this.#outcome = next
  }

  /** Convenience: {@link recordInput} + {@link recordOutcome} + {@link transcript}. */
  recordRun(input: string, outcome: { message?: Message; error?: unknown }): RunTranscript {
    this.recordInput(input)
    this.recordOutcome(outcome)
    return this.transcript()
  }

  /** Returns a deep-copied, sanitized snapshot of the recorded run. */
  transcript(): RunTranscript {
    return {
      schemaVersion: EVAL_TRANSCRIPT_SCHEMA_VERSION,
      modelExchanges: structuredClone(this.#modelExchanges),
      toolCalls: this.#assembleToolCalls(),
      observations: this.#observations.map(stripObservationTimings),
      outcome: { ...this.#outcome },
      ...(this.#inputs.length > 0 ? { inputs: [...this.#inputs] } : {}),
      ...(this.#streamExchanges.length > 0 ? { streamExchanges: structuredClone(this.#streamExchanges) } : {}),
    }
  }

  /** Clears all recorded state. */
  reset(): void {
    this.#observations = []
    this.#events = []
    this.#modelExchanges = []
    this.#streamExchanges = []
    this.#inputs = []
    this.#outcome = {}
  }

  async *#recordStream(
    model: StreamModel,
    request: ModelRequest,
    options?: ModelCallOptions,
  ): AsyncGenerator<StreamEvent, void, unknown> {
    const summary = summarizeModelRequest(request)
    const streamEvents: TranscriptStreamEvent[] = []
    let recorded = false
    let exchangePushed = false
    const finish = (response?: TranscriptModelResponse, error?: string): void => {
      if (recorded) return
      recorded = true
      this.#modelExchanges.push({
        request: summary,
        ...(response !== undefined ? { response } : {}),
        ...(error !== undefined ? { error } : {}),
      })
    }
    // Also recorded per-event as a stream exchange; abandoned streams keep
    // the events seen so far.
    const pushExchange = (error?: string): void => {
      if (exchangePushed) return
      exchangePushed = true
      this.#streamExchanges.push({
        request: { ...summary, toolNames: [...summary.toolNames] },
        events: streamEvents,
        ...(error !== undefined ? { error } : {}),
      })
    }
    try {
      for await (const event of model.stream(request, options)) {
        streamEvents.push(summarizeStreamEvent(event))
        if (event.type === 'done') {
          finish({
            content: event.message.content,
            toolCallNames: (event.message.toolCalls ?? []).map(call => call.name),
            ...(event.usage !== undefined ? { usage: { ...event.usage } } : {}),
          })
        } else if (event.type === 'error') {
          finish(undefined, describeError(event.error))
        }
        yield event
      }
    } catch (cause) {
      finish(undefined, describeError(cause))
      pushExchange(describeError(cause))
      throw cause
    } finally {
      finish()
      pushExchange()
    }
  }

  #assembleToolCalls(): TranscriptToolCall[] {
    const approvals = new Map<string, { approved: boolean | undefined; reason: string | undefined }>()
    for (const event of this.#events) {
      if (event.type === 'after_approval') {
        approvals.set(event.requestId, { approved: event.approved, reason: event.approvalReason })
      }
    }
    const calls: TranscriptToolCall[] = []
    for (const event of this.#events) {
      if (event.type !== 'after_tool') continue
      const approval = approvals.get(event.requestId)
      calls.push({
        name: event.toolName ?? '',
        callId: event.callId ?? '',
        ...(approval?.approved !== undefined ? { approved: approval.approved } : {}),
        ...(approval?.reason !== undefined ? { approvalReason: approval.reason } : {}),
        ...(event.resultContentBytes !== undefined ? { resultContentBytes: event.resultContentBytes } : {}),
        ...(event.errorCategory !== undefined ? { errorCategory: event.errorCategory } : {}),
        ...(event.error !== undefined ? { error: event.error } : {}),
      })
    }
    return calls
  }
}

/**
 * Deterministic JSON for golden files: sorted keys, empty values omitted
 * (undefined, null, empty strings/arrays/objects; zero and false are kept),
 * two-space indentation, and a trailing newline.
 */
export function stableJson(value: unknown): string {
  const normalized = normalizeForJson(value)
  return `${JSON.stringify(normalized === undefined ? null : normalized, undefined, 2)}\n`
}

/** Throws unless the transcript records `times` (or at least one) calls of the named tool. */
export function assertToolCalled(transcript: RunTranscript, name: string, times?: number): void {
  const count = transcript.toolCalls.filter(call => call.name === name).length
  if (times === undefined) {
    if (count > 0) return
    throw new Error(
      `expected tool "${name}" to be called at least once; recorded tool calls: ${formatList(toolCallNames(transcript))}`,
    )
  }
  if (count !== times) {
    throw new Error(
      `expected tool "${name}" to be called ${times} time(s), got ${count}; recorded tool calls: ${formatList(toolCallNames(transcript))}`,
    )
  }
}

/** Throws unless the transcript records an approval denial (optionally for one tool). */
export function assertApprovalDenied(transcript: RunTranscript, toolName?: string): void {
  const candidates =
    toolName === undefined ? transcript.toolCalls : transcript.toolCalls.filter(call => call.name === toolName)
  if (candidates.some(call => call.approved === false)) return
  throw new Error(
    `expected an approval denial${toolName !== undefined ? ` for tool "${toolName}"` : ''}; recorded tool calls: ${formatList(toolCallNames(transcript))}`,
  )
}

/** Throws unless an observation matches the event type or predicate. */
export function assertObservation(
  transcript: RunTranscript,
  predicateOrType: AgentEventType | ((observation: Observation) => boolean),
): void {
  const matches =
    typeof predicateOrType === 'function'
      ? predicateOrType
      : (observation: Observation) => observation.type === predicateOrType
  if (transcript.observations.some(matches)) return
  const wanted = typeof predicateOrType === 'function' ? 'the predicate' : `type "${predicateOrType}"`
  throw new Error(
    `no observation matched ${wanted}; observed types: ${formatList(transcript.observations.map(observation => observation.type))}`,
  )
}

/** Throws unless the outcome has a final message matching the matcher (string = exact). */
export function assertFinalMessage(
  transcript: RunTranscript,
  matcher: string | RegExp | ((content: string) => boolean),
): void {
  const content = transcript.outcome.finalMessageContent
  if (content === undefined) {
    const suffix = transcript.outcome.error !== undefined ? ` (run error: ${transcript.outcome.error})` : ''
    throw new Error(`expected a final message, but the outcome has none${suffix}`)
  }
  const ok =
    typeof matcher === 'string' ? content === matcher : matcher instanceof RegExp ? matcher.test(content) : matcher(content)
  if (!ok) {
    throw new Error(`final message ${JSON.stringify(content)} does not match ${describeMatcher(matcher)}`)
  }
}

/** Throws unless the event types appear as a subsequence of the observed events. */
export function assertEventOrder(transcript: RunTranscript, types: AgentEventType[]): void {
  const observed = transcript.observations.map(observation => observation.type)
  let index = 0
  for (const want of types) {
    const found = observed.indexOf(want, index)
    if (found === -1) {
      throw new Error(
        `event order mismatch: missing "${want}" after index ${index}; observed order: ${formatList(observed)}`,
      )
    }
    index = found + 1
  }
}

/**
 * Throws unless the outcome has a run error matching the matcher. A string
 * matcher is a SUBSTRING match (run error strings are joined cause chains),
 * unlike {@link assertFinalMessage}, whose string matcher is exact.
 */
export function assertFinalError(
  transcript: RunTranscript,
  matcher: string | RegExp | ((error: string) => boolean),
): void {
  const error = transcript.outcome.error
  if (error === undefined) {
    const suffix =
      transcript.outcome.finalMessageContent !== undefined
        ? ` (final message: ${JSON.stringify(transcript.outcome.finalMessageContent)})`
        : ''
    throw new Error(`expected a run error, but the outcome has none${suffix}`)
  }
  const ok =
    typeof matcher === 'string' ? error.includes(matcher) : matcher instanceof RegExp ? matcher.test(error) : matcher(error)
  if (!ok) {
    throw new Error(`final error ${JSON.stringify(error)} does not match ${describeMatcher(matcher)}`)
  }
}

/** Throws unless the session event types appear as a subsequence of the recorded session events. */
export function assertSessionEventOrder(transcript: RunTranscript, types: SessionEventType[]): void {
  const observed = (transcript.sessionEvents ?? []).map(event => event.type)
  let index = 0
  for (const want of types) {
    const found = observed.indexOf(want, index)
    if (found === -1) {
      throw new Error(
        `session event order mismatch: missing "${want}" after index ${index}; observed order: ${formatList(observed)}`,
      )
    }
    index = found + 1
  }
}

/**
 * Parses a saved transcript (a {@link stableJson} document) back into a
 * {@link RunTranscript}. Accepts only this SDK's transcript format; the Go
 * SDK's transcript files are not compatible. Validation is shallow: the
 * schema version is checked and top-level collections default to empty.
 */
export function replayRunTranscript(data: string | Uint8Array): RunTranscript {
  const text = typeof data === 'string' ? data : new TextDecoder().decode(data)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw new Error(`eval transcript is not valid JSON: ${describeError(cause)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('eval transcript must be a JSON object')
  }
  const record = parsed as Record<string, unknown>
  const rawVersion = record['schemaVersion']
  if (rawVersion !== undefined && rawVersion !== 0 && rawVersion !== EVAL_TRANSCRIPT_SCHEMA_VERSION) {
    throw new Error(`unsupported eval transcript schema version ${String(rawVersion)}`)
  }
  const outcome = record['outcome']
  return {
    ...(record as Partial<RunTranscript>),
    schemaVersion: EVAL_TRANSCRIPT_SCHEMA_VERSION,
    modelExchanges: asArray<TranscriptModelExchange>(record['modelExchanges']),
    toolCalls: asArray<TranscriptToolCall>(record['toolCalls']),
    observations: asArray<Observation>(record['observations']),
    outcome: outcome !== null && typeof outcome === 'object' ? (outcome as TranscriptOutcome) : {},
  }
}

/**
 * Builds a transcript from session event log records for session-level
 * assertions. Events must be in replay order: positive, strictly increasing
 * sequences. Timestamps are dropped; missing ids default to
 * `<sessionId>:<sequence>`.
 */
export function replaySessionEvents(events: SessionEvent[]): RunTranscript {
  const sessionEvents: TranscriptSessionEvent[] = []
  let previous = 0
  for (const event of events) {
    const sessionId = event.sessionId.trim()
    if (sessionId === '') throw new Error('session event is missing a session id')
    const sequence = event.sequence
    if (sequence === undefined || !Number.isInteger(sequence) || sequence <= previous) {
      throw new Error(`session events are not in replay order at sequence ${String(sequence ?? 0)}`)
    }
    previous = sequence
    const id = event.id !== undefined && event.id.trim() !== '' ? event.id : `${sessionId}:${sequence}`
    sessionEvents.push({
      id,
      sessionId,
      sequence,
      type: event.type,
      ...(event.runId !== undefined && event.runId !== '' ? { runId: event.runId } : {}),
      ...(event.metadata !== undefined ? { metadata: { ...event.metadata } } : {}),
    })
  }
  return {
    schemaVersion: EVAL_TRANSCRIPT_SCHEMA_VERSION,
    modelExchanges: [],
    toolCalls: [],
    observations: [],
    outcome: {},
    ...(sessionEvents.length > 0 ? { sessionEvents } : {}),
  }
}

// ------------------------------------------------------------------ internal

const textEncoder = new TextEncoder()

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
  }
}

function normalizeScriptedResponse(response: ScriptedResponse | undefined): ModelResponse {
  const raw: ScriptedResponse = response ?? {}
  const message = raw.message
  const normalized: Message = {
    role: message?.role ?? 'assistant',
    content: message?.content ?? '',
    ...(message?.name !== undefined ? { name: message.name } : {}),
    ...(message?.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
    ...(message?.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
    ...(message?.metadata !== undefined ? { metadata: message.metadata } : {}),
  }
  return structuredClone({
    message: normalized,
    ...(raw.toolCalls !== undefined ? { toolCalls: raw.toolCalls } : {}),
    ...(raw.usage !== undefined ? { usage: raw.usage } : {}),
  })
}

/** Clones a stream event, preserving error identity on error events. */
function cloneStreamEvent(event: StreamEvent): StreamEvent {
  if (event.type === 'error') return { type: 'error', error: event.error }
  return structuredClone(event)
}

function declaresCapabilities(model: Model): model is Model & ModelCapabilitiesProvider {
  return typeof (model as Model & ModelCapabilitiesProvider).capabilities === 'function'
}

function summarizeModelRequest(request: ModelRequest): TranscriptModelRequest {
  return {
    systemPrompt: request.systemPrompt,
    messageCount: request.messages.length,
    toolNames: (request.tools ?? []).map(tool => tool.name),
  }
}

function summarizeStreamEvent(event: StreamEvent): TranscriptStreamEvent {
  switch (event.type) {
    case 'delta':
    case 'thinking_delta':
      return { type: event.type, delta: event.delta }
    case 'tool_call_start':
    case 'tool_call_done':
      return { type: event.type, toolCall: { ...event.toolCall } }
    case 'done':
      return {
        type: 'done',
        messageContent: event.message.content,
        toolCallNames: (event.message.toolCalls ?? []).map(call => call.name),
        ...(event.usage !== undefined ? { usage: { ...event.usage } } : {}),
        ...(event.finish !== undefined ? { finish: { ...event.finish } } : {}),
      }
    case 'error':
      return { type: 'error', error: describeError(event.error) }
    default:
      // Unknown forwarded event types are recorded by type alone.
      return { type: (event as { type: string }).type }
  }
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

function summarizeModelResponse(response: ModelResponse): TranscriptModelResponse {
  return {
    content: response.message.content,
    toolCallNames: (response.toolCalls ?? response.message.toolCalls ?? []).map(call => call.name),
    ...(response.usage !== undefined ? { usage: { ...response.usage } } : {}),
  }
}

function sanitizeEvent(event: AgentEvent): RecordedEvent {
  return {
    type: event.type,
    requestId: event.requestId,
    toolName: event.toolName ?? event.toolCall?.name,
    callId: event.toolCall?.id,
    approved: event.approved,
    approvalReason: event.approvalReason,
    resultContentBytes:
      event.toolResult !== undefined ? textEncoder.encode(event.toolResult.content).length : undefined,
    errorCategory: event.errorCategory,
    error: event.error !== undefined && event.error !== null ? describeError(event.error) : undefined,
  }
}

function stripObservationTimings(observation: Observation): Observation {
  const cloned = structuredClone(observation)
  delete cloned.durationMs
  delete cloned.toolTiming
  delete cloned.streamTelemetry
  return cloned
}

/**
 * Joins the error's message with its cause-chain messages, mirroring Go's
 * wrapped-error printing. AgentError messages are structural (raw cause text
 * lives on the cause chain), so transcripts — the sanctioned home for error
 * text — walk the chain to stay informative.
 */
function describeError(error: unknown): string {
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

function describeMatcher(matcher: string | RegExp | ((content: string) => boolean)): string {
  if (typeof matcher === 'string') return JSON.stringify(matcher)
  if (matcher instanceof RegExp) return String(matcher)
  return 'the matcher function'
}

function toolCallNames(transcript: RunTranscript): string[] {
  return transcript.toolCalls.map(call => call.name)
}

function formatList(values: string[]): string {
  return values.length === 0 ? '(none)' : `[${values.join(', ')}]`
}

function normalizeForJson(value: unknown): unknown {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    return value.map(item => {
      const normalized = normalizeForJson(item)
      return normalized === undefined ? null : normalized
    })
  }
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) {
      const normalized = normalizeForJson(source[key])
      if (normalized === undefined || isEmptyNormalized(normalized)) continue
      out[key] = normalized
    }
    return out
  }
  return undefined
}

function isEmptyNormalized(value: unknown): boolean {
  if (typeof value === 'string') return value === ''
  if (Array.isArray(value)) return value.length === 0
  if (value !== null && typeof value === 'object') return Object.keys(value).length === 0
  return false
}
