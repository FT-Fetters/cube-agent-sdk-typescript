/**
 * Built-in observers: fan-out, structured logging, metrics, and sampling.
 *
 * Every observer here consumes only sanitized {@link Observation} fields and
 * emits the stable dotted `agent.*` telemetry attribute names shared with the
 * Go SDK. None of them can alter execution: child observer and sink failures
 * are caught and ignored.
 */

import { safeEndpointHost } from './events.js'
import type { AgentEventType, Observation, Observer } from './events.js'
import { TelemetryAttr, TelemetryMetricLabel } from './telemetry-attributes.js'
import type { ProviderDiagnostics } from '../types.js'
import { fnv1a32 } from '../internal/hash.js'

const DEFAULT_LOGGER_LEVEL = 'info'
const DEFAULT_LOGGER_MESSAGE = 'agent observation'
const DEFAULT_EVENT_COUNTER_NAME = 'agent_observations_total'
const DEFAULT_FAILURE_COUNTER_NAME = 'agent_observation_failures_total'
const DEFAULT_DURATION_NAME = 'agent_observation_duration'
const DEFAULT_TOOL_LIFECYCLE_DURATION_NAME = 'agent_tool_lifecycle_duration'

/** Combines observers into one; each child is isolated with its own try/catch. */
export function multiObserver(...observers: Array<Observer | undefined>): Observer {
  const children = observers.filter((observer): observer is Observer => typeof observer === 'function')
  return observation => {
    for (const child of children) notifyChild(child, observation)
  }
}

/** Structured log destination for {@link loggerObserver}. */
export interface ObservationLogger {
  log(level: string, message: string, attrs: Record<string, unknown>): void
}

export interface LoggerObserverOptions {
  /** Receives one record per observation. Defaults to a console-backed logger. */
  logger?: ObservationLogger
  /** Level string passed to the logger for every record. Defaults to "info". */
  level?: string
  /** Record message. Defaults to "agent observation". */
  message?: string
}

/**
 * Returns an observer that logs sanitized telemetry using only the stable
 * dotted `agent.*` attribute names, omitting zero and undefined fields. It
 * never logs prompts, message content, tool arguments, tool result content or
 * metadata values, raw errors, credentials, full URLs, or MCP env values.
 */
export function loggerObserver(options: LoggerObserverOptions = {}): Observer {
  const logger = options.logger ?? consoleObservationLogger
  const level = nonBlank(options.level) ?? DEFAULT_LOGGER_LEVEL
  const message = nonBlank(options.message) ?? DEFAULT_LOGGER_MESSAGE
  return observation => {
    logger.log(level, message, observationLogAttributes(observation))
  }
}

/**
 * Receives metric updates from {@link metricsObserver}. Implement this to
 * bridge observations to an application's metrics system.
 */
export interface MetricSink {
  /** Records a counter delta with low-cardinality labels. */
  addCounter(name: string, delta: number, labels: Record<string, string>): void
  /** Records a positive duration in milliseconds with low-cardinality labels. */
  recordDuration(name: string, ms: number, labels: Record<string, string>): void
}

export interface MetricsObserverOptions {
  sink: MetricSink
  /** Overrides the default "agent_observations_total" counter name. */
  eventCounterName?: string
  /** Overrides the default "agent_observation_failures_total" counter name. */
  failureCounterName?: string
  /** Overrides the default "agent_observation_duration" recording name. */
  durationName?: string
  /** Overrides the default "agent_tool_lifecycle_duration" recording name. */
  toolLifecycleDurationName?: string
}

/**
 * Returns an observer that emits counters and positive durations through a
 * caller-owned sink. Labels are limited to the stable low-cardinality set;
 * run, request, trace, and provider request IDs are intentionally omitted.
 */
