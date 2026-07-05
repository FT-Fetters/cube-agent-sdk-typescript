/**
 * Reliable model wrapper: retries with backoff, per-attempt and total
 * timeouts, a fixed-window rate limit, a circuit breaker, and token/cost
 * budgets around any {@link Model}.
 *
 * Gates run before every attempt in a fixed order — circuit breaker, budget
 * reservation, rate limit — and gate rejections throw typed AgentError codes
 * without calling the wrapped model (a rate rejection releases the budget
 * reservation it just took). Only transient model failures are retried:
 * timeout/408/429/5xx and transport errors. Streaming calls apply gates and
 * retries to stream startup only; after the first event, events are
 * forwarded as-is with no retry.
 *
 * {@link ReliabilityEvent} carries safe fields only — never prompts,
 * messages, tool arguments, or raw provider error text — and `onEvent`
 * exceptions are swallowed so observation cannot alter model behavior.
 */

import type {
  Message,
  Model,
  ModelCallOptions,
  ModelRequest,
  ModelResponse,
  StreamEvent,
  StreamModel,
  TokenCounter,
  TokenUsage,
} from './types.js'
import { approxTokenCounter, isStreamModel } from './types.js'
import type { ErrorCategory, ModelErrorSubcategory } from './errors.js'
import { AgentError, isAbortError } from './errors.js'
import { capabilitiesOf, capabilityMetadataOf } from './capabilities.js'

/** Which model entrypoint produced a reliability event. */
export type ReliabilityOperation = 'generate' | 'stream'

/** Lifecycle event types emitted by the reliable model wrapper. */
export type ReliabilityEventType =
  | 'attempt_start'
  | 'attempt_failure'
  | 'retry_scheduled'
  | 'final_failure'
  | 'success'
  | 'budget_rejected'
  | 'rate_rejected'
  | 'circuit_rejected'

/**
 * Safe observability payload emitted by the reliable model wrapper.
 * Intentionally limited to correlation-free counters and categories.
 */
export interface ReliabilityEvent {
  type: ReliabilityEventType
  operation: ReliabilityOperation
  /** One-based attempt number the event refers to. */
  attempt: number
  /** Backoff delay before the next attempt; set on retry_scheduled. */
  delayMs?: number
  errorCategory?: ErrorCategory
  modelErrorSubcategory?: ModelErrorSubcategory
}

/** Configuration for {@link createReliableModel}. */
export interface ReliableModelOptions {
  /** Total attempts including the first; default 3, minimum 1. */
  maxAttempts?: number
  /**
   * Delay in milliseconds before the retry following failed attempt n
   * (1-based). Default: exponential 500*2^(n-1) capped at 8000.
   */
  backoff?: (attempt: number) => number
  /** Bounds each generate attempt and each stream startup. */
  perAttemptTimeoutMs?: number
  /** Bounds the whole operation, including retries and backoff. */
  totalTimeoutMs?: number
  /** Local fixed-window rate limit; excess calls fail with "reliable_rate_limited". */
  rateLimit?: { limit: number; intervalMs: number }
  /**
   * Opens after failureThreshold consecutive final failures and rejects with
   * "reliable_circuit_open" until resetMs elapses (then half-opens).
   */
  circuitBreaker?: { failureThreshold: number; resetMs: number }
  /** Cumulative token cap across all calls through this wrapper. */
  tokenBudget?: number
  /** Cumulative cost cap; prices are per 1,000 tokens. */
  costBudget?: { maxCost: number; inputPricePer1K: number; outputPricePer1K: number }
  /** Estimates request tokens before an attempt; default {@link approxTokenCounter}. */
  tokenCounter?: TokenCounter
  /** Best-effort safe event callback; exceptions are swallowed. */
  onEvent?: (event: ReliabilityEvent) => void
}

/**
 * Wraps a model with retry/backoff, timeouts, rate limiting, a circuit
 * breaker, and budget controls. The result implements {@link StreamModel}
 * iff `model` does; declared capabilities are forwarded (minus "streaming"
 * when the wrapped model cannot stream).
 */
