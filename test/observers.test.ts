import { afterEach, describe, expect, it, vi } from 'vitest'

import { observationFromEvent } from '../src/observability/events.js'
import type { AgentEvent, Observation, Observer } from '../src/observability/events.js'
import {
  loggerObserver,
  metricsObserver,
  multiObserver,
  samplingObserver,
  type MetricSink,
} from '../src/observability/observers.js'
import {
  stableTelemetryAttributeNames,
  stableTelemetryMetricLabelNames,
} from '../src/observability/telemetry-attributes.js'

function observation(overrides: Partial<Observation> = {}): Observation {
  return {
    type: 'after_model',
    agentId: 'agent-1',
    runId: 'run-1',
    requestId: 'agent-1-request-1',
    round: 1,
    failed: false,
    ...overrides,
  }
}

function fullObservation(): Observation {
  return observation({
    type: 'after_tool',
    subagentId: 'agent-1-subagent-1',
    toolName: 'search',
    toolRisk: 'read',
    toolSchemaHash: 'sha256:abc',
    skillName: 'research',
    traceId: 'trace-1',
    spanId: 'span-1',
    traceState: 'vendor=1',
    parentRequestId: 'agent-1-request-0',
    round: 2,
    durationMs: 12.5,
    estimatedTokens: 42,
    toolTiming: { validationMs: 1, approvalMs: 2, executionMs: 3 },
    toolSafety: {
      timeoutConfigured: true,
      timeoutMs: 5000,
      maxConcurrency: 2,
      maxResultBytes: 1024,
      scopeCount: 1,
      scopeHash: 'sha256:scope',
      businessReasonHash: 'sha256:reason',
    },
    tokenUsage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    streamTelemetry: {
      timeToFirstTokenMs: 80,
      deltaCount: 5,
      byteCount: 640,
      throughputBytesPerSecond: 8000,
    },
    providerDiagnostics: {
      provider: 'anthropic',
      httpStatus: 429,
      endpointHost: 'api.anthropic.com',
      requestId: 'req-abc',
      retryAfter: '2',
      rateLimitLimit: '100',
      rateLimitRemaining: '0',
      rateLimitReset: '2026-07-03T00:00:00Z',
    },
    toolResultMetadata: { contentBytes: 128, metadataKeys: ['alpha', 'beta'], mcpIsError: false },
    modelErrorSubcategory: 'rate_limited',
    approved: true,
    approvalReason: 'allowed by policy',
    errorCategory: 'model',
    failed: true,
  })
}

function captureLogger() {
  const records: Array<{ level: string; message: string; attrs: Record<string, unknown> }> = []
  return {
    records,
    logger: {
      log(level: string, message: string, attrs: Record<string, unknown>): void {
        records.push({ level, message, attrs })
      },
    },
  }
}

