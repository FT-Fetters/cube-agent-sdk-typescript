import { describe, expect, it } from 'vitest'

import {
  TelemetryAttr,
  TelemetryMetricLabel,
  forbiddenTelemetryFieldNames,
  highCardinalityTelemetryAttributeNames,
  lowCardinalityTelemetryAttributeNames,
  stableTelemetryAttributeNames,
  stableTelemetryMetricLabelNames,
} from '../src/observability/telemetry-attributes.js'

// These literals are duplicated from the source on purpose (mirroring the Go
// SDK's drift tests): a source edit cannot silently pass.
const EXPECTED_STABLE_ATTRIBUTES = [
  'agent.event',
  'agent.failed',
  'agent.id',
  'agent.run_id',
  'agent.subagent_id',
  'agent.trace_id',
  'agent.span_id',
  'agent.trace_state',
  'agent.request_id',
  'agent.parent_request_id',
  'agent.round',
  'agent.duration_ms',
  'agent.estimated_tokens',
  'agent.tokens.input',
  'agent.tokens.output',
  'agent.tokens.total',
  'agent.stream.time_to_first_token_ms',
  'agent.stream.delta_count',
  'agent.stream.byte_count',
  'agent.stream.throughput_bytes_per_second',
  'agent.tool.name',
  'agent.tool.risk',
  'agent.tool.schema_hash',
  'agent.tool.timing.validation_ms',
  'agent.tool.timing.approval_ms',
  'agent.tool.timing.execution_ms',
  'agent.tool.timeout_configured',
  'agent.tool.timeout_ms',
  'agent.tool.max_concurrency',
  'agent.tool.max_result_bytes',
  'agent.tool.scope.count',
  'agent.tool.scope.hash',
  'agent.tool.business_reason.hash',
  'agent.tool.result.content_bytes',
  'agent.tool.result.metadata_keys',
  'agent.tool.result.mcp_is_error',
  'agent.skill.name',
  'agent.approval.approved',
  'agent.approval.reason',
  'agent.error.category',
  'agent.error.model_subcategory',
  'agent.provider.name',
  'agent.provider.http_status',
  'agent.provider.endpoint_host',
  'agent.provider.request_id',
  'agent.provider.retry_after',
  'agent.provider.rate_limit.limit',
  'agent.provider.rate_limit.remaining',
  'agent.provider.rate_limit.reset',
]

const EXPECTED_LOW_CARDINALITY = [
  'agent.event',
  'agent.failed',
  'agent.tool.risk',
  'agent.tool.result.mcp_is_error',
  'agent.tool.timeout_configured',
  'agent.approval.approved',
  'agent.error.category',
  'agent.error.model_subcategory',
  'agent.provider.name',
  'agent.provider.http_status',
]

const EXPECTED_HIGH_CARDINALITY = [
  'agent.id',
  'agent.run_id',
  'agent.subagent_id',
  'agent.trace_id',
  'agent.span_id',
  'agent.trace_state',
  'agent.request_id',
  'agent.parent_request_id',
  'agent.tool.name',
  'agent.tool.schema_hash',
  'agent.tool.scope.hash',
  'agent.tool.business_reason.hash',
  'agent.tool.result.metadata_keys',
  'agent.skill.name',
  'agent.approval.reason',
  'agent.provider.endpoint_host',
  'agent.provider.request_id',
  'agent.provider.retry_after',
  'agent.provider.rate_limit.limit',
  'agent.provider.rate_limit.remaining',
  'agent.provider.rate_limit.reset',
]

const EXPECTED_METRIC_LABELS = [
  'event',
  'failed',
  'error_category',
  'model_error_subcategory',
  'tool_name',
  'tool_risk',
  'provider',
  'http_status',
  'tool_phase',
]

const EXPECTED_FORBIDDEN = [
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
]

describe('telemetry attribute contract', () => {
  it('pins the stable attribute names in declaration order', () => {
    expect([...stableTelemetryAttributeNames]).toEqual(EXPECTED_STABLE_ATTRIBUTES)
  })

  it('pins the low-cardinality attribute names in declaration order', () => {
    expect([...lowCardinalityTelemetryAttributeNames]).toEqual(EXPECTED_LOW_CARDINALITY)
  })

  it('pins the high-cardinality attribute names in declaration order', () => {
    expect([...highCardinalityTelemetryAttributeNames]).toEqual(EXPECTED_HIGH_CARDINALITY)
  })

  it('pins the stable metric label names in declaration order', () => {
    expect([...stableTelemetryMetricLabelNames]).toEqual(EXPECTED_METRIC_LABELS)
  })

  it('pins the forbidden telemetry field names', () => {
    expect([...forbiddenTelemetryFieldNames]).toEqual(EXPECTED_FORBIDDEN)
  })

  it('freezes every exported object and list', () => {
    for (const value of [
      TelemetryAttr,
      TelemetryMetricLabel,
      stableTelemetryAttributeNames,
      lowCardinalityTelemetryAttributeNames,
      highCardinalityTelemetryAttributeNames,
      stableTelemetryMetricLabelNames,
      forbiddenTelemetryFieldNames,
    ]) {
      expect(Object.isFrozen(value)).toBe(true)
    }
    expect(() => (stableTelemetryAttributeNames as string[]).push('x')).toThrow(TypeError)
  })

  it('keeps cardinality lists subsets of the stable list with no overlap', () => {
    const stable = new Set(stableTelemetryAttributeNames)
    for (const name of lowCardinalityTelemetryAttributeNames) expect(stable.has(name)).toBe(true)
    for (const name of highCardinalityTelemetryAttributeNames) expect(stable.has(name)).toBe(true)
    const low = new Set(lowCardinalityTelemetryAttributeNames)
    for (const name of highCardinalityTelemetryAttributeNames) expect(low.has(name)).toBe(false)
    // Deliberately NOT asserting low ∪ high === stable: mid-cardinality
    // attributes (rounds, durations, token counts, limits) are in neither.
  })

  it('derives the stable lists exactly from the constant objects, without duplicates', () => {
    expect([...stableTelemetryAttributeNames]).toEqual(Object.values(TelemetryAttr))
    expect([...stableTelemetryMetricLabelNames]).toEqual(Object.values(TelemetryMetricLabel))
    expect(new Set(Object.values(TelemetryAttr)).size).toBe(Object.values(TelemetryAttr).length)
    expect(new Set(Object.values(TelemetryMetricLabel)).size).toBe(Object.values(TelemetryMetricLabel).length)
  })

  it('shares no names between the forbidden and stable lists', () => {
    const stable = new Set<string>(stableTelemetryAttributeNames)
    for (const name of forbiddenTelemetryFieldNames) expect(stable.has(name)).toBe(false)
  })
})
