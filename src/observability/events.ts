/**
 * Lifecycle event and telemetry contracts.
 *
 * Hooks observe {@link AgentEvent} values and may reject operations by
 * throwing. Observers receive sanitized {@link Observation} values and must
 * never alter execution: observer exceptions are caught and ignored.
 *
 * Observations intentionally omit prompts, message content, tool arguments,
 * tool result content, metadata values, raw errors, credentials, full
 * provider URLs, and MCP environment values.
 */

import type {
  Message,
  ProviderDiagnostics,
  TokenUsage,
  ToolCall,
  ToolResult,
} from '../types.js'
import type { ErrorCategory, ModelErrorSubcategory } from '../errors.js'
import type { ToolRisk } from '../tools/tool.js'

export type AgentEventType =
  | 'before_model'
  | 'after_model'
  | 'before_approval'
  | 'after_approval'
  | 'before_tool'
  | 'after_tool'
  | 'before_compact'
  | 'after_compact'
  | 'skill_activated'
  | 'subagent_message'
  | 'stream_start'
  | 'stream_first_delta'
  | 'stream_done'
  | 'stream_error'

/** Sanitized counters and durations for a streaming model call. */
export interface StreamTelemetry {
  /** Milliseconds from stream request start to first delta; 0 when no delta arrived. */
  timeToFirstTokenMs: number
  deltaCount: number
  /** Total byte length of streamed assistant-text deltas. */
  byteCount: number
  throughputBytesPerSecond: number
}

/** Safe duration segments for a tool call; total lifecycle stays on `durationMs`. */
export interface ToolLifecycleTiming {
  validationMs: number
  approvalMs: number
  executionMs: number
}

/** Safe metadata about a tool result; never includes content or values. */
export interface ToolResultMetadata {
  contentBytes: number
  /** ToolResult.metadata key names in deterministic (sorted) order. */
  metadataKeys: string[]
  /** MCP result error status when the result carries `mcpIsError`. */
  mcpIsError?: boolean
}

/** Non-sensitive audit metadata derived from ToolSafety declarations. */
export interface ToolSafetyMetadata {
  timeoutConfigured: boolean
  timeoutMs: number
  maxConcurrency: number
  maxResultBytes: number
  scopeCount: number
  scopeHash: string
  businessReasonHash: string
}

/** Caller-provided distributed tracing metadata propagated to telemetry. */
export interface TraceContext {
  traceId?: string
  spanId?: string
  traceState?: string
}

/**
 * Lifecycle data delivered to hooks. Unlike observations, events include the
 * message, tool call, tool result, and raw error so hooks can make decisions.
 */
export interface AgentEvent {
  type: AgentEventType
  agentId: string
  runId: string
  subagentId?: string
  toolName?: string
  toolRisk?: ToolRisk
  /** Identifies the tool parameter schema without exposing raw schema JSON. */
  toolSchemaHash?: string
  skillName?: string
  traceId?: string
  spanId?: string
  traceState?: string
  requestId: string
  /** Links nested lifecycle events to the request that caused them. */
  parentRequestId?: string
  round: number
  durationMs?: number
  estimatedTokens?: number
  toolTiming?: ToolLifecycleTiming
  toolSafety?: ToolSafetyMetadata
  tokenUsage?: TokenUsage
  streamTelemetry?: StreamTelemetry
  providerDiagnostics?: ProviderDiagnostics
  modelErrorSubcategory?: ModelErrorSubcategory
  approved?: boolean
  approvalReason?: string
  errorCategory?: ErrorCategory
  message?: Message
  toolCall?: ToolCall
  toolResult?: ToolResult
  error?: unknown
  /**
   * The active run's abort signal, present on run-scoped events. Pass it to
   * a re-entrant `agent.run(...)` call made from a hook so the call fails
   * fast with code "run_active" instead of deadlocking on the run slot.
   * Never copied into observations.
   */
  signal?: AbortSignal
}

/**
 * A hook observes lifecycle events and may reject the operation by throwing
 * (or returning a rejected promise). Rejections abort the run with a
 * structured AgentError of category "hook".
 */
export type Hook = (event: AgentEvent) => void | Promise<void>

/**
 * A safe telemetry view of an event: correlation IDs, timings, counters,
 * hashes, and categories only.
 */
export interface Observation {
  type: AgentEventType
  agentId: string
  runId: string
  subagentId?: string
  toolName?: string
  toolRisk?: ToolRisk
  toolSchemaHash?: string
  skillName?: string
  traceId?: string
  spanId?: string
  traceState?: string
  requestId: string
  parentRequestId?: string
  round: number
  durationMs?: number
  estimatedTokens?: number
  toolTiming?: ToolLifecycleTiming
  toolSafety?: ToolSafetyMetadata
  tokenUsage?: TokenUsage
  streamTelemetry?: StreamTelemetry
  providerDiagnostics?: ProviderDiagnostics
  toolResultMetadata?: ToolResultMetadata
  modelErrorSubcategory?: ModelErrorSubcategory
  approved?: boolean
  approvalReason?: string
  errorCategory?: ErrorCategory
  failed: boolean
}

/** Observers receive sanitized telemetry; they must not alter execution. */
export type Observer = (observation: Observation) => void

