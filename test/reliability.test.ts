import { afterEach, describe, expect, it, vi } from 'vitest'

import { AgentError } from '../src/errors.js'
import { capabilitiesOf, capabilityMetadataOf } from '../src/capabilities.js'
import { isStreamModel } from '../src/types.js'
import type {
  Model,
  ModelRequest,
  ModelResponse,
  StreamEvent,
  StreamModel,
  TokenUsage,
} from '../src/types.js'
import { createReliableModel } from '../src/reliability.js'
import type { ReliabilityEvent } from '../src/reliability.js'

function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

function makeRequest(content = 'hello world'): ModelRequest {
  return { agentId: 'agent-test', systemPrompt: '', messages: [{ role: 'user', content }] }
}

function assistantResponse(content = 'ok', usage?: TokenUsage): ModelResponse {
  return { message: { role: 'assistant', content }, ...(usage !== undefined ? { usage } : {}) }
}

function serverError(): AgentError {
  return new AgentError('model', 'model_error', 'model call failed (status 500)', {
    modelErrorSubcategory: 'server_error',
    providerDiagnostics: { httpStatus: 500 },
  })
}

function authError(): AgentError {
  return new AgentError('model', 'model_error', 'model call failed (status 401)', {
    modelErrorSubcategory: 'auth',
    providerDiagnostics: { httpStatus: 401 },
  })
}