export function metricsObserver(options: MetricsObserverOptions): Observer {
  const sink = options.sink
  const eventCounterName = nonBlank(options.eventCounterName) ?? DEFAULT_EVENT_COUNTER_NAME
  const failureCounterName = nonBlank(options.failureCounterName) ?? DEFAULT_FAILURE_COUNTER_NAME
  const durationName = nonBlank(options.durationName) ?? DEFAULT_DURATION_NAME
  const toolLifecycleName = nonBlank(options.toolLifecycleDurationName) ?? DEFAULT_TOOL_LIFECYCLE_DURATION_NAME
  return observation => {
    if (sink === undefined || sink === null) return
    const labels = observationMetricLabels(observation)
    sink.addCounter(eventCounterName, 1, { ...labels })
    if (observation.failed) sink.addCounter(failureCounterName, 1, { ...labels })
    if (observation.durationMs !== undefined && observation.durationMs > 0) {
      sink.recordDuration(durationName, observation.durationMs, { ...labels })
    }
    recordToolLifecycleDurations(sink, toolLifecycleName, observation)
  }
}

/** Limits sampling to observations with a matching failure state. */
export type SamplingFailureStatus = 'all' | 'failed' | 'successful'

export interface SamplingObserverOptions {
  /** Receives the observations selected by the sampler. */
  child: Observer
  /** Limits sampling to these event types. Empty or omitted means all types. */
  eventTypes?: AgentEventType[]
  /** Limits sampling by Observation.failed. Defaults to "all". */
  failureStatus?: SamplingFailureStatus
  /**
   * Sample ratio for eligible observations. Values at or below 0 (and NaN or
   * an omitted ratio) drop eligible observations; values at or above 1 keep
   * them all.
   */
  ratio?: number
  /** Keeps eligible failed observations regardless of ratio or sampler. */
  alwaysSampleFailures?: boolean
  /** Replaces the default deterministic hash sampler (ratio is then unused). */
  sampler?: (observation: Observation) => boolean
}

/**
 * Returns an observer that forwards a deterministic sample of observations to
 * a child observer. The default sampler hashes sanitized correlation fields
 * (run ID, request ID, event type) with FNV-1a into a [0, 1) bucket compared
 * against the ratio, so the same observation always gets the same decision.
 */
export function samplingObserver(options: SamplingObserverOptions): Observer {
  const child = options.child
  const eventTypes = options.eventTypes !== undefined && options.eventTypes.length > 0 ? new Set(options.eventTypes) : undefined
  const failureStatus = options.failureStatus ?? 'all'
  const ratio = normalizeSampleRatio(options.ratio)
  const alwaysSampleFailures = options.alwaysSampleFailures === true
  const sampler = options.sampler
  return observation => {
    if (typeof child !== 'function') return
    if (eventTypes !== undefined && !eventTypes.has(observation.type)) return
    if (failureStatus === 'failed' && !observation.failed) return
    if (failureStatus === 'successful' && observation.failed) return
    if (alwaysSampleFailures && observation.failed) {
      notifyChild(child, observation)
      return
    }
    if (sampler !== undefined) {
      if (sampler(observation)) notifyChild(child, observation)
      return
    }
    if (ratio <= 0) return
    if (ratio >= 1 || observationSampleBucket(observation) < ratio) notifyChild(child, observation)
  }
}

function notifyChild(child: Observer, observation: Observation): void {
  try {
    child(observation)
  } catch {
    // Observers must never alter execution.
  }
}

function nonBlank(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== '' ? value : undefined
}

const consoleObservationLogger: ObservationLogger = {
  log(level, message, attrs) {
    switch (level.toLowerCase()) {
      case 'error':
        console.error(message, attrs)
        return
      case 'warn':
        console.warn(message, attrs)
        return
      case 'debug':
        console.debug(message, attrs)
        return
      default:
        console.info(message, attrs)
    }
  },
}

