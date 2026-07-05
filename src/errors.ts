/**
 * Typed error hierarchy.
 *
 * Go's sentinel errors + errors.Is/As map to a single {@link AgentError}
 * class with a stable machine-readable `code` discriminant and a `category`
 * for branching, logging, and telemetry without provider-specific text.
 */

import type { ProviderDiagnostics } from './types.js'
import type { ModelCapabilityMetadata } from './capabilities.js'

export type ErrorCategory =
  | 'model'
  | 'tool'
  | 'approval'
  | 'schema'
  | 'mcp'
  | 'compact'
  | 'subagent'
  | 'streaming'
  | 'session'
  | 'hook'
  | 'config'

/** Safe provider/model failure detail for logs and alert grouping. */
export type ModelErrorSubcategory =
  | 'auth'
  | 'rate_limited'
  | 'bad_request'
  | 'server_error'
  | 'timeout'
  | 'transport_error'
  | 'decode_error'
  | 'unknown'

/** Stable machine-readable codes; the TS analogue of Go sentinel errors. */
export type AgentErrorCode =
  | 'approval_denied'
  | 'tool_not_found'
  | 'tool_validation'
  | 'tool_concurrency_limit_exceeded'
  | 'tool_result_too_large'
  | 'tool_timeout'
  | 'tool_execution'
  | 'max_tool_rounds_exceeded'
  | 'streaming_unsupported'
  | 'streaming_tool_calls_unsupported'
  | 'mcp_process_exited'
  | 'mcp_rpc'
  | 'mcp_tool_not_found'
  | 'mcp_transport'
  | 'subagent_not_found'
  | 'session_not_found'
  | 'session_version_mismatch'
  | 'session_invalid_record'
  | 'session_event_conflict'
  | 'model_api_unsupported'
  | 'capability_mismatch'
  | 'model_error'
  | 'reliable_rate_limited'
  | 'reliable_circuit_open'
  | 'reliable_budget_exceeded'
  | 'run_active'
  | 'run_acquire'
  | 'hook_rejected'
  | 'compact_failed'
  | 'aborted'
  | 'config'
  | 'unknown'

/** Correlation and audit context attached to structured errors. */
export interface AgentErrorContext {
  operation?: string
  agentId?: string
  runId?: string
  traceId?: string
  spanId?: string
  traceState?: string
  requestId?: string
  parentRequestId?: string
  toolName?: string
  subagentId?: string
  round?: number
  providerDiagnostics?: ProviderDiagnostics
  modelErrorSubcategory?: ModelErrorSubcategory
}

export interface AgentErrorOptions extends AgentErrorContext {
  cause?: unknown
}

export class AgentError extends Error {
  readonly category: ErrorCategory
  readonly code: AgentErrorCode
  readonly operation: string | undefined
  readonly agentId: string | undefined
  readonly runId: string | undefined
  readonly traceId: string | undefined
  readonly spanId: string | undefined
  readonly traceState: string | undefined
  readonly requestId: string | undefined
  readonly parentRequestId: string | undefined
  readonly toolName: string | undefined
  readonly subagentId: string | undefined
  readonly round: number | undefined
  readonly providerDiagnostics: ProviderDiagnostics | undefined
  readonly modelErrorSubcategory: ModelErrorSubcategory | undefined

  constructor(category: ErrorCategory, code: AgentErrorCode, message: string, options: AgentErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'AgentError'
    this.category = category
    this.code = code
    this.operation = options.operation
    this.agentId = options.agentId
    this.runId = options.runId
    this.traceId = options.traceId
    this.spanId = options.spanId
    this.traceState = options.traceState
    this.requestId = options.requestId
    this.parentRequestId = options.parentRequestId
    this.toolName = options.toolName
    this.subagentId = options.subagentId
    this.round = options.round
    this.providerDiagnostics = options.providerDiagnostics
    this.modelErrorSubcategory = options.modelErrorSubcategory
  }

  /**
   * Reports whether `error` is an AgentError with the given code, checking
   * the whole `cause` chain — the analogue of Go's `errors.Is`.
   */
  static is(error: unknown, code: AgentErrorCode): boolean {
    const found = AgentError.from(error)
    return found !== undefined && found.code === code
  }