function countingModel(
  failures: number,
  options?: { error?: () => unknown; usage?: TokenUsage },
): { model: Model; calls: () => number } {
  let calls = 0
  const model: Model = {
    async generate() {
      calls++
      if (calls <= failures) throw (options?.error ?? serverError)()
      return assistantResponse('ok', options?.usage)
    },
  }
  return { model, calls: () => calls }
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

async function expectNoRetry(error: unknown): Promise<void> {
  let calls = 0
  const model: Model = {
    async generate() {
      calls++
      throw error
    },
  }
  const reliable = createReliableModel(model, {})
  await expect(reliable.generate(makeRequest())).rejects.toBe(error)
  expect(calls).toBe(1)
}

async function expectRetries(error: unknown): Promise<void> {
  let calls = 0
  const model: Model = {
    async generate() {
      calls++
      if (calls === 1) throw error
      return assistantResponse()
    },
  }
  const reliable = createReliableModel(model, { backoff: () => 0 })
  await expect(reliable.generate(makeRequest())).resolves.toBeDefined()
  expect(calls).toBe(2)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createReliableModel generate', () => {
  it('returns the wrapped model response and emits attempt_start then success', async () => {
    const seen: ModelRequest[] = []
    const model: Model = {
      async generate(request) {
        seen.push(request)
        return assistantResponse('hello')
      },
    }
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, { onEvent: event => events.push(event) })
    const request = makeRequest()
    const response = await reliable.generate(request)
    expect(response.message.content).toBe('hello')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toEqual(request)
    expect(events.map(event => event.type)).toEqual(['attempt_start', 'success'])
    expect(events.every(event => event.operation === 'generate' && event.attempt === 1)).toBe(true)
  })

  it('retries retryable failures with default exponential backoff', async () => {
    useFakeClock()
    const { model, calls } = countingModel(2)
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, { onEvent: event => events.push(event) })
    const promise = reliable.generate(makeRequest())
    let settled = false
    promise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    await vi.advanceTimersByTimeAsync(499)
    await settle()
    expect(settled).toBe(false)
    expect(calls()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await settle()
    expect(calls()).toBe(2)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(999)
    await settle()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(promise).resolves.toBeDefined()
    expect(calls()).toBe(3)
    expect(events.map(event => event.type)).toEqual([
      'attempt_start',
      'attempt_failure',
      'retry_scheduled',
      'attempt_start',
      'attempt_failure',
      'retry_scheduled',
      'attempt_start',
      'success',
    ])
    expect(events.filter(event => event.type === 'retry_scheduled').map(event => event.delayMs)).toEqual([500, 1000])
    const failure = events.find(event => event.type === 'attempt_failure')
    expect(failure?.errorCategory).toBe('model')
    expect(failure?.modelErrorSubcategory).toBe('server_error')
  })

  it('caps the default backoff at 8000ms and stops after maxAttempts', async () => {
    useFakeClock()
    const { model, calls } = countingModel(Infinity)
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, { maxAttempts: 6, onEvent: event => events.push(event) })
    const promise = reliable.generate(makeRequest())
    const assertion = expect(promise).rejects.toMatchObject({ code: 'model_error' })
    await vi.advanceTimersByTimeAsync(60_000)
    await assertion
    expect(calls()).toBe(6)
    expect(events.filter(event => event.type === 'retry_scheduled').map(event => event.delayMs)).toEqual([
      500, 1000, 2000, 4000, 8000,
    ])
    expect(events.at(-1)?.type).toBe('final_failure')
  })

  it('stops after the default maxAttempts of 3 when failures persist', async () => {
    useFakeClock()
    const { model, calls } = countingModel(Infinity)
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, { onEvent: event => events.push(event) })
    const promise = reliable.generate(makeRequest())
    const assertion = expect(promise).rejects.toMatchObject({ code: 'model_error' })
    // Advance far past any plausible backoff schedule: a 4th attempt would
    // fire within this window if the default cap ever drifted above 3.
    await vi.advanceTimersByTimeAsync(60_000)
    await assertion
    expect(calls()).toBe(3)
    expect(events.filter(event => event.type === 'retry_scheduled').map(event => event.delayMs)).toEqual([500, 1000])
    expect(events.at(-1)?.type).toBe('final_failure')
  })

  it('uses a custom backoff function and clamps negative delays to zero', async () => {
    const delays: number[] = []
    const { model, calls } = countingModel(2)
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, {
      backoff: attempt => {
        delays.push(attempt)
        return -100
      },
      onEvent: event => events.push(event),
    })
    await expect(reliable.generate(makeRequest())).resolves.toBeDefined()
    expect(calls()).toBe(3)
    expect(delays).toEqual([1, 2])
    expect(events.filter(event => event.type === 'retry_scheduled').map(event => event.delayMs)).toEqual([0, 0])
  })

  it('retries timeout, rate_limited, server_error, and transport_error subcategories', async () => {
    for (const subcategory of ['timeout', 'rate_limited', 'server_error', 'transport_error'] as const) {
      await expectRetries(new AgentError('model', 'model_error', `model failed (${subcategory})`, { modelErrorSubcategory: subcategory }))
    }
  })

  it('retries 408, 429, and 5xx provider statuses even without a subcategory', async () => {
    for (const status of [408, 429, 500, 503, 599]) {
      await expectRetries(new AgentError('model', 'model_error', `model failed (status ${status})`, { providerDiagnostics: { httpStatus: status } }))
    }
  })

  it('never retries auth, bad_request, or decode_error failures', async () => {
    for (const subcategory of ['auth', 'bad_request', 'decode_error'] as const) {
      await expectNoRetry(new AgentError('model', 'model_error', `model failed (${subcategory})`, { modelErrorSubcategory: subcategory }))
    }
  })

  it('never retries non-5xx 4xx statuses, non-model categories, or unclassified errors', async () => {
    await expectNoRetry(new AgentError('model', 'model_error', 'model failed (status 404)', { providerDiagnostics: { httpStatus: 404 } }))
    await expectNoRetry(new AgentError('tool', 'tool_execution', 'tool failed'))
    await expectNoRetry(new AgentError('schema', 'tool_validation', 'invalid argument'))
    await expectNoRetry(new Error('boom'))
  })

  it('rejects with code aborted before calling the model when the signal is already aborted', async () => {
    const { model, calls } = countingModel(0)
    const controller = new AbortController()
    controller.abort()
    const reliable = createReliableModel(model, {})
    await expect(reliable.generate(makeRequest(), { signal: controller.signal })).rejects.toMatchObject({
      code: 'aborted',
    })
    expect(calls()).toBe(0)
  })

  it('does not retry when the caller aborts mid-attempt', async () => {
    const controller = new AbortController()
    let calls = 0
    const model: Model = {
      generate: (_request, options) => {
        calls++
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          })
        })
      },
    }
    const reliable = createReliableModel(model, {})
    const promise = reliable.generate(makeRequest(), { signal: controller.signal })
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await assertion
    expect(calls).toBe(1)
  })

  it('rejects with code aborted when the caller aborts during backoff', async () => {
    useFakeClock()
    const { model, calls } = countingModel(Infinity)
    const controller = new AbortController()
    const reliable = createReliableModel(model, {})
    const promise = reliable.generate(makeRequest(), { signal: controller.signal })
    const assertion = expect(promise).rejects.toMatchObject({ code: 'aborted' })
    await vi.advanceTimersByTimeAsync(0)
    await settle()
    expect(calls()).toBe(1)
    controller.abort()
    await assertion
    expect(calls()).toBe(1)
  })
})