function captureSink() {
  const counters: Array<{ name: string; delta: number; labels: Record<string, string> }> = []
  const durations: Array<{ name: string; ms: number; labels: Record<string, string> }> = []
  const sink: MetricSink = {
    addCounter(name, delta, labels) {
      counters.push({ name, delta, labels })
    },
    recordDuration(name, ms, labels) {
      durations.push({ name, ms, labels })
    },
  }
  return { counters, durations, sink }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('multiObserver', () => {
  it('fans out to every child in order', () => {
    const calls: string[] = []
    const first: Observer = () => calls.push('first')
    const second: Observer = () => calls.push('second')
    multiObserver(first, second)(observation())
    expect(calls).toEqual(['first', 'second'])
  })

  it('skips undefined observers', () => {
    const seen: Observation[] = []
    const child: Observer = o => seen.push(o)
    multiObserver(undefined, child, undefined)(observation())
    expect(seen).toHaveLength(1)
  })

  it('swallows a throwing child and still notifies later children', () => {
    const seen: string[] = []
    const boom: Observer = () => {
      throw new Error('observer failure')
    }
    const after: Observer = () => seen.push('after')
    expect(() => multiObserver(boom, after)(observation())).not.toThrow()
    expect(seen).toEqual(['after'])
  })
})

describe('loggerObserver', () => {
  it('logs with default level and message', () => {
    const { records, logger } = captureLogger()
    loggerObserver({ logger })(observation())
    expect(records).toHaveLength(1)
    expect(records[0]!.level).toBe('info')
    expect(records[0]!.message).toBe('agent observation')
  })

  it('honors custom level and message', () => {
    const { records, logger } = captureLogger()
    loggerObserver({ logger, level: 'debug', message: 'telemetry' })(observation())
    expect(records[0]!.level).toBe('debug')
    expect(records[0]!.message).toBe('telemetry')
  })

  it('emits the stable dotted agent.* attributes for a full observation', () => {
    const { records, logger } = captureLogger()
    loggerObserver({ logger })(fullObservation())
    const attrs = records[0]!.attrs
    expect(attrs['agent.event']).toBe('after_tool')
    expect(attrs['agent.failed']).toBe(true)
    expect(attrs['agent.id']).toBe('agent-1')
    expect(attrs['agent.run_id']).toBe('run-1')
    expect(attrs['agent.subagent_id']).toBe('agent-1-subagent-1')
    expect(attrs['agent.trace_id']).toBe('trace-1')
    expect(attrs['agent.span_id']).toBe('span-1')
    expect(attrs['agent.trace_state']).toBe('vendor=1')
    expect(attrs['agent.request_id']).toBe('agent-1-request-1')
    expect(attrs['agent.parent_request_id']).toBe('agent-1-request-0')
    expect(attrs['agent.round']).toBe(2)
    expect(attrs['agent.duration_ms']).toBe(12.5)
    expect(attrs['agent.estimated_tokens']).toBe(42)
    expect(attrs['agent.tokens.input']).toBe(10)
    expect(attrs['agent.tokens.output']).toBe(20)
    expect(attrs['agent.tokens.total']).toBe(30)
    expect(attrs['agent.stream.time_to_first_token_ms']).toBe(80)
    expect(attrs['agent.stream.delta_count']).toBe(5)
    expect(attrs['agent.stream.byte_count']).toBe(640)
    expect(attrs['agent.stream.throughput_bytes_per_second']).toBe(8000)
    expect(attrs['agent.tool.name']).toBe('search')
    expect(attrs['agent.tool.risk']).toBe('read')
    expect(attrs['agent.tool.schema_hash']).toBe('sha256:abc')
    expect(attrs['agent.tool.timing.validation_ms']).toBe(1)
    expect(attrs['agent.tool.timing.approval_ms']).toBe(2)
    expect(attrs['agent.tool.timing.execution_ms']).toBe(3)
    expect(attrs['agent.tool.timeout_configured']).toBe(true)
    expect(attrs['agent.tool.timeout_ms']).toBe(5000)
    expect(attrs['agent.tool.max_concurrency']).toBe(2)
    expect(attrs['agent.tool.max_result_bytes']).toBe(1024)
    expect(attrs['agent.tool.scope.count']).toBe(1)
    expect(attrs['agent.tool.scope.hash']).toBe('sha256:scope')
    expect(attrs['agent.tool.business_reason.hash']).toBe('sha256:reason')
    expect(attrs['agent.tool.result.content_bytes']).toBe(128)
    expect(attrs['agent.tool.result.metadata_keys']).toEqual(['alpha', 'beta'])
    expect(attrs['agent.tool.result.mcp_is_error']).toBe(false)
    expect(attrs['agent.skill.name']).toBe('research')
    expect(attrs['agent.approval.approved']).toBe(true)
    expect(attrs['agent.approval.reason']).toBe('allowed by policy')
    expect(attrs['agent.error.category']).toBe('model')
    expect(attrs['agent.error.model_subcategory']).toBe('rate_limited')
    expect(attrs['agent.provider.name']).toBe('anthropic')
    expect(attrs['agent.provider.http_status']).toBe(429)
    expect(attrs['agent.provider.endpoint_host']).toBe('api.anthropic.com')
    expect(attrs['agent.provider.request_id']).toBe('req-abc')
    expect(attrs['agent.provider.retry_after']).toBe('2')
    expect(attrs['agent.provider.rate_limit.limit']).toBe('100')
    expect(attrs['agent.provider.rate_limit.remaining']).toBe('0')
    expect(attrs['agent.provider.rate_limit.reset']).toBe('2026-07-03T00:00:00Z')
  })

  it('emits only agent.* attribute names', () => {
    const { records, logger } = captureLogger()
    loggerObserver({ logger })(fullObservation())
    for (const key of Object.keys(records[0]!.attrs)) {
      expect(key).toMatch(/^agent\./)
    }
  })

  it('emits only names from the exported stable attribute contract', () => {
    const { records, logger } = captureLogger()
    loggerObserver({ logger })(fullObservation())
    const stable = new Set<string>(stableTelemetryAttributeNames)
    for (const key of Object.keys(records[0]!.attrs)) {
      expect(stable.has(key)).toBe(true)
    }
  })

  it('omits zero and undefined fields', () => {
    const { records, logger } = captureLogger()
    loggerObserver({ logger })(
      observation({
        round: 0,
        durationMs: 0,
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        streamTelemetry: { timeToFirstTokenMs: 0, deltaCount: 0, byteCount: 0, throughputBytesPerSecond: 0 },
        toolTiming: { validationMs: 0, approvalMs: 0, executionMs: 0 },
      }),
    )
    expect(Object.keys(records[0]!.attrs).sort()).toEqual([
      'agent.event',
      'agent.failed',
      'agent.id',
      'agent.request_id',
      'agent.run_id',
    ])
  })

  it('keeps only positive token usage components', () => {
    const { records, logger } = captureLogger()
    loggerObserver({ logger })(observation({ tokenUsage: { inputTokens: 7, outputTokens: 0, totalTokens: 7 } }))
    const attrs = records[0]!.attrs
    expect(attrs['agent.tokens.input']).toBe(7)
    expect(attrs).not.toHaveProperty('agent.tokens.output')
    expect(attrs['agent.tokens.total']).toBe(7)
  })

  it('always records the approval decision on approval events', () => {
    const { records, logger } = captureLogger()
    loggerObserver({ logger })(observation({ type: 'after_approval', toolName: 'search' }))
    const attrs = records[0]!.attrs
    expect(attrs['agent.approval.approved']).toBe(false)
    expect(attrs).not.toHaveProperty('agent.approval.reason')
  })

  it('omits approval attributes on non-approval events without a decision', () => {
    const { records, logger } = captureLogger()
    loggerObserver({ logger })(observation())
    expect(records[0]!.attrs).not.toHaveProperty('agent.approval.approved')
  })

  it('sanitizes the provider endpoint host down to the host', () => {
    const { records, logger } = captureLogger()
    loggerObserver({ logger })(
      observation({
        providerDiagnostics: { endpointHost: 'https://user:secret@api.example.com/v1/messages?key=sk-live' },
      }),
    )
    expect(records[0]!.attrs['agent.provider.endpoint_host']).toBe('api.example.com')
  })

  it('strips path fragments from non-URL endpoint hosts', () => {
    const { records, logger } = captureLogger()
    loggerObserver({ logger })(observation({ providerDiagnostics: { endpointHost: 'api.example.com/v1?key=x' } }))
    expect(records[0]!.attrs['agent.provider.endpoint_host']).toBe('api.example.com')
  })

  it('writes to console by default', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    loggerObserver()(observation())
    expect(info).toHaveBeenCalledTimes(1)
    expect(info.mock.calls[0]![0]).toBe('agent observation')
    expect(info.mock.calls[0]![1]).toMatchObject({ 'agent.event': 'after_model' })
  })

  it('routes error-level records to console.error by default', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    loggerObserver({ level: 'error' })(observation())
    expect(error).toHaveBeenCalledTimes(1)
  })
})

