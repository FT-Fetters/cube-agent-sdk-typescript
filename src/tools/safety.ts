/**
 * Tool execution guardrails.
 *
 * Enforces per-tool safety declarations ({@link ToolSafety}) around a single
 * execution: wall-clock timeout, per-agent concurrency limits, and result
 * content size. Also derives non-sensitive audit metadata whose hashes are
 * byte-compatible with the Go SDK.
 */

import type { ToolCall, ToolResult } from '../types.js'
import type { Tool, ToolExecutionContext, ToolScope } from './tool.js'
import type { ToolSafetyMetadata } from '../observability/events.js'
import { AgentError } from '../errors.js'
import { hashFields, sha256Hex } from '../internal/hash.js'

const SAFETY_HASH_DOMAIN = 'cube-agent-sdk-tool-safety-v1'

/**
 * Per-agent concurrency accounting shared by every tool call of one agent.
 * Slots are keyed by tool name; acquisition never queues.
 */
export interface ToolLimiter {
  /**
   * Takes a slot when fewer than `maxConcurrency` executions of `toolName`
   * are active. Returns false when the limit is reached (callers fail
   * immediately; there is no queue).
   */
  tryAcquire(toolName: string, maxConcurrency: number): boolean
  /** Returns a slot taken by {@link tryAcquire}. */
  release(toolName: string): void
  /** Number of currently held slots for `toolName`. */
  activeCount(toolName: string): number
}

/** Creates the per-agent, per-tool-name concurrency counter used by Agent. */
export function createToolLimiter(): ToolLimiter {
  const active = new Map<string, number>()
  return {
    tryAcquire(toolName, maxConcurrency) {
      const current = active.get(toolName) ?? 0
      if (current >= maxConcurrency) return false
      active.set(toolName, current + 1)
      return true
    },
    release(toolName) {
      const current = active.get(toolName) ?? 0
      if (current <= 1) active.delete(toolName)
      else active.set(toolName, current - 1)
    },
    activeCount(toolName) {
      return active.get(toolName) ?? 0
    },
  }
}

/**
 * Executes one tool call with the tool's declared safety limits enforced.
 *
 * - Normalizes `string | ToolResult` returns, filling `callId`/`name`.
 * - `timeoutMs`: races execution against a timer; on timeout the call fails
 *   with code "tool_timeout" and the tool-facing signal is aborted. The
 *   still-running execution settles in the background. Infinity means no
 *   timeout; finite values above Node's timer maximum (2^31 - 1 ms) clamp
 *   to that maximum. When a timer is armed, the derived tool-facing signal
 *   is registered in `activeSignals` (if provided) for the execution's
 *   lifetime so run re-entrancy detection recognizes it.
 * - `maxConcurrency`: excess calls fail immediately with code
 *   "tool_concurrency_limit_exceeded" (no queuing). The slot is taken
 *   synchronously before the first await and released only when the
 *   underlying execution settles — a timed-out tool keeps its slot.
 * - `maxResultBytes`: successful results whose UTF-8 content exceeds the
 *   limit fail with code "tool_result_too_large" (metadata is not counted).
 * - Thrown tool errors wrap into AgentError("tool", "tool_execution").
 * - When the run signal aborts during a timed call, the call rejects with
 *   the signal's abort reason unwrapped.
 */