export function createReliableModel(model: Model, options: ReliableModelOptions): Model {
  const runtime = new ReliableModelRuntime(model, options)
  const streaming = isStreamModel(model)
  const wrapped: Model = streaming
    ? ({
        generate: (request: ModelRequest, callOptions?: ModelCallOptions) => runtime.generate(request, callOptions),
        stream: (request: ModelRequest, callOptions?: ModelCallOptions) => runtime.stream(request, callOptions),
      } satisfies StreamModel as Model)
    : { generate: (request, callOptions) => runtime.generate(request, callOptions) }
  const declared = capabilitiesOf(model)
  if (declared === undefined) return wrapped
  const forwarded = [...declared].filter(capability => streaming || capability !== 'streaming')
  const metadata = capabilityMetadataOf(model)
  return Object.assign(wrapped, {
    capabilities: () => forwarded,
    ...(metadata !== undefined ? { capabilityMetadata: () => ({ ...metadata }) } : {}),
  })
}

interface BudgetReservation {
  reconcile(usage: TokenUsage | undefined): void
  release(): void
}

type ReserveOutcome = { reservation: BudgetReservation } | { rejected: 'token' | 'cost' }

interface StreamStartup {
  iterator: AsyncIterator<StreamEvent>
  first: IteratorResult<StreamEvent>
  controller: AbortController
  detachAbort: () => void
}

const noopReservation: BudgetReservation = {
  reconcile: () => undefined,
  release: () => undefined,
}

class ReliableModelRuntime {
  private readonly model: Model
  private readonly maxAttempts: number
  private readonly backoff: (attempt: number) => number
  private readonly perAttemptTimeoutMs: number
  private readonly totalTimeoutMs: number
  private readonly rateLimit: { limit: number; intervalMs: number } | undefined
  private readonly circuitBreaker: { failureThreshold: number; resetMs: number } | undefined
  private readonly tokenBudget: number
  private readonly costBudget: { maxCost: number; inputPricePer1K: number; outputPricePer1K: number } | undefined
  private readonly tokenCounter: TokenCounter
  private readonly onEvent: ((event: ReliabilityEvent) => void) | undefined

  private rateWindowStart = -1
  private rateWindowRequests = 0
  private circuitFailures = 0
  private circuitOpenedUntil = -1
  private usedTokens = 0
  private usedCost = 0

  constructor(model: Model, options: ReliableModelOptions) {
    this.model = model
    const maxAttempts = options.maxAttempts ?? 3
    this.maxAttempts = Number.isFinite(maxAttempts) && maxAttempts >= 1 ? Math.floor(maxAttempts) : 1
    this.backoff = options.backoff ?? defaultReliableBackoff
    this.perAttemptTimeoutMs =
      options.perAttemptTimeoutMs !== undefined && options.perAttemptTimeoutMs > 0 ? options.perAttemptTimeoutMs : 0
    this.totalTimeoutMs = options.totalTimeoutMs !== undefined && options.totalTimeoutMs > 0 ? options.totalTimeoutMs : 0
    this.rateLimit =
      options.rateLimit !== undefined && options.rateLimit.limit >= 1 && options.rateLimit.intervalMs > 0
        ? { limit: options.rateLimit.limit, intervalMs: options.rateLimit.intervalMs }
        : undefined
    this.circuitBreaker =
      options.circuitBreaker !== undefined &&
      options.circuitBreaker.failureThreshold >= 1 &&
      options.circuitBreaker.resetMs > 0
        ? { failureThreshold: options.circuitBreaker.failureThreshold, resetMs: options.circuitBreaker.resetMs }
        : undefined
    this.tokenBudget = options.tokenBudget !== undefined && options.tokenBudget >= 1 ? options.tokenBudget : 0
    this.costBudget =
      options.costBudget !== undefined && options.costBudget.maxCost > 0
        ? {
            maxCost: options.costBudget.maxCost,
            inputPricePer1K: Math.max(0, options.costBudget.inputPricePer1K),
            outputPricePer1K: Math.max(0, options.costBudget.outputPricePer1K),
          }
        : undefined
    this.tokenCounter = options.tokenCounter ?? approxTokenCounter
    this.onEvent = options.onEvent
  }