describe('metricsObserver', () => {
  it('increments the event counter for every observation', () => {
    const { counters, sink } = captureSink()
    const observe = metricsObserver({ sink })
    observe(observation())
    observe(observation({ failed: true, errorCategory: 'model' }))
    const events = counters.filter(c => c.name === 'agent_observations_total')
    expect(events).toHaveLength(2)
    expect(events[0]!.delta).toBe(1)
    expect(events[0]!.labels).toEqual({ event: 'after_model', failed: 'false' })
    expect(events[1]!.labels).toEqual({ event: 'after_model', failed: 'true', error_category: 'model' })
  })

  it('increments the failure counter only for failed observations', () => {
    const { counters, sink } = captureSink()
    const observe = metricsObserver({ sink })
    observe(observation())
    observe(observation({ failed: true }))
    const failures = counters.filter(c => c.name === 'agent_observation_failures_total')
    expect(failures).toHaveLength(1)
    expect(failures[0]!.labels['failed']).toBe('true')
  })

  it('records only positive durations', () => {
    const { durations, sink } = captureSink()
    const observe = metricsObserver({ sink })
    observe(observation())
    observe(observation({ durationMs: 0 }))
    observe(observation({ durationMs: 25 }))
    const recorded = durations.filter(d => d.name === 'agent_observation_duration')
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.ms).toBe(25)
  })

  it('limits labels to the stable low-cardinality set', () => {
    const { counters, sink } = captureSink()
    metricsObserver({ sink })(fullObservation())
    const labels = counters[0]!.labels
    expect(labels).toEqual({
      event: 'after_tool',
      failed: 'true',
      error_category: 'model',
      model_error_subcategory: 'rate_limited',
      tool_name: 'search',
      tool_risk: 'read',
      provider: 'anthropic',
      http_status: '429',
    })
  })

  it('emits only labels from the exported stable metric label contract', () => {
    const { counters, durations, sink } = captureSink()
    metricsObserver({ sink })(fullObservation())
    metricsObserver({ sink })(
      observation({
        type: 'after_tool',
        toolName: 'search',
        toolRisk: 'read',
        toolTiming: { validationMs: 1, approvalMs: 2, executionMs: 3 },
      }),
    )
    const stable = new Set<string>(stableTelemetryMetricLabelNames)
    for (const call of [...counters, ...durations]) {
      for (const label of Object.keys(call.labels)) {
        expect(stable.has(label)).toBe(true)
      }
    }
  })

  it('records positive tool lifecycle segments with tool_phase and no tool_name', () => {
    const { durations, sink } = captureSink()
    metricsObserver({ sink })(
      observation({
        type: 'after_tool',
        toolName: 'search',
        toolRisk: 'read',
        toolTiming: { validationMs: 1, approvalMs: 0, executionMs: 3 },
      }),
    )
    const lifecycle = durations.filter(d => d.name === 'agent_tool_lifecycle_duration')
    expect(lifecycle).toHaveLength(2)
    expect(lifecycle[0]!.labels['tool_phase']).toBe('validation')
    expect(lifecycle[0]!.ms).toBe(1)
    expect(lifecycle[1]!.labels['tool_phase']).toBe('execution')
    expect(lifecycle[1]!.ms).toBe(3)
    for (const call of lifecycle) {
      expect(call.labels).not.toHaveProperty('tool_name')
      expect(call.labels['tool_risk']).toBe('read')
    }
  })

  it('does not record tool lifecycle segments for other event types', () => {
    const { durations, sink } = captureSink()
    metricsObserver({ sink })(
      observation({ type: 'after_model', toolTiming: { validationMs: 1, approvalMs: 2, executionMs: 3 } }),
    )
    expect(durations.filter(d => d.name === 'agent_tool_lifecycle_duration')).toHaveLength(0)
  })

  it('honors custom metric names and falls back to defaults for blank names', () => {
    const { counters, durations, sink } = captureSink()
    const observe = metricsObserver({
      sink,
      eventCounterName: 'events_total',
      failureCounterName: '   ',
      durationName: 'latency',
    })
    observe(observation({ failed: true, durationMs: 5 }))
    expect(counters.map(c => c.name)).toEqual(['events_total', 'agent_observation_failures_total'])
    expect(durations.map(d => d.name)).toEqual(['latency'])
  })

  it('gives every sink call its own labels object', () => {
    const { counters, durations, sink } = captureSink()
    metricsObserver({ sink })(observation({ failed: true, durationMs: 5 }))
    counters[0]!.labels['event'] = 'mutated'
    expect(counters[1]!.labels['event']).toBe('after_model')
    expect(durations[0]!.labels['event']).toBe('after_model')
  })
})

