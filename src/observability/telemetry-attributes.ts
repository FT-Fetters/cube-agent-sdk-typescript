/**
 * Stable telemetry names — part of the SDK observability contract, shared
 * with the Go SDK. Existing names must remain stable across compatible
 * releases; add new names instead of changing or reusing an existing name
 * for a different meaning.
 */

/** Stable dotted `agent.*` attribute names for logs, traces, and custom observers. */
export const TelemetryAttr = Object.freeze({
  event: 'agent.event',
  failed: 'agent.failed',
  agentId: 'agent.id',
  runId: 'agent.run_id',
  subagentId: 'agent.subagent_id',
  traceId: 'agent.trace_id',
  spanId: 'agent.span_id',
  traceState: 'agent.trace_state',
  requestId: 'agent.request_id',
  parentRequestId: 'agent.parent_request_id',
  round: 'agent.round',
  durationMs: 'agent.duration_ms',
  estimatedTokens: 'agent.estimated_tokens',
  tokensInput: 'agent.tokens.input',
  tokensOutput: 'agent.tokens.output',
  tokensTotal: 'agent.tokens.total',
  streamTimeToFirstTokenMs: 'agent.stream.time_to_first_token_ms',
  streamDeltaCount: 'agent.stream.delta_count',
  streamByteCount: 'agent.stream.byte_count',
  streamThroughputBytesPerSecond: 'agent.stream.throughput_bytes_per_second',
  toolName: 'agent.tool.name',
  toolRisk: 'agent.tool.risk',
  toolSchemaHash: 'agent.tool.schema_hash',
  toolTimingValidationMs: 'agent.tool.timing.validation_ms',
  toolTimingApprovalMs: 'agent.tool.timing.approval_ms',
  toolTimingExecutionMs: 'agent.tool.timing.execution_ms',
  toolTimeoutConfigured: 'agent.tool.timeout_configured',
  toolTimeoutMs: 'agent.tool.timeout_ms',
  toolMaxConcurrency: 'agent.tool.max_concurrency',
  toolMaxResultBytes: 'agent.tool.max_result_bytes',
  toolScopeCount: 'agent.tool.scope.count',
  toolScopeHash: 'agent.tool.scope.hash',
  toolBusinessReasonHash: 'agent.tool.business_reason.hash',
  toolResultContentBytes: 'agent.tool.result.content_bytes',
  toolResultMetadataKeys: 'agent.tool.result.metadata_keys',
  toolResultMcpIsError: 'agent.tool.result.mcp_is_error',
  skillName: 'agent.skill.name',
  approvalApproved: 'agent.approval.approved',
  approvalReason: 'agent.approval.reason',
  errorCategory: 'agent.error.category',
  errorModelSubcategory: 'agent.error.model_subcategory',
  providerName: 'agent.provider.name',
  providerHttpStatus: 'agent.provider.http_status',
  providerEndpointHost: 'agent.provider.endpoint_host',
  providerRequestId: 'agent.provider.request_id',
  providerRetryAfter: 'agent.provider.retry_after',
  providerRateLimitLimit: 'agent.provider.rate_limit.limit',
  providerRateLimitRemaining: 'agent.provider.rate_limit.remaining',
  providerRateLimitReset: 'agent.provider.rate_limit.reset',
} as const)

/** One of the stable `agent.*` telemetry attribute names. */
export type TelemetryAttributeName = (typeof TelemetryAttr)[keyof typeof TelemetryAttr]

/**
 * Stable metric label names keeping metrics-observer output compatible with
 * existing installations. Prefer only low-cardinality labels for backend
 * metrics; use the `agent.*` attributes for logs and traces.
 */
export const TelemetryMetricLabel = Object.freeze({
  event: 'event',
  failed: 'failed',
  errorCategory: 'error_category',
  modelErrorSubcategory: 'model_error_subcategory',
  toolName: 'tool_name',
  toolRisk: 'tool_risk',
  provider: 'provider',
  httpStatus: 'http_status',
  toolPhase: 'tool_phase',
} as const)

/** One of the stable metric label names. */
export type TelemetryMetricLabelName = (typeof TelemetryMetricLabel)[keyof typeof TelemetryMetricLabel]

/**
 * The safe, stable `agent.*` attribute names used by logs, traces, custom
 * observers, and documentation.
 */
export const stableTelemetryAttributeNames: readonly TelemetryAttributeName[] = Object.freeze(
  Object.values(TelemetryAttr),
)

/**
 * Stable attributes that are safe to use as metric labels when the backend
 * also allows their value domains.
 */
export const lowCardinalityTelemetryAttributeNames: readonly TelemetryAttributeName[] = Object.freeze([
  TelemetryAttr.event,
  TelemetryAttr.failed,
  TelemetryAttr.toolRisk,
  TelemetryAttr.toolResultMcpIsError,
  TelemetryAttr.toolTimeoutConfigured,
  TelemetryAttr.approvalApproved,
  TelemetryAttr.errorCategory,
  TelemetryAttr.errorModelSubcategory,
  TelemetryAttr.providerName,
  TelemetryAttr.providerHttpStatus,
])

/**
 * Safe attributes that should stay in logs or traces rather than default
 * metric labels.
 */
export const highCardinalityTelemetryAttributeNames: readonly TelemetryAttributeName[] = Object.freeze([
  TelemetryAttr.agentId,
  TelemetryAttr.runId,
  TelemetryAttr.subagentId,
  TelemetryAttr.traceId,
  TelemetryAttr.spanId,
  TelemetryAttr.traceState,
  TelemetryAttr.requestId,
  TelemetryAttr.parentRequestId,
  TelemetryAttr.toolName,
  TelemetryAttr.toolSchemaHash,
  TelemetryAttr.toolScopeHash,
  TelemetryAttr.toolBusinessReasonHash,
  TelemetryAttr.toolResultMetadataKeys,
  TelemetryAttr.skillName,
  TelemetryAttr.approvalReason,
  TelemetryAttr.providerEndpointHost,
  TelemetryAttr.providerRequestId,
  TelemetryAttr.providerRetryAfter,
  TelemetryAttr.providerRateLimitLimit,
  TelemetryAttr.providerRateLimitRemaining,
  TelemetryAttr.providerRateLimitReset,
])

/** The metrics observer's stable label names. */
export const stableTelemetryMetricLabelNames: readonly TelemetryMetricLabelName[] = Object.freeze(
  Object.values(TelemetryMetricLabel),
)

/**
 * Sensitive data classes that built-in observers must not emit as
 * attributes, labels, or span events.
 */
export const forbiddenTelemetryFieldNames: readonly string[] = Object.freeze([
  'prompts',
  'message_content',
  'tool_arguments',
  'tool_result_content',
  'tool_result_metadata_values',
  'raw_errors',
  'credentials',
  'full_provider_urls',
  'mcp_environment_values',
  'tool_scope_values',
  'tool_business_reasons',
])