export async function executeToolWithSafety(
  tool: Tool,
  call: ToolCall,
  context: ToolExecutionContext,
  limiter: ToolLimiter,
  activeSignals?: { add(signal: AbortSignal): unknown; delete(signal: AbortSignal): unknown },
): Promise<ToolResult> {
  const safety = tool.safety ?? {}
  const timeoutMs = effectiveTimeoutMs(safety.timeoutMs)
  const maxConcurrency = positiveOrZero(safety.maxConcurrency)
  const maxResultBytes = positiveOrZero(safety.maxResultBytes)

  let release = noop
  if (maxConcurrency > 0) {
    if (!limiter.tryAcquire(tool.name, maxConcurrency)) {
      throw safetyError(
        'tool_concurrency_limit_exceeded',
        `tool ${tool.name}: max concurrency ${maxConcurrency} exceeded`,
        tool.name,
        context,
      )
    }
    let released = false
    release = () => {
      if (released) return
      released = true
      limiter.release(tool.name)
    }
  }

  if (timeoutMs <= 0) {
    let raw: string | ToolResult
    try {
      raw = await tool.execute(call.arguments, context)
    } catch (cause) {
      throw executionError(tool.name, context, cause)
    } finally {
      release()
    }
    return finalizeResult(raw, call, maxResultBytes, tool.name, context)
  }

  const controller = new AbortController()
  const toolContext: ToolExecutionContext = { ...context, signal: controller.signal }
  if (context.signal.aborted) controller.abort(abortReason(context.signal))
  // The derived signal stands in for the run signal inside the tool; register
  // it so re-entrancy detection recognizes it for as long as tool code can
  // still issue calls with it.
  activeSignals?.add(controller.signal)

  let execution: Promise<string | ToolResult>
  try {
    execution = Promise.resolve(tool.execute(call.arguments, toolContext))
  } catch (cause) {
    release()
    activeSignals?.delete(controller.signal)
    throw executionError(tool.name, context, cause)
  }
  // Slot release, signal deregistration, and orphan-rejection handling are
  // tied to the underlying execution settling, not to the timeout race below.
  const settle = (): void => {
    release()
    activeSignals?.delete(controller.signal)
  }
  execution.then(settle, settle)

  const raw = await new Promise<string | ToolResult>((resolve, reject) => {
    let settled = false
    const finish = (complete: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      context.signal.removeEventListener('abort', onRunAbort)
      complete()
    }
    const onRunAbort = (): void => {
      const reason = abortReason(context.signal)
      controller.abort(reason)
      finish(() => reject(reason))
    }
    const timer = setTimeout(() => {
      const timeout = safetyError(
        'tool_timeout',
        `tool ${tool.name}: timed out after ${timeoutMs}ms`,
        tool.name,
        context,
      )
      controller.abort(timeout)
      execution.catch(noop)
      finish(() => reject(timeout))
    }, timeoutMs)
    if (context.signal.aborted) {
      onRunAbort()
      return
    }
    context.signal.addEventListener('abort', onRunAbort, { once: true })
    execution.then(
      value => finish(() => resolve(value)),
      cause => finish(() => reject(executionError(tool.name, context, cause))),
    )
  })
  return finalizeResult(raw, call, maxResultBytes, tool.name, context)
}

/**
 * Derives safe audit metadata from a tool's safety declaration without
 * exposing raw scope values or business reasons. Hashes are byte-compatible
 * with the Go SDK. Returns undefined when the tool declares nothing
 * auditable (no limits, scopes, or business reason).
 */
export function toolSafetyMetadataOf(tool: Tool): ToolSafetyMetadata | undefined {
  const safety = tool.safety
  if (safety === undefined) return undefined
  const timeoutMs = positiveOrZero(safety.timeoutMs)
  const maxConcurrency = positiveOrZero(safety.maxConcurrency)
  const maxResultBytes = positiveOrZero(safety.maxResultBytes)
  const scopes = normalizeScopes(safety.scopes)
  const businessReason = trimGoSpace(safety.businessReason ?? '')
  if (
    timeoutMs === 0 &&
    maxConcurrency === 0 &&
    maxResultBytes === 0 &&
    scopes.length === 0 &&
    businessReason === ''
  ) {
    return undefined
  }
  return {
    timeoutConfigured: timeoutMs > 0,
    timeoutMs,
    maxConcurrency,
    maxResultBytes,
    scopeCount: scopes.length,
    scopeHash: scopes.length > 0 ? hashToolScopes(scopes) : '',
    businessReasonHash:
      businessReason !== '' ? hashFields('', [SAFETY_HASH_DOMAIN, 'business_reason', businessReason]) : '',
  }
}

function noop(): void {}

function positiveOrZero(value: number | undefined): number {
  return value !== undefined && value > 0 ? value : 0
}

/** Node's setTimeout maximum delay (2^31 - 1 ms); larger values overflow to 1ms. */
const MAX_TIMER_DELAY_MS = 2147483647

/**
 * Timeout used for enforcement. Declared values beyond the timer range mean
 * "effectively unlimited": Infinity disables the timer entirely and huge
 * finite values clamp to the maximum (~24.8 days) instead of overflowing to
 * Node's 1ms fallback.
 */
function effectiveTimeoutMs(value: number | undefined): number {
  const ms = positiveOrZero(value)
  if (!Number.isFinite(ms)) return 0
  return Math.min(ms, MAX_TIMER_DELAY_MS)
}