describe('samplingObserver', () => {
  it('forwards everything at ratio 1 and above', () => {
    const seen: Observation[] = []
    const observe = samplingObserver({ child: o => seen.push(o), ratio: 1 })
    observe(observation())
    observe(observation({ failed: true }))
    expect(seen).toHaveLength(2)
    const clamped: Observation[] = []
    samplingObserver({ child: o => clamped.push(o), ratio: 5 })(observation())
    expect(clamped).toHaveLength(1)
  })

  it('drops everything at ratio 0, NaN, or when ratio is omitted', () => {
    const seen: Observation[] = []
    const child: Observer = o => seen.push(o)
    samplingObserver({ child, ratio: 0 })(observation())
    samplingObserver({ child, ratio: Number.NaN })(observation())
    samplingObserver({ child })(observation())
    expect(seen).toHaveLength(0)
  })

  it('filters by event type', () => {
    const seen: Observation[] = []
    const observe = samplingObserver({ child: o => seen.push(o), eventTypes: ['after_tool'], ratio: 1 })
    observe(observation({ type: 'after_model' }))
    observe(observation({ type: 'after_tool' }))
    expect(seen.map(o => o.type)).toEqual(['after_tool'])
  })

  it('filters by failure status', () => {
    const failedOnly: Observation[] = []
    const successOnly: Observation[] = []
    const failedObserve = samplingObserver({ child: o => failedOnly.push(o), failureStatus: 'failed', ratio: 1 })
    const successObserve = samplingObserver({
      child: o => successOnly.push(o),
      failureStatus: 'successful',
      ratio: 1,
    })
    for (const observe of [failedObserve, successObserve]) {
      observe(observation())
      observe(observation({ failed: true }))
    }
    expect(failedOnly.map(o => o.failed)).toEqual([true])
    expect(successOnly.map(o => o.failed)).toEqual([false])
  })

  it('always forwards failures when alwaysSampleFailures is set, regardless of ratio', () => {
    const seen: Observation[] = []
    const observe = samplingObserver({ child: o => seen.push(o), ratio: 0, alwaysSampleFailures: true })
    observe(observation())
    observe(observation({ failed: true }))
    expect(seen.map(o => o.failed)).toEqual([true])
  })

  it('uses a custom sampler when provided', () => {
    const seen: Observation[] = []
    const sampled: Observation[] = []
    const observe = samplingObserver({
      child: o => seen.push(o),
      sampler: o => {
        sampled.push(o)
        return o.runId === 'run-keep'
      },
    })
    observe(observation({ runId: 'run-keep' }))
    observe(observation({ runId: 'run-drop' }))
    expect(sampled).toHaveLength(2)
    expect(seen.map(o => o.runId)).toEqual(['run-keep'])
  })

  it('samples deterministically with the default sampler', () => {
    const keptRunIds = (): string[] => {
      const seen: string[] = []
      const observe = samplingObserver({ child: o => seen.push(o.runId), ratio: 0.5 })
      for (let i = 0; i < 300; i++) observe(observation({ runId: `run-${i}` }))
      return seen
    }
    const first = keptRunIds()
    const second = keptRunIds()
    expect(first).toEqual(second)
    expect(first.length).toBeGreaterThan(90)
    expect(first.length).toBeLessThan(210)
  })

  it('keeps a superset of sampled observations as the ratio grows', () => {
    const keptAt = (ratio: number): Set<string> => {
      const seen = new Set<string>()
      const observe = samplingObserver({ child: o => seen.add(o.runId), ratio })
      for (let i = 0; i < 200; i++) observe(observation({ runId: `run-${i}` }))
      return seen
    }
    const low = keptAt(0.3)
    const high = keptAt(0.7)
    expect(low.size).toBeGreaterThan(0)
    expect(high.size).toBeGreaterThan(low.size)
    for (const runId of low) expect(high.has(runId)).toBe(true)
  })

  it('swallows child observer exceptions', () => {
    const observe = samplingObserver({
      child: () => {
        throw new Error('child failure')
      },
      ratio: 1,
    })
    expect(() => observe(observation())).not.toThrow()
  })
})