describe('createReliableModel timeouts', () => {
  it('times out a hung attempt, retries, and succeeds', async () => {
    useFakeClock()
    let calls = 0
    const model: Model = {
      generate: (_request, options) => {
        calls++
        if (calls === 1) {
          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
              once: true,
            })
          })
        }
        return Promise.resolve(assistantResponse())
      },
    }
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, { perAttemptTimeoutMs: 1000, onEvent: event => events.push(event) })
    const promise = reliable.generate(makeRequest())
    await vi.advanceTimersByTimeAsync(1000)
    await vi.advanceTimersByTimeAsync(500)
    await expect(promise).resolves.toBeDefined()
    expect(calls).toBe(2)
    const failure = events.find(event => event.type === 'attempt_failure')
    expect(failure?.modelErrorSubcategory).toBe('timeout')
  })

  it('rejects with a timeout-classified error when maxAttempts is 1', async () => {
    useFakeClock()
    const model: Model = {
      generate: () => new Promise(() => undefined),
    }
    const reliable = createReliableModel(model, { perAttemptTimeoutMs: 1000, maxAttempts: 1 })
    const promise = reliable.generate(makeRequest())
    const assertion = expect(promise).rejects.toMatchObject({
      code: 'model_error',
      modelErrorSubcategory: 'timeout',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await assertion
  })

  it('bounds retries and backoff with totalTimeoutMs', async () => {
    useFakeClock()
    const { model, calls } = countingModel(Infinity)
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, { totalTimeoutMs: 1200, onEvent: event => events.push(event) })
    const promise = reliable.generate(makeRequest())
    const assertion = expect(promise).rejects.toMatchObject({
      code: 'model_error',
      modelErrorSubcategory: 'timeout',
    })
    await vi.advanceTimersByTimeAsync(5000)
    await assertion
    expect(calls()).toBe(2)
    expect(events.at(-1)?.type).toBe('final_failure')
  })
})

describe('createReliableModel rate limit', () => {
  it('rejects calls beyond the fixed window and allows again after the interval', async () => {
    useFakeClock()
    const { model, calls } = countingModel(0)
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, {
      rateLimit: { limit: 2, intervalMs: 1000 },
      onEvent: event => events.push(event),
    })
    await expect(reliable.generate(makeRequest())).resolves.toBeDefined()
    await expect(reliable.generate(makeRequest())).resolves.toBeDefined()
    await expect(reliable.generate(makeRequest())).rejects.toMatchObject({ code: 'reliable_rate_limited' })
    expect(calls()).toBe(2)
    expect(events.some(event => event.type === 'rate_rejected')).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(reliable.generate(makeRequest())).resolves.toBeDefined()
    expect(calls()).toBe(3)
  })

  it('releases the budget reservation when the rate limit rejects', async () => {
    useFakeClock()
    const { model, calls } = countingModel(0)
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, {
      tokenBudget: 30,
      tokenCounter: () => 10,
      rateLimit: { limit: 2, intervalMs: 1000 },
      onEvent: event => events.push(event),
    })
    await expect(reliable.generate(makeRequest())).resolves.toBeDefined()
    await expect(reliable.generate(makeRequest())).resolves.toBeDefined()
    await expect(reliable.generate(makeRequest())).rejects.toMatchObject({ code: 'reliable_rate_limited' })
    await vi.advanceTimersByTimeAsync(1000)
    // Only succeeds if the rate-rejected call released its 10-token reservation.
    await expect(reliable.generate(makeRequest())).resolves.toBeDefined()
    expect(calls()).toBe(3)
    await expect(reliable.generate(makeRequest())).rejects.toMatchObject({ code: 'reliable_budget_exceeded' })
    expect(calls()).toBe(3)
    expect(events.some(event => event.type === 'budget_rejected')).toBe(true)
  })
})