  /**
   * Finds the first AgentError in the `cause` chain — the analogue of Go's
   * `errors.As`. Returns undefined when none is present.
   */
  static from(error: unknown): AgentError | undefined {
    let current: unknown = error
    for (let depth = 0; depth < 64 && current !== undefined && current !== null; depth++) {
      if (current instanceof AgentError) return current
      current = current instanceof Error ? current.cause : undefined
    }
    return undefined
  }
}

export function isAgentError(error: unknown): error is AgentError {
  return error instanceof AgentError
}

/** Extracts safe provider diagnostics from any error chain, when present. */
export function providerDiagnosticsFromError(error: unknown): ProviderDiagnostics | undefined {
  const found = AgentError.from(error)
  return found?.providerDiagnostics
}

/** Extracts the model error subcategory from any error chain, when present. */
export function modelErrorSubcategoryFromError(error: unknown): ModelErrorSubcategory | undefined {
  const found = AgentError.from(error)
  return found?.modelErrorSubcategory
}

/** True when the error (or its chain) represents an abort/cancellation. */
export function isAbortError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 64 && current !== undefined && current !== null; depth++) {
    if (current instanceof AgentError && current.code === 'aborted') return true
    if (current instanceof DOMException && current.name === 'AbortError') return true
    if (current instanceof Error && current.name === 'AbortError') return true
    current = current instanceof Error ? current.cause : undefined
  }
  return false
}

/** Details attached to capability mismatch errors. */
export class CapabilityMismatchError extends AgentError {
  readonly missing: string[]
  /** Diagnostic provider/apiType/model identification, when the model declares it. */
  readonly metadata: ModelCapabilityMetadata | undefined

  constructor(
    message: string,
    missing: string[],
    options: AgentErrorOptions & { metadata?: ModelCapabilityMetadata } = {},
  ) {
    const { metadata, ...rest } = options
    super('config', 'capability_mismatch', message, rest)
    this.name = 'CapabilityMismatchError'
    this.missing = [...missing]
    this.metadata = metadata === undefined ? undefined : { ...metadata }
  }
}

/** Structured tool argument validation failure. */
export class ToolValidationError extends AgentError {
  /** Exact parameter path that failed: root is `$`, e.g. `$.account_id` or `$.items[2].name`. */
  readonly path: string
  readonly reason: string

  constructor(toolName: string, path: string, reason: string, options: AgentErrorOptions = {}) {
    super('schema', 'tool_validation', `tool ${toolName}: invalid argument at ${path || '(root)'}: ${reason}`, {
      ...options,
      toolName,
    })
    this.name = 'ToolValidationError'
    this.path = path
    this.reason = reason
  }
}

/** Session persistence failure with safe migration details. */
export class SessionPersistenceError extends AgentError {
  readonly sessionId: string | undefined
  readonly expectedVersion: number | undefined
  readonly schemaVersion: number | undefined
  readonly migrationHint: string | undefined

  constructor(
    code: Extract<AgentErrorCode, 'session_not_found' | 'session_version_mismatch' | 'session_invalid_record' | 'session_event_conflict'>,
    message: string,
    details: { sessionId?: string; expectedVersion?: number; schemaVersion?: number; migrationHint?: string } = {},
    options: AgentErrorOptions = {},
  ) {
    super('session', code, message, options)
    this.name = 'SessionPersistenceError'
    this.sessionId = details.sessionId
    this.expectedVersion = details.expectedVersion
    this.schemaVersion = details.schemaVersion
    this.migrationHint = details.migrationHint
  }
}

/**
 * MCP JSON-RPC failure carrying the protocol error object.
 *
 * The printed message reveals only the numeric code (sanitization
 * invariant); the raw server message stays on `rpcMessage` for
 * programmatic access.
 */
export class MCPRPCError extends AgentError {
  readonly rpcCode: number
  readonly rpcMessage: string
  readonly data: unknown

  constructor(rpcCode: number, rpcMessage: string, data?: unknown, options: AgentErrorOptions = {}) {
    super('mcp', 'mcp_rpc', `mcp rpc error ${rpcCode}`, options)
    this.name = 'MCPRPCError'
    this.rpcCode = rpcCode
    this.rpcMessage = rpcMessage
    this.data = data
  }
}