describe('observationFromEvent provider diagnostics normalization', () => {
  it('reduces a full URL with credentials and query strings to a bare host', () => {
    const event: AgentEvent = {
      type: 'after_model',
      agentId: 'agent-1',
      runId: 'run-1',
      requestId: 'agent-1-request-1',
      round: 1,
      error: new Error('failed'),
      providerDiagnostics: {
        provider: ' custom ',
        httpStatus: 401,
        endpointHost: 'https://user:password@api.example.test/v1/chat/completions?api_key=secret',
        requestId: ' req-9 ',
      },
    }
    const result = observationFromEvent(event)
    expect(result.providerDiagnostics).toEqual({
      provider: 'custom',
      httpStatus: 401,
      endpointHost: 'api.example.test',
      requestId: 'req-9',
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('password')
    expect(serialized).not.toContain('api_key')
  })

  it('normalizes relative endpoint forms and drops out-of-range statuses', () => {
    const event: AgentEvent = {
      type: 'after_model',
      agentId: 'agent-1',
      runId: 'run-1',
      requestId: 'agent-1-request-1',
      round: 1,
      providerDiagnostics: { endpointHost: 'api.example.com/v1?key=x', httpStatus: 0 },
    }
    const result = observationFromEvent(event)
    expect(result.providerDiagnostics).toEqual({ endpointHost: 'api.example.com' })
  })
})