function observationLogAttributes(observation: Observation): Record<string, unknown> {
  const attrs: Record<string, unknown> = {
    [TelemetryAttr.event]: observation.type,
    [TelemetryAttr.failed]: observation.failed,
  }
  setString(attrs, TelemetryAttr.agentId, observation.agentId)
  setString(attrs, TelemetryAttr.runId, observation.runId)
  setString(attrs, TelemetryAttr.subagentId, observation.subagentId)
  setString(attrs, TelemetryAttr.traceId, observation.traceId)
  setString(attrs, TelemetryAttr.spanId, observation.spanId)
  setString(attrs, TelemetryAttr.traceState, observation.traceState)
  setString(attrs, TelemetryAttr.requestId, observation.requestId)
  setString(attrs, TelemetryAttr.parentRequestId, observation.parentRequestId)
  setPositive(attrs, TelemetryAttr.round, observation.round)
  setPositive(attrs, TelemetryAttr.durationMs, observation.durationMs)
  setPositive(attrs, TelemetryAttr.estimatedTokens, observation.estimatedTokens)
  if (observation.tokenUsage !== undefined) {
    setPositive(attrs, TelemetryAttr.tokensInput, observation.tokenUsage.inputTokens)
    setPositive(attrs, TelemetryAttr.tokensOutput, observation.tokenUsage.outputTokens)
    setPositive(attrs, TelemetryAttr.tokensTotal, observation.tokenUsage.totalTokens)
  }
  if (observation.streamTelemetry !== undefined) {
    setPositive(attrs, TelemetryAttr.streamTimeToFirstTokenMs, observation.streamTelemetry.timeToFirstTokenMs)
    setPositive(attrs, TelemetryAttr.streamDeltaCount, observation.streamTelemetry.deltaCount)
    setPositive(attrs, TelemetryAttr.streamByteCount, observation.streamTelemetry.byteCount)
    setPositive(attrs, TelemetryAttr.streamThroughputBytesPerSecond, observation.streamTelemetry.throughputBytesPerSecond)
  }
  setString(attrs, TelemetryAttr.toolName, observation.toolName)
  setString(attrs, TelemetryAttr.toolRisk, observation.toolRisk)
  setString(attrs, TelemetryAttr.toolSchemaHash, observation.toolSchemaHash)
  if (observation.toolTiming !== undefined) {
    setPositive(attrs, TelemetryAttr.toolTimingValidationMs, observation.toolTiming.validationMs)
    setPositive(attrs, TelemetryAttr.toolTimingApprovalMs, observation.toolTiming.approvalMs)
    setPositive(attrs, TelemetryAttr.toolTimingExecutionMs, observation.toolTiming.executionMs)
  }
  if (observation.toolSafety !== undefined) {
    if (observation.toolSafety.timeoutConfigured) attrs[TelemetryAttr.toolTimeoutConfigured] = true
    setPositive(attrs, TelemetryAttr.toolTimeoutMs, observation.toolSafety.timeoutMs)
    setPositive(attrs, TelemetryAttr.toolMaxConcurrency, observation.toolSafety.maxConcurrency)
    setPositive(attrs, TelemetryAttr.toolMaxResultBytes, observation.toolSafety.maxResultBytes)
    setPositive(attrs, TelemetryAttr.toolScopeCount, observation.toolSafety.scopeCount)
    setString(attrs, TelemetryAttr.toolScopeHash, observation.toolSafety.scopeHash)
    setString(attrs, TelemetryAttr.toolBusinessReasonHash, observation.toolSafety.businessReasonHash)
  }
  if (observation.toolResultMetadata !== undefined) {
    setPositive(attrs, TelemetryAttr.toolResultContentBytes, observation.toolResultMetadata.contentBytes)
    if (observation.toolResultMetadata.metadataKeys.length > 0) {
      attrs[TelemetryAttr.toolResultMetadataKeys] = [...observation.toolResultMetadata.metadataKeys]
    }
    if (observation.toolResultMetadata.mcpIsError !== undefined) {
      attrs[TelemetryAttr.toolResultMcpIsError] = observation.toolResultMetadata.mcpIsError
    }
  }
  setString(attrs, TelemetryAttr.skillName, observation.skillName)
  if (
    observation.type === 'before_approval' ||
    observation.type === 'after_approval' ||
    observation.approved === true ||
    (observation.approvalReason !== undefined && observation.approvalReason !== '')
  ) {
    attrs[TelemetryAttr.approvalApproved] = observation.approved === true
  }
  setString(attrs, TelemetryAttr.approvalReason, observation.approvalReason)
  setString(attrs, TelemetryAttr.errorCategory, observation.errorCategory)
  setString(attrs, TelemetryAttr.errorModelSubcategory, observation.modelErrorSubcategory)
  setProviderDiagnosticsAttributes(attrs, observation.providerDiagnostics)
  return attrs
}