/** Converts a lifecycle event into safe telemetry metadata. */
export function observationFromEvent(event: AgentEvent): Observation {
  const observation: Observation = {
    type: event.type,
    agentId: event.agentId,
    runId: event.runId,
    requestId: event.requestId,
    round: event.round,
    failed: event.error !== undefined && event.error !== null,
  }
  if (event.subagentId !== undefined) observation.subagentId = event.subagentId
  if (event.toolName !== undefined) observation.toolName = event.toolName
  if (event.toolRisk !== undefined) observation.toolRisk = event.toolRisk
  if (event.toolSchemaHash !== undefined) observation.toolSchemaHash = event.toolSchemaHash
  if (event.skillName !== undefined) observation.skillName = event.skillName
  if (event.traceId !== undefined) observation.traceId = event.traceId
  if (event.spanId !== undefined) observation.spanId = event.spanId
  if (event.traceState !== undefined) observation.traceState = event.traceState
  if (event.parentRequestId !== undefined) observation.parentRequestId = event.parentRequestId
  if (event.durationMs !== undefined) observation.durationMs = event.durationMs
  if (event.estimatedTokens !== undefined) observation.estimatedTokens = event.estimatedTokens
  if (event.toolTiming !== undefined) observation.toolTiming = { ...event.toolTiming }
  if (event.toolSafety !== undefined) observation.toolSafety = { ...event.toolSafety }
  if (event.tokenUsage !== undefined) observation.tokenUsage = { ...event.tokenUsage }
  if (event.streamTelemetry !== undefined) observation.streamTelemetry = { ...event.streamTelemetry }
  if (event.providerDiagnostics !== undefined) {
    const diagnostics = normalizeProviderDiagnostics(event.providerDiagnostics)
    if (Object.keys(diagnostics).length > 0) observation.providerDiagnostics = diagnostics
  }
  if (event.modelErrorSubcategory !== undefined) observation.modelErrorSubcategory = event.modelErrorSubcategory
  if (event.approved !== undefined) observation.approved = event.approved
  if (event.approvalReason !== undefined) observation.approvalReason = event.approvalReason
  if (event.errorCategory !== undefined) observation.errorCategory = event.errorCategory

  const toolResultMetadata = toolResultMetadataFromEvent(event)
  if (toolResultMetadata !== undefined) observation.toolResultMetadata = toolResultMetadata
  return observation
}

/**
 * Sanitizes provider diagnostics for telemetry egress: string fields are
 * trimmed, out-of-range HTTP statuses are dropped, and endpointHost is
 * reduced to a bare host — never a full URL with credentials or query
 * strings. Applied at observation creation so every observer (not just the
 * built-in logger) receives sanitized values, matching the Go SDK.
 */
function normalizeProviderDiagnostics(diagnostics: ProviderDiagnostics): ProviderDiagnostics {
  const normalized: ProviderDiagnostics = {}
  const provider = diagnostics.provider?.trim()
  if (provider !== undefined && provider !== '') normalized.provider = provider
  if (diagnostics.httpStatus !== undefined && diagnostics.httpStatus >= 100 && diagnostics.httpStatus <= 999) {
    normalized.httpStatus = diagnostics.httpStatus
  }
  if (diagnostics.endpointHost !== undefined) {
    const host = safeEndpointHost(diagnostics.endpointHost)
    if (host !== '') normalized.endpointHost = host
  }
  const requestId = diagnostics.requestId?.trim()
  if (requestId !== undefined && requestId !== '') normalized.requestId = requestId
  const retryAfter = diagnostics.retryAfter?.trim()
  if (retryAfter !== undefined && retryAfter !== '') normalized.retryAfter = retryAfter
  const rateLimitLimit = diagnostics.rateLimitLimit?.trim()
  if (rateLimitLimit !== undefined && rateLimitLimit !== '') normalized.rateLimitLimit = rateLimitLimit
  const rateLimitRemaining = diagnostics.rateLimitRemaining?.trim()
  if (rateLimitRemaining !== undefined && rateLimitRemaining !== '') normalized.rateLimitRemaining = rateLimitRemaining
  const rateLimitReset = diagnostics.rateLimitReset?.trim()
  if (rateLimitReset !== undefined && rateLimitReset !== '') normalized.rateLimitReset = rateLimitReset
  return normalized
}

/** Defensively reduces an endpoint value to its host, never a full URL. */
export function safeEndpointHost(endpoint: string): string {
  const trimmed = endpoint.trim()
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.host !== '') return stripUserInfo(parsed.host)
  } catch {
    // Not an absolute URL; fall through to manual stripping.
  }
  let host = trimmed
  for (const separator of ['/', '?', '#']) {
    const index = host.indexOf(separator)
    if (index >= 0) host = host.slice(0, index)
  }
  return stripUserInfo(host.trim())
}

function stripUserInfo(host: string): string {
  const index = host.lastIndexOf('@')
  return index >= 0 ? host.slice(index + 1) : host
}

function toolResultMetadataFromEvent(event: AgentEvent): ToolResultMetadata | undefined {
  if (event.type !== 'after_tool' || event.toolResult === undefined) return undefined
  const result = event.toolResult
  const metadata: ToolResultMetadata = {
    contentBytes: byteLength(result.content),
    metadataKeys: result.metadata ? Object.keys(result.metadata).sort() : [],
  }
  const mcpIsError = result.metadata?.['mcpIsError']
  if (typeof mcpIsError === 'boolean') metadata.mcpIsError = mcpIsError
  return metadata
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/** Context passed to custom request ID generators. Safe fields only. */
export interface RequestIDContext {
  agentId: string
  runId: string
  traceId?: string
  spanId?: string
  traceState?: string
  eventType: AgentEventType
  operation: string
  sequence: number
  round: number
  parentRequestId?: string
  toolName?: string
  subagentId?: string
}

/**
 * Generates request IDs matching an upstream logging convention. Returning
 * an empty/whitespace string (or throwing) falls back to the default
 * `<agent-id>-request-<sequence>` format.
 */
export type RequestIDGenerator = (context: RequestIDContext) => string