describe('createReliableModel circuit breaker', () => {
  it('opens after consecutive failures and half-opens after resetMs', async () => {
    useFakeClock()
    const { model, calls } = countingModel(2)
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, {
      maxAttempts: 1,
      circuitBreaker: { failureThreshold: 2, resetMs: 5000 },
      onEvent: event => events.push(event),
    })
    await expect(reliable.generate(makeRequest())).rejects.toMatchObject({ code: 'model_error' })
    await expect(reliable.generate(makeRequest())).rejects.toMatchObject({ code: 'model_error' })
    await expect(reliable.generate(makeRequest())).rejects.toMatchObject({ code: 'reliable_circuit_open' })
    expect(calls()).toBe(2)
    expect(events.some(event => event.type === 'circuit_rejected')).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    await expect(reliable.generate(makeRequest())).resolves.toBeDefined()
    expect(calls()).toBe(3)
  })

  it('does not trip the circuit on non-retryable failures', async () => {
    let calls = 0
    const model: Model = {
      async generate() {
        calls++
        throw authError()
      },
    }
    const reliable = createReliableModel(model, { circuitBreaker: { failureThreshold: 1, resetMs: 60_000 } })
    await expect(reliable.generate(makeRequest())).rejects.toMatchObject({ code: 'model_error' })
    await expect(reliable.generate(makeRequest())).rejects.toMatchObject({ code: 'model_error' })
    expect(calls).toBe(2)
  })

  it('checks the circuit before the budget gate', async () => {
    const { model, calls } = countingModel(Infinity)
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, {
      maxAttempts: 1,
      circuitBreaker: { failureThreshold: 1, resetMs: 60_000 },
      tokenBudget: 15,
      tokenCounter: () => 10,
      onEvent: event => events.push(event),
    })
    await expect(reliable.generate(makeRequest())).rejects.toMatchObject({ code: 'model_error' })
    await expect(reliable.generate(makeRequest())).rejects.toMatchObject({ code: 'reliable_circuit_open' })
    expect(calls()).toBe(1)
    expect(events.filter(event => event.type === 'budget_rejected')).toHaveLength(0)
    expect(events.some(event => event.type === 'circuit_rejected')).toBe(true)
  })
})

describe('createReliableModel budgets', () => {
  it('rejects before the model call when the token estimate exceeds the budget', async () => {
    const { model, calls } = countingModel(0)
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, {
      tokenBudget: 40,
      tokenCounter: () => 50,
      onEvent: event => events.push(event),
    })
    const promise = reliable.generate(makeRequest())
    await expect(promise).rejects.toMatchObject({ code: 'reliable_budget_exceeded' })
    await expect(promise).rejects.toThrow(/token/)
    expect(calls()).toBe(0)
    expect(events.map(event => event.type)).toEqual(['budget_rejected'])
  })

  it('reconciles the token budget with reported usage', async () => {
    const { model, calls } = countingModel(0, { usage: { inputTokens: 60, outputTokens: 35, totalTokens: 95 } })
    const reliable = createReliableModel(model, { tokenBudget: 100, tokenCounter: () => 10 })
    await expect(reliable.generate(makeRequest())).resolves.toBeDefined()
    await expect(reliable.generate(makeRequest())).rejects.toMatchObject({ code: 'reliable_budget_exceeded' })
    expect(calls()).toBe(1)
  })

  it('enforces the cost budget with per-1K prices and usage reconciliation', async () => {
    let calls = 0
    const model: Model = {
      async generate() {
        calls++
        if (calls === 2) {
          return assistantResponse('ok', { inputTokens: 500, outputTokens: 500, totalTokens: 1000 })
        }
        return assistantResponse('ok')
      },
    }
    const reliable = createReliableModel(model, {
      costBudget: { maxCost: 2.5, inputPricePer1K: 1, outputPricePer1K: 2 },
      tokenCounter: () => 1000,
    })
    await expect(reliable.generate(makeRequest())).resolves.toBeDefined() // cost 1.0
    await expect(reliable.generate(makeRequest())).resolves.toBeDefined() // usage cost 1.5 -> 2.5 used
    const promise = reliable.generate(makeRequest())
    await expect(promise).rejects.toMatchObject({ code: 'reliable_budget_exceeded' })
    await expect(promise).rejects.toThrow(/cost/)
    expect(calls).toBe(2)
  })
})