function setProviderDiagnosticsAttributes(attrs: Record<string, unknown>, diagnostics: ProviderDiagnostics | undefined): void {
  if (diagnostics === undefined) return
  setString(attrs, TelemetryAttr.providerName, diagnostics.provider)
  if (diagnostics.httpStatus !== undefined && diagnostics.httpStatus > 0) {
    attrs[TelemetryAttr.providerHttpStatus] = diagnostics.httpStatus
  }
  if (diagnostics.endpointHost !== undefined) {
    setString(attrs, TelemetryAttr.providerEndpointHost, safeEndpointHost(diagnostics.endpointHost))
  }
  setString(attrs, TelemetryAttr.providerRequestId, diagnostics.requestId)
  setString(attrs, TelemetryAttr.providerRetryAfter, diagnostics.retryAfter)
  setString(attrs, TelemetryAttr.providerRateLimitLimit, diagnostics.rateLimitLimit)
  setString(attrs, TelemetryAttr.providerRateLimitRemaining, diagnostics.rateLimitRemaining)
  setString(attrs, TelemetryAttr.providerRateLimitReset, diagnostics.rateLimitReset)
}

function setString(attrs: Record<string, unknown>, name: string, value: string | undefined): void {
  if (value !== undefined && value !== '') attrs[name] = value
}

function setPositive(attrs: Record<string, unknown>, name: string, value: number | undefined): void {
  if (value !== undefined && value > 0) attrs[name] = value
}

function observationMetricLabels(observation: Observation): Record<string, string> {
  const labels: Record<string, string> = {
    [TelemetryMetricLabel.event]: observation.type.trim(),
    [TelemetryMetricLabel.failed]: String(observation.failed),
  }
  setLabel(labels, TelemetryMetricLabel.errorCategory, observation.errorCategory)
  setLabel(labels, TelemetryMetricLabel.modelErrorSubcategory, observation.modelErrorSubcategory)
  setLabel(labels, TelemetryMetricLabel.toolName, observation.toolName)
  setLabel(labels, TelemetryMetricLabel.toolRisk, observation.toolRisk)
  setLabel(labels, TelemetryMetricLabel.provider, observation.providerDiagnostics?.provider)
  const httpStatus = observation.providerDiagnostics?.httpStatus
  if (httpStatus !== undefined && httpStatus > 0) labels[TelemetryMetricLabel.httpStatus] = String(httpStatus)
  return labels
}

function recordToolLifecycleDurations(sink: MetricSink, name: string, observation: Observation): void {
  if (observation.type !== 'after_tool' || observation.toolTiming === undefined) return
  const segments: Array<[string, number]> = [
    ['validation', observation.toolTiming.validationMs],
    ['approval', observation.toolTiming.approvalMs],
    ['execution', observation.toolTiming.executionMs],
  ]
  for (const [phase, ms] of segments) {
    if (ms <= 0) continue
    sink.recordDuration(name, ms, toolLifecycleLabels(observation, phase))
  }
}

function toolLifecycleLabels(observation: Observation, phase: string): Record<string, string> {
  const labels: Record<string, string> = {
    [TelemetryMetricLabel.event]: observation.type.trim(),
    [TelemetryMetricLabel.failed]: String(observation.failed),
  }
  setLabel(labels, TelemetryMetricLabel.errorCategory, observation.errorCategory)
  setLabel(labels, TelemetryMetricLabel.toolRisk, observation.toolRisk)
  labels[TelemetryMetricLabel.toolPhase] = phase
  return labels
}

function setLabel(labels: Record<string, string>, name: string, value: string | undefined): void {
  if (value === undefined) return
  const trimmed = value.trim()
  if (trimmed !== '') labels[name] = trimmed
}

function normalizeSampleRatio(ratio: number | undefined): number {
  if (ratio === undefined || Number.isNaN(ratio) || ratio <= 0) return 0
  if (ratio >= 1) return 1
  return ratio
}

function observationSampleBucket(observation: Observation): number {
  const hash = fnv1a32(`${observation.runId}\u0000${observation.requestId}\u0000${observation.type}`)
  return hash / 0x100000000
}