function safetyError(
  code: 'tool_timeout' | 'tool_concurrency_limit_exceeded' | 'tool_result_too_large',
  message: string,
  toolName: string,
  context: ToolExecutionContext,
): AgentError {
  return new AgentError('tool', code, message, {
    toolName,
    agentId: context.agentId,
    runId: context.runId,
  })
}

function executionError(toolName: string, context: ToolExecutionContext, cause: unknown): AgentError {
  // Raw tool error text (which routinely echoes argument values) stays on
  // the cause chain; only an already-sanitized SDK AgentError found there
  // contributes message detail.
  const found = AgentError.from(cause)
  const detail = found !== undefined ? `: ${found.message}` : ''
  return new AgentError('tool', 'tool_execution', `tool ${toolName}: execution failed${detail}`, {
    toolName,
    agentId: context.agentId,
    runId: context.runId,
    cause,
  })
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
}

function finalizeResult(
  raw: string | ToolResult,
  call: ToolCall,
  maxResultBytes: number,
  toolName: string,
  context: ToolExecutionContext,
): ToolResult {
  const result = normalizeToolResult(raw, call)
  if (maxResultBytes > 0) {
    const contentBytes = new TextEncoder().encode(result.content).length
    if (contentBytes > maxResultBytes) {
      throw safetyError(
        'tool_result_too_large',
        `tool ${toolName}: result content bytes ${contentBytes} exceeds max ${maxResultBytes}`,
        toolName,
        context,
      )
    }
  }
  return result
}

function normalizeToolResult(raw: string | ToolResult, call: ToolCall): ToolResult {
  if (typeof raw === 'string') {
    return { callId: call.id, name: call.name, content: raw }
  }
  return {
    callId: raw.callId !== undefined && raw.callId !== '' ? raw.callId : call.id,
    name: raw.name !== undefined && raw.name !== '' ? raw.name : call.name,
    content: raw.content ?? '',
    ...(raw.metadata !== undefined ? { metadata: raw.metadata } : {}),
  }
}

/**
 * Matches Go strings.TrimSpace (the Unicode White_Space property): unlike
 * String.prototype.trim it trims U+0085 NEL and keeps U+FEFF ZWNBSP, so
 * businessReasonHash/scopeHash stay byte-compatible with the Go SDK.
 */
function trimGoSpace(value: string): string {
  return value.replace(/^\p{White_Space}+/u, '').replace(/\p{White_Space}+$/u, '')
}

function normalizeScopes(scopes: ToolScope[] | undefined): ToolScope[] {
  if (scopes === undefined || scopes.length === 0) return []
  const normalized: ToolScope[] = []
  for (const scope of scopes) {
    const kind = trimGoSpace(scope.kind)
    const value = trimGoSpace(scope.value)
    if (kind === '' && value === '') continue
    normalized.push({ kind, value })
  }
  return normalized
}

/**
 * Matches Go hashToolScopes: length-prefixed domain and "scopes" label, raw
 * big-endian u64 scope count, then length-prefixed kind/value pairs sorted
 * by UTF-8 bytes (kind, then value).
 */
function hashToolScopes(scopes: ToolScope[]): string {
  const encoder = new TextEncoder()
  const sorted = scopes
    .map(scope => ({ kind: encoder.encode(scope.kind), value: encoder.encode(scope.value) }))
    .sort((a, b) => compareBytes(a.kind, b.kind) || compareBytes(a.value, b.value))
  const parts: Uint8Array[] = [
    lengthPrefixed(encoder.encode(SAFETY_HASH_DOMAIN)),
    lengthPrefixed(encoder.encode('scopes')),
    u64BigEndian(sorted.length),
  ]
  for (const scope of sorted) {
    parts.push(lengthPrefixed(scope.kind), lengthPrefixed(scope.value))
  }
  return `sha256:${sha256Hex(concatBytes(parts))}`
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i++) {
    const delta = a[i]! - b[i]!
    if (delta !== 0) return delta
  }
  return a.length - b.length
}

function u64BigEndian(value: number): Uint8Array {
  const bytes = new Uint8Array(8)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, Math.floor(value / 0x100000000), false)
  view.setUint32(4, value >>> 0, false)
  return bytes
}

function lengthPrefixed(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + bytes.length)
  out.set(u64BigEndian(bytes.length), 0)
  out.set(bytes, 8)
  return out
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) total += part.length
  const joined = new Uint8Array(total)
  let cursor = 0
  for (const part of parts) {
    joined.set(part, cursor)
    cursor += part.length
  }
  return joined
}