  async generate(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse> {
    const signal = options?.signal
    const estimatedTokens = this.estimateInputTokens(request)
    const deadline = this.totalTimeoutMs > 0 ? Date.now() + this.totalTimeoutMs : undefined

    for (let attempt = 1; ; attempt++) {
      this.throwIfAborted(signal, 'generate', attempt)
      this.throwIfPastDeadline(deadline, 'generate', attempt)
      const reservation = this.beginAttempt('generate', attempt, estimatedTokens)

      let response: ModelResponse
      try {
        response = await this.runGenerateAttempt(request, signal, deadline)
      } catch (error) {
        await this.handleAttemptFailure('generate', attempt, error, signal, deadline)
        continue
      }

      reservation.reconcile(response.usage)
      this.recordCircuitSuccess()
      this.emit({ type: 'success', operation: 'generate', attempt })
      return response
    }
  }

  stream(request: ModelRequest, options?: ModelCallOptions): AsyncIterable<StreamEvent> {
    return this.runStream(request, options)
  }

  private async *runStream(
    request: ModelRequest,
    options?: ModelCallOptions,
  ): AsyncGenerator<StreamEvent, void, undefined> {
    const signal = options?.signal
    const estimatedTokens = this.estimateInputTokens(request)
    const deadline = this.totalTimeoutMs > 0 ? Date.now() + this.totalTimeoutMs : undefined

    for (let attempt = 1; ; attempt++) {
      this.throwIfAborted(signal, 'stream', attempt)
      this.throwIfPastDeadline(deadline, 'stream', attempt)
      const reservation = this.beginAttempt('stream', attempt, estimatedTokens)

      let startup: StreamStartup
      try {
        startup = await this.startStreamAttempt(request, signal, deadline)
      } catch (error) {
        await this.handleAttemptFailure('stream', attempt, error, signal, deadline)
        continue
      }

      this.recordCircuitSuccess()
      this.emit({ type: 'success', operation: 'stream', attempt })
      const { iterator, first, controller, detachAbort } = startup
      try {
        let result = first
        while (!result.done) {
          const event = result.value
          if (event.type === 'done') reservation.reconcile(event.usage)
          yield event
          result = await iterator.next()
        }
        return
      } finally {
        detachAbort()
        controller.abort()
        closeIterator(iterator)
      }
    }
  }

  private async runGenerateAttempt(
    request: ModelRequest,
    signal: AbortSignal | undefined,
    deadline: number | undefined,
  ): Promise<ModelResponse> {
    const budgetMs = this.attemptBudgetMs(deadline)
    if (budgetMs === undefined) {
      return signal !== undefined ? this.model.generate(request, { signal }) : this.model.generate(request)
    }
    const controller = new AbortController()
    const forwardAbort = (): void => controller.abort(signal?.reason)
    signal?.addEventListener('abort', forwardAbort, { once: true })
    try {
      const pending = Promise.resolve(this.model.generate(request, { signal: controller.signal }))
      return await new Promise<ModelResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          controller.abort()
          reject(this.attemptTimeoutError('generate', budgetMs))
        }, budgetMs)
        pending.then(
          value => {
            clearTimeout(timer)
            resolve(value)
          },
          error => {
            clearTimeout(timer)
            reject(error)
          },
        )
      })
    } finally {
      signal?.removeEventListener('abort', forwardAbort)
    }
  }

  private async startStreamAttempt(
    request: ModelRequest,
    signal: AbortSignal | undefined,
    deadline: number | undefined,
  ): Promise<StreamStartup> {
    const controller = new AbortController()
    const forwardAbort = (): void => controller.abort(signal?.reason)
    signal?.addEventListener('abort', forwardAbort, { once: true })
    const detachAbort = (): void => signal?.removeEventListener('abort', forwardAbort)

    let iterator: AsyncIterator<StreamEvent> | undefined
    try {
      const budgetMs = this.attemptBudgetMs(deadline)
      const streamModel = this.model as StreamModel
      iterator = streamModel.stream(request, { signal: controller.signal })[Symbol.asyncIterator]()
      const firstPending = iterator.next()
      let first: IteratorResult<StreamEvent>
      if (budgetMs === undefined) {
        first = await firstPending
      } else {
        first = await new Promise<IteratorResult<StreamEvent>>((resolve, reject) => {
          const timer = setTimeout(() => {
            controller.abort()
            reject(this.attemptTimeoutError('stream', budgetMs))
          }, budgetMs)
          firstPending.then(
            value => {
              clearTimeout(timer)
              resolve(value)
            },
            error => {
              clearTimeout(timer)
              reject(error)
            },
          )
        })
      }
      return { iterator, first, controller, detachAbort }
    } catch (error) {
      detachAbort()
      controller.abort()
      closeIterator(iterator)
      throw error
    }
  }

  private async handleAttemptFailure(
    operation: ReliabilityOperation,
    attempt: number,
    error: unknown,
    signal: AbortSignal | undefined,
    deadline: number | undefined,
  ): Promise<void> {
    const retryable = attempt < this.maxAttempts && this.shouldRetry(error, signal)
    this.emitFailure(operation, 'attempt_failure', attempt, error)
    if (!retryable) {
      this.recordCircuitFailureFor(error, signal)
      this.emitFailure(operation, 'final_failure', attempt, error)
      throw error
    }
    const delayMs = Math.max(0, this.backoff(attempt))
    this.emit({ type: 'retry_scheduled', operation, attempt, delayMs })
    try {
      await this.sleep(delayMs, signal, deadline, operation)
    } catch (sleepError) {
      this.emitFailure(operation, 'final_failure', attempt, sleepError)
      throw sleepError
    }
  }

  private beginAttempt(operation: ReliabilityOperation, attempt: number, estimatedTokens: number): BudgetReservation {
    if (this.circuitIsOpen()) {
      this.emit({ type: 'circuit_rejected', operation, attempt })
      throw new AgentError('model', 'reliable_circuit_open', 'reliable model circuit open', { operation })
    }
    const reserved = this.reserveBudget(estimatedTokens)
    if ('rejected' in reserved) {
      this.emit({ type: 'budget_rejected', operation, attempt })
      throw new AgentError('model', 'reliable_budget_exceeded', `reliable model ${reserved.rejected} budget exceeded`, {
        operation,
      })
    }
    if (!this.allowRate()) {
      reserved.reservation.release()
      this.emit({ type: 'rate_rejected', operation, attempt })
      throw new AgentError('model', 'reliable_rate_limited', 'reliable model rate limited', { operation })
    }
    this.emit({ type: 'attempt_start', operation, attempt })
    return reserved.reservation
  }

  private shouldRetry(error: unknown, signal: AbortSignal | undefined): boolean {
    if (signal?.aborted === true || isAbortError(error)) return false
    return isRetryableClass(error)
  }

  private recordCircuitFailureFor(error: unknown, signal: AbortSignal | undefined): void {
    if (this.circuitBreaker === undefined) return
    if (signal?.aborted === true || isAbortError(error)) return
    if (!isRetryableClass(error)) return
    this.circuitFailures++
    if (this.circuitFailures >= this.circuitBreaker.failureThreshold) {
      this.circuitOpenedUntil = Date.now() + this.circuitBreaker.resetMs
    }
  }

  private recordCircuitSuccess(): void {
    if (this.circuitBreaker === undefined) return
    this.circuitFailures = 0
    this.circuitOpenedUntil = -1
  }

  private circuitIsOpen(): boolean {
    if (this.circuitBreaker === undefined || this.circuitOpenedUntil < 0) return false
    if (Date.now() < this.circuitOpenedUntil) return true
    this.circuitOpenedUntil = -1
    this.circuitFailures = 0
    return false
  }

  private allowRate(): boolean {
    if (this.rateLimit === undefined) return true
    const now = Date.now()
    if (this.rateWindowStart < 0 || now - this.rateWindowStart >= this.rateLimit.intervalMs) {
      this.rateWindowStart = now
      this.rateWindowRequests = 0
    }
    if (this.rateWindowRequests >= this.rateLimit.limit) return false
    this.rateWindowRequests++
    return true
  }

  private reserveBudget(estimatedTokens: number): ReserveOutcome {
    const tokens = Math.max(0, estimatedTokens)
    const inputPrice = this.costBudget?.inputPricePer1K ?? 0
    const estimatedCost = tokens > 0 && inputPrice > 0 ? (tokens * inputPrice) / 1000 : 0
    const active = this.tokenBudget > 0 || this.costBudget !== undefined
    if (!active) return { reservation: noopReservation }
    if (this.tokenBudget > 0 && this.usedTokens + tokens > this.tokenBudget) return { rejected: 'token' }
    if (this.costBudget !== undefined && this.usedCost + estimatedCost > this.costBudget.maxCost + 1e-9) {
      return { rejected: 'cost' }
    }
    this.usedTokens += tokens
    this.usedCost += estimatedCost
    let settled = false
    return {
      reservation: {
        release: () => {
          if (settled) return
          settled = true
          this.usedTokens = Math.max(0, this.usedTokens - tokens)
          this.usedCost = Math.max(0, this.usedCost - estimatedCost)
        },
        reconcile: usage => {
          if (settled) return
          settled = true
          const actualTokens = usage !== undefined ? usageTokens(usage) : 0
          const finalTokens = actualTokens === 0 ? tokens : actualTokens
          const actualCost = usage !== undefined ? this.usageCost(usage) : 0
          const finalCost = actualCost === 0 ? estimatedCost : actualCost
          this.usedTokens = Math.max(0, this.usedTokens + finalTokens - tokens)
          this.usedCost = Math.max(0, this.usedCost + finalCost - estimatedCost)
        },
      },
    }
  }

  private usageCost(usage: TokenUsage): number {
    if (this.costBudget === undefined) return 0
    const input = Math.max(0, usage.inputTokens)
    const output = Math.max(0, usage.outputTokens)
    if (input > 0 || output > 0) {
      return (input * this.costBudget.inputPricePer1K + output * this.costBudget.outputPricePer1K) / 1000
    }
    if (usage.totalTokens <= 0) return 0
    return (usage.totalTokens * Math.max(this.costBudget.inputPricePer1K, this.costBudget.outputPricePer1K)) / 1000
  }

  private estimateInputTokens(request: ModelRequest): number {
    let total = 0
    if (request.systemPrompt !== '') {
      total += this.countTokens({ role: 'system', content: request.systemPrompt })
    }
    for (const message of request.messages) total += this.countTokens(message)
    return total
  }

  private countTokens(message: Message): number {
    try {
      const count = this.tokenCounter(message)
      return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
    } catch {
      return 0
    }
  }

  private attemptBudgetMs(deadline: number | undefined): number | undefined {
    const perAttempt = this.perAttemptTimeoutMs > 0 ? this.perAttemptTimeoutMs : undefined
    if (deadline === undefined) return perAttempt
    const remaining = Math.max(1, deadline - Date.now())
    return perAttempt === undefined ? remaining : Math.min(perAttempt, remaining)
  }

  private sleep(
    delayMs: number,
    signal: AbortSignal | undefined,
    deadline: number | undefined,
    operation: ReliabilityOperation,
  ): Promise<void> {
    let ms = delayMs
    if (deadline !== undefined) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return Promise.reject(this.totalTimeoutError(operation))
      ms = Math.min(ms, remaining)
    }
    if (ms <= 0) return Promise.resolve()
    if (signal?.aborted === true) return Promise.reject(this.abortedError(operation))
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer)
        reject(this.abortedError(operation))
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private throwIfAborted(signal: AbortSignal | undefined, operation: ReliabilityOperation, attempt: number): void {
    if (signal?.aborted !== true) return
    const error = this.abortedError(operation)
    this.emitFailure(operation, 'final_failure', attempt, error)
    throw error
  }

  private throwIfPastDeadline(deadline: number | undefined, operation: ReliabilityOperation, attempt: number): void {
    if (deadline === undefined || Date.now() < deadline) return
    const error = this.totalTimeoutError(operation)
    this.emitFailure(operation, 'final_failure', attempt, error)
    throw error
  }

  private abortedError(operation: ReliabilityOperation): AgentError {
    return new AgentError('model', 'aborted', `model ${operation} aborted`, { operation })
  }

  private totalTimeoutError(operation: ReliabilityOperation): AgentError {
    return new AgentError('model', 'model_error', `model ${operation} timed out after ${this.totalTimeoutMs}ms`, {
      operation,
      modelErrorSubcategory: 'timeout',
    })
  }

  private attemptTimeoutError(operation: ReliabilityOperation, budgetMs: number): AgentError {
    return new AgentError('model', 'model_error', `model ${operation} attempt timed out after ${budgetMs}ms`, {
      operation,
      modelErrorSubcategory: 'timeout',
    })
  }

  private emitFailure(
    operation: ReliabilityOperation,
    type: Extract<ReliabilityEventType, 'attempt_failure' | 'final_failure'>,
    attempt: number,
    error: unknown,
  ): void {
    const agentError = AgentError.from(error)
    this.emit({
      type,
      operation,
      attempt,
      ...(agentError !== undefined ? { errorCategory: agentError.category } : {}),
      modelErrorSubcategory: failureSubcategory(error),
    })
  }

  private emit(event: ReliabilityEvent): void {
    if (this.onEvent === undefined) return
    try {
      this.onEvent(event)
    } catch {
      // Observation is best-effort and must never alter model behavior.
    }
  }
}

