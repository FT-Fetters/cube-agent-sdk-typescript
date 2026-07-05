/**
 * Conversation compaction: the threshold gate that decides when an agent's
 * context is too large, and the built-in compactors that shrink it.
 *
 * Compactors receive the full history and return the replacement history.
 * The synthetic summary message they produce is conversation content (it is
 * sent to the model on later rounds); it is never emitted to observers.
 */

import { AgentError } from './errors.js'
import type { Message, Model, TokenCounter } from './types.js'

/**
 * Controls when the agent compacts conversation context.
 *
 * Compaction is disabled unless `maxTokens > 0` and the agent has a
 * compactor. `threshold` and `triggerTokens` are mutually exclusive.
 */
export interface CompactConfig {
  /** Context token budget; compaction is disabled unless > 0. */
  maxTokens?: number
  /**
   * Fraction of `maxTokens` (0..1] that triggers compaction. Default 0.8.
   * Mutually exclusive with `triggerTokens`.
   */
  threshold?: number
  /** Absolute token count that triggers compaction. Mutually exclusive with `threshold`. */
  triggerTokens?: number
  /** Most recent messages kept verbatim by the built-in compactors. Default 4. */
  keepLast?: number
}

/** Context handed to a {@link Compactor} for one compaction pass. */
export interface CompactorContext {
  agentId: string
  /** Aborted when the owning run is canceled. */
  signal?: AbortSignal
}

/**
 * Replaces a long message history with a shorter one. May be synchronous.
 * Throwing aborts the run with error category "compact".
 */
export type Compactor = (messages: Message[], context: CompactorContext) => Promise<Message[]> | Message[]

const DEFAULT_THRESHOLD = 0.8
const DEFAULT_KEEP_LAST = 4
const SUMMARY_LINE_MAX_CODE_POINTS = 80

const DEFAULT_MODEL_COMPACTOR_PROMPT =
  'Summarize the conversation context for a future agent turn. Preserve decisions, constraints, open tasks, and user preferences.'

const EMPTY_SUMMARY_PLACEHOLDER =
  'Earlier context was compacted, but the summarizer returned an empty summary.'

/**
 * Validates a {@link CompactConfig}; called by the Agent at construction.
 * Throws AgentError("config", "config") when `threshold` and `triggerTokens`
 * are both set, or when either is out of range.
 */
export function validateCompactConfig(config: CompactConfig | undefined): void {
  if (config === undefined) return
  if (config.threshold !== undefined && config.triggerTokens !== undefined) {
    throw new AgentError('config', 'config', 'compact config: threshold and triggerTokens are mutually exclusive')
  }
  if (config.threshold !== undefined && (!Number.isFinite(config.threshold) || config.threshold <= 0 || config.threshold > 1)) {
    throw new AgentError('config', 'config', 'compact config: threshold must be a fraction in (0, 1]')
  }
  if (config.triggerTokens !== undefined && (!Number.isFinite(config.triggerTokens) || config.triggerTokens <= 0)) {
    throw new AgentError('config', 'config', 'compact config: triggerTokens must be a positive number')
  }
}

/** Sums the token counter over every message in the history. */
export function estimateMessagesTokens(messages: Message[], counter: TokenCounter): number {
  let total = 0
  for (const message of messages) total += counter(message)
  return total
}

/**
 * Reports whether the history has reached the compaction limit: disabled
 * unless `maxTokens > 0`; the limit is `triggerTokens` when set, otherwise
 * `ceil(maxTokens * threshold)`; triggers when the estimated total >= limit.
 */
export function shouldCompact(messages: Message[], config: CompactConfig, counter: TokenCounter): boolean {
  const maxTokens = config.maxTokens ?? 0
  if (maxTokens <= 0) return false
  const limit =
    config.triggerTokens !== undefined
      ? config.triggerTokens
      : Math.ceil(maxTokens * (config.threshold !== undefined && config.threshold > 0 ? config.threshold : DEFAULT_THRESHOLD))
  return estimateMessagesTokens(messages, counter) >= limit
}

function resolveKeepLast(keepLast: number | undefined): number {
  if (keepLast === undefined || !Number.isFinite(keepLast) || keepLast <= 0) return DEFAULT_KEEP_LAST
  return Math.floor(keepLast)
}

function summaryLine(message: Message): string {
  const normalized = message.content.replace(/\s+/g, ' ').trim()
  const codePoints = [...normalized]
  const text =
    codePoints.length > SUMMARY_LINE_MAX_CODE_POINTS
      ? `${codePoints.slice(0, SUMMARY_LINE_MAX_CODE_POINTS).join('')}…`
      : normalized
  return text === '' ? `${message.role}:` : `${message.role}: ${text}`
}

/**
 * Deterministic local compactor: replaces the older span with exactly one
 * synthetic system message (message count plus truncated `role: content`
 * lines) and keeps the last `keepLast` messages verbatim.
 */
export function summaryCompactor(options: { keepLast?: number } = {}): Compactor {
  const keepLast = resolveKeepLast(options.keepLast)
  return messages => {
    if (messages.length <= keepLast) return structuredClone(messages)
    const compacted = messages.slice(0, messages.length - keepLast)
    const lines = compacted.map(summaryLine)
    const summary: Message = {
      role: 'system',
      content: `Conversation compacted: ${compacted.length} earlier messages were summarized by the SDK.\n${lines.join('\n')}`,
    }
    return [summary, ...structuredClone(messages.slice(-keepLast))]
  }
}

/**
 * Model-backed compactor: asks `model` to summarize the older span and
 * replaces it with one synthetic system summary message ahead of the kept
 * tail. Model failures reject with AgentError("compact", "compact_failed").
 */
export function modelCompactor(options: { model: Model; systemPrompt?: string; keepLast?: number }): Compactor {
  const model = options?.model
  if (model === undefined || model === null || typeof model.generate !== 'function') {
    throw new AgentError('config', 'config', 'modelCompactor requires a model')
  }
  const keepLast = resolveKeepLast(options.keepLast)
  const systemPrompt =
    options.systemPrompt !== undefined && options.systemPrompt.trim() !== ''
      ? options.systemPrompt
      : DEFAULT_MODEL_COMPACTOR_PROMPT
  return async (messages, context) => {
    if (messages.length <= keepLast) return structuredClone(messages)
    const older = structuredClone(messages.slice(0, messages.length - keepLast))
    const recent = structuredClone(messages.slice(-keepLast))
    let responseContent: string
    try {
      const response = await model.generate(
        { agentId: context.agentId, systemPrompt, messages: older },
        context.signal !== undefined ? { signal: context.signal } : undefined,
      )
      responseContent = typeof response.message.content === 'string' ? response.message.content : ''
    } catch (cause) {
      throw new AgentError('compact', 'compact_failed', 'compaction model call failed', {
        cause,
        operation: 'compact',
        agentId: context.agentId,
      })
    }
    const summary = responseContent.trim()
    const content = summary === '' ? EMPTY_SUMMARY_PLACEHOLDER : `Context summary:\n${summary}`
    return [{ role: 'system', content }, ...recent]
  }
}