describe('createReliableModel events', () => {
  it('swallows onEvent exceptions', async () => {
    const { model } = countingModel(0)
    const reliable = createReliableModel(model, {
      onEvent: () => {
        throw new Error('observer boom')
      },
    })
    await expect(reliable.generate(makeRequest())).resolves.toBeDefined()
  })

  it('emits only safe fields', async () => {
    const { model } = countingModel(1)
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, { backoff: () => 0, onEvent: event => events.push(event) })
    await reliable.generate(makeRequest())
    const allowed = new Set(['type', 'operation', 'attempt', 'delayMs', 'errorCategory', 'modelErrorSubcategory'])
    expect(events.length).toBeGreaterThan(0)
    for (const event of events) {
      for (const key of Object.keys(event)) expect(allowed.has(key)).toBe(true)
    }
  })
})

describe('createReliableModel streaming', () => {
  function streamModelOf(
    factory: (attempt: number) => AsyncGenerator<StreamEvent>,
  ): { model: StreamModel; streamCalls: () => number } {
    let streamCalls = 0
    const model: StreamModel = {
      async generate() {
        throw new Error('generate should not be called')
      },
      stream() {
        streamCalls++
        return factory(streamCalls)
      },
    }
    return { model, streamCalls: () => streamCalls }
  }

  it('implements StreamModel iff the wrapped model does', () => {
    const { model } = countingModel(0)
    expect(isStreamModel(createReliableModel(model, {}))).toBe(false)
    const { model: streamModel } = streamModelOf(async function* () {
      yield { type: 'done', message: { role: 'assistant', content: '' } }
    })
    expect(isStreamModel(createReliableModel(streamModel, {}))).toBe(true)
  })

  it('forwards declared capabilities and drops streaming for non-stream models', () => {
    const declaring: Model = {
      async generate() {
        return assistantResponse()
      },
      capabilities: () => ['streaming', 'tools'],
    } as Model
    expect(capabilitiesOf(createReliableModel(declaring, {}))).toEqual(new Set(['tools']))
    const silent: Model = {
      async generate() {
        return assistantResponse()
      },
    }
    expect(capabilitiesOf(createReliableModel(silent, {}))).toBeUndefined()
  })

  it('forwards capability metadata from declaring models only', () => {
    const declaring: Model = {
      async generate() {
        return assistantResponse()
      },
      capabilities: () => ['tools'],
      capabilityMetadata: () => ({ provider: 'custom', model: 'm-1' }),
    } as Model
    expect(capabilityMetadataOf(createReliableModel(declaring, {}))).toEqual({ provider: 'custom', model: 'm-1' })
    const silent: Model = {
      async generate() {
        return assistantResponse()
      },
    }
    const wrapped = createReliableModel(silent, {})
    expect(capabilitiesOf(wrapped)).toBeUndefined()
    expect(capabilityMetadataOf(wrapped)).toBeUndefined()
  })

  it('retries stream startup failures before the first event', async () => {
    useFakeClock()
    const { model, streamCalls } = streamModelOf(function (attempt) {
      if (attempt === 1) {
        return (async function* (): AsyncGenerator<StreamEvent> {
          throw serverError()
        })()
      }
      return (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: 'delta', delta: 'hi' }
        yield { type: 'done', message: { role: 'assistant', content: 'hi' } }
      })()
    })
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, { onEvent: event => events.push(event) }) as StreamModel
    const collected = collect(reliable.stream(makeRequest()))
    await vi.advanceTimersByTimeAsync(500)
    const streamEvents = await collected
    expect(streamEvents.map(event => event.type)).toEqual(['delta', 'done'])
    expect(streamCalls()).toBe(2)
    expect(events.map(event => event.type)).toEqual([
      'attempt_start',
      'attempt_failure',
      'retry_scheduled',
      'attempt_start',
      'success',
    ])
    expect(events.every(event => event.operation === 'stream')).toBe(true)
  })

  it('does not retry after the first event and forwards the failure', async () => {
    const { model, streamCalls } = streamModelOf(async function* () {
      yield { type: 'delta', delta: 'partial' }
      throw serverError()
    })
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, { onEvent: event => events.push(event) }) as StreamModel
    await expect(collect(reliable.stream(makeRequest()))).rejects.toMatchObject({ code: 'model_error' })
    expect(streamCalls()).toBe(1)
    expect(events.filter(event => event.type === 'retry_scheduled')).toHaveLength(0)
    expect(events.map(event => event.type)).toEqual(['attempt_start', 'success'])
  })

  it('rejects the stream with the final failure after exhausting attempts', async () => {
    useFakeClock()
    const { model, streamCalls } = streamModelOf(async function* (): AsyncGenerator<StreamEvent> {
      throw serverError()
    })
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, { maxAttempts: 2, onEvent: event => events.push(event) }) as StreamModel
    const collected = collect(reliable.stream(makeRequest()))
    const assertion = expect(collected).rejects.toMatchObject({ code: 'model_error' })
    await vi.advanceTimersByTimeAsync(500)
    await assertion
    expect(streamCalls()).toBe(2)
    expect(events.at(-1)?.type).toBe('final_failure')
  })

  it('applies the gates to stream startup', async () => {
    const { model, streamCalls } = streamModelOf(async function* () {
      yield { type: 'done', message: { role: 'assistant', content: '' } }
    })
    const events: ReliabilityEvent[] = []
    const reliable = createReliableModel(model, {
      rateLimit: { limit: 1, intervalMs: 60_000 },
      onEvent: event => events.push(event),
    }) as StreamModel
    await collect(reliable.stream(makeRequest()))
    await expect(collect(reliable.stream(makeRequest()))).rejects.toMatchObject({ code: 'reliable_rate_limited' })
    expect(streamCalls()).toBe(1)
    expect(events.some(event => event.type === 'rate_rejected' && event.operation === 'stream')).toBe(true)
  })

  it('rejects iteration with code aborted when the signal is already aborted', async () => {
    const { model, streamCalls } = streamModelOf(async function* () {
      yield { type: 'done', message: { role: 'assistant', content: '' } }
    })
    const reliable = createReliableModel(model, {}) as StreamModel
    const controller = new AbortController()
    controller.abort()
    await expect(collect(reliable.stream(makeRequest(), { signal: controller.signal }))).rejects.toMatchObject({
      code: 'aborted',
    })
    expect(streamCalls()).toBe(0)
  })

  it('reconciles the token budget from the done event usage', async () => {
    const { model } = streamModelOf(async function* () {
      yield { type: 'delta', delta: 'ok' }
      yield {
        type: 'done',
        message: { role: 'assistant', content: 'ok' },
        usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
      }
    })
    const reliable = createReliableModel(model, { tokenBudget: 14, tokenCounter: () => 10 }) as StreamModel
    await collect(reliable.stream(makeRequest()))
    // 4 tokens used after reconcile; a second 10-token stream fits exactly.
    await expect(collect(reliable.stream(makeRequest()))).resolves.toBeDefined()
  })

  it('times out stream startup with perAttemptTimeoutMs', async () => {
    useFakeClock()
    const { model } = streamModelOf(async function* (): AsyncGenerator<StreamEvent> {
      await new Promise(() => undefined)
    })
    const reliable = createReliableModel(model, { perAttemptTimeoutMs: 1000, maxAttempts: 1 }) as StreamModel
    const collected = collect(reliable.stream(makeRequest()))
    const assertion = expect(collected).rejects.toMatchObject({
      code: 'model_error',
      modelErrorSubcategory: 'timeout',
    })
    await vi.advanceTimersByTimeAsync(1000)
    await assertion
  })

  it('cancels the underlying stream when the consumer stops early', async () => {
    let innerFinally = false
    let innerSignal: AbortSignal | undefined
    const model: StreamModel = {
      async generate() {
        throw new Error('generate should not be called')
      },
      stream(_request, options) {
        innerSignal = options?.signal
        return (async function* (): AsyncGenerator<StreamEvent> {
          try {
            yield { type: 'delta', delta: 'a' }
            yield { type: 'delta', delta: 'b' }
            yield { type: 'done', message: { role: 'assistant', content: 'ab' } }
          } finally {
            innerFinally = true
          }
        })()
      },
    }
    const reliable = createReliableModel(model, {}) as StreamModel
    for await (const event of reliable.stream(makeRequest())) {
      void event
      break
    }
    expect(innerSignal?.aborted).toBe(true)
    await settle()
    expect(innerFinally).toBe(true)
  })
})