function isRetryableClass(error: unknown): boolean {
  const agentError = AgentError.from(error)
  if (agentError === undefined) return error instanceof Error && error.name === 'TimeoutError'
  if (agentError.category !== 'model') return false
  const status = agentError.providerDiagnostics?.httpStatus
  if (status !== undefined) {
    if (status === 408 || status === 429) return true
    if (status >= 500 && status <= 599) return true
    if (status >= 400 && status <= 499) return false
  }
  switch (agentError.modelErrorSubcategory) {
    case 'timeout':
    case 'rate_limited':
    case 'server_error':
    case 'transport_error':
      return true
    default:
      return false
  }
}

function failureSubcategory(error: unknown): ModelErrorSubcategory {
  const agentError = AgentError.from(error)
  const status = agentError?.providerDiagnostics?.httpStatus
  if (status === 408) return 'timeout'
  if (status === 429) return 'rate_limited'
  if (status !== undefined && status >= 500 && status <= 599) return 'server_error'
  if (agentError?.modelErrorSubcategory !== undefined) return agentError.modelErrorSubcategory
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout'
  return 'unknown'
}

function usageTokens(usage: TokenUsage): number {
  if (usage.totalTokens > 0) return usage.totalTokens
  const input = usage.inputTokens > 0 ? usage.inputTokens : 0
  const output = usage.outputTokens > 0 ? usage.outputTokens : 0
  return input + output
}

function defaultReliableBackoff(attempt: number): number {
  const step = Math.max(1, Math.floor(attempt))
  return Math.min(500 * 2 ** (step - 1), 8000)
}

function closeIterator(iterator: AsyncIterator<StreamEvent> | undefined): void {
  if (iterator === undefined || typeof iterator.return !== 'function') return
  try {
    void Promise.resolve(iterator.return()).catch(() => undefined)
  } catch {
    // Best-effort release of the underlying provider stream.
  }
}
