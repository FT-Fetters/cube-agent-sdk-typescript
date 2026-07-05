import { describe, expect, it } from 'vitest'

import { AgentError } from '../src/errors.js'
import type { Message, Model, ModelRequest, TokenCounter } from '../src/types.js'
import { approxTokenCounter } from '../src/types.js'
import {
  estimateMessagesTokens,
  modelCompactor,
  shouldCompact,
  summaryCompactor,
  validateCompactConfig,
  type CompactConfig,
  type Compactor,
} from '../src/compaction.js'

function message(role: Message['role'], content: string): Message {
  return { role, content }
}

function numberedMessages(count: number): Message[] {
  return Array.from({ length: count }, (_, i) =>
    message(i % 2 === 0 ? 'user' : 'assistant', `message ${i + 1}`),
  )
}

/** Counts every message as exactly one token, regardless of content. */
const unitCounter: TokenCounter = () => 1

describe('validateCompactConfig', () => {
  it('accepts an empty config', () => {
    expect(() => validateCompactConfig({})).not.toThrow()
  })

  it('accepts threshold alone', () => {
    expect(() => validateCompactConfig({ maxTokens: 100, threshold: 0.5 })).not.toThrow()
    expect(() => validateCompactConfig({ maxTokens: 100, threshold: 1 })).not.toThrow()
  })

  it('accepts triggerTokens alone', () => {
    expect(() => validateCompactConfig({ maxTokens: 100, triggerTokens: 50 })).not.toThrow()
  })

  it('rejects threshold combined with triggerTokens', () => {
    const config: CompactConfig = { maxTokens: 100, threshold: 0.5, triggerTokens: 50 }
    let caught: unknown
    try {
      validateCompactConfig(config)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AgentError)
    const agentError = caught as AgentError
    expect(agentError.category).toBe('config')
    expect(agentError.code).toBe('config')
  })

  it('rejects threshold outside (0, 1]', () => {
    expect(() => validateCompactConfig({ maxTokens: 100, threshold: 0 })).toThrow(AgentError)
    expect(() => validateCompactConfig({ maxTokens: 100, threshold: -0.2 })).toThrow(AgentError)
    expect(() => validateCompactConfig({ maxTokens: 100, threshold: 1.5 })).toThrow(AgentError)
    expect(() => validateCompactConfig({ maxTokens: 100, threshold: Number.NaN })).toThrow(AgentError)
  })

  it('rejects non-positive or non-finite triggerTokens', () => {
    expect(() => validateCompactConfig({ maxTokens: 100, triggerTokens: 0 })).toThrow(AgentError)
    expect(() => validateCompactConfig({ maxTokens: 100, triggerTokens: -5 })).toThrow(AgentError)
    expect(() => validateCompactConfig({ maxTokens: 100, triggerTokens: Number.POSITIVE_INFINITY })).toThrow(
      AgentError,
    )
  })
})

describe('estimateMessagesTokens', () => {
  it('sums the counter over all messages', () => {
    const messages = [message('user', 'one two three'), message('assistant', 'four five')]
    expect(estimateMessagesTokens(messages, unitCounter)).toBe(2)
    expect(estimateMessagesTokens(messages, approxTokenCounter)).toBe(
      approxTokenCounter(messages[0]!) + approxTokenCounter(messages[1]!),
    )
  })

  it('returns 0 for an empty history', () => {
    expect(estimateMessagesTokens([], unitCounter)).toBe(0)
  })
})

describe('shouldCompact', () => {
  it('is disabled unless maxTokens > 0', () => {
    const messages = numberedMessages(100)
    expect(shouldCompact(messages, {}, unitCounter)).toBe(false)
    expect(shouldCompact(messages, { maxTokens: 0 }, unitCounter)).toBe(false)
    expect(shouldCompact(messages, { maxTokens: -10 }, unitCounter)).toBe(false)
  })

  it('stays disabled without maxTokens even when triggerTokens is exceeded', () => {
    const messages = numberedMessages(100)
    expect(shouldCompact(messages, { triggerTokens: 10 }, unitCounter)).toBe(false)
  })

  it('defaults threshold to 0.8 of maxTokens', () => {
    const config: CompactConfig = { maxTokens: 100 }
    expect(shouldCompact(numberedMessages(79), config, unitCounter)).toBe(false)
    expect(shouldCompact(numberedMessages(80), config, unitCounter)).toBe(true)
    expect(shouldCompact(numberedMessages(81), config, unitCounter)).toBe(true)
  })

  it('applies an explicit threshold with ceiling rounding', () => {
    const config: CompactConfig = { maxTokens: 5, threshold: 0.5 }
    // limit = ceil(5 * 0.5) = 3
    expect(shouldCompact(numberedMessages(2), config, unitCounter)).toBe(false)
    expect(shouldCompact(numberedMessages(3), config, unitCounter)).toBe(true)
  })

  it('uses triggerTokens as an absolute limit when set', () => {
    const config: CompactConfig = { maxTokens: 1000, triggerTokens: 50 }
    expect(shouldCompact(numberedMessages(49), config, unitCounter)).toBe(false)
    expect(shouldCompact(numberedMessages(50), config, unitCounter)).toBe(true)
  })

  it('uses the provided token counter', () => {
    const tenPerMessage: TokenCounter = () => 10
    const config: CompactConfig = { maxTokens: 100 }
    expect(shouldCompact(numberedMessages(8), config, tenPerMessage)).toBe(true)
    expect(shouldCompact(numberedMessages(7), config, tenPerMessage)).toBe(false)
  })
})

describe('summaryCompactor', () => {
  const context = { agentId: 'agent-1' }

  it('returns a deep copy unchanged when the history fits keepLast', async () => {
    const compact = summaryCompactor({ keepLast: 4 })
    const messages = numberedMessages(4)
    const result = await compact(messages, context)
    expect(result).toEqual(messages)
    expect(result).not.toBe(messages)
    expect(result[0]).not.toBe(messages[0])
  })

  it('replaces older messages with exactly one synthetic system summary', async () => {
    const compact = summaryCompactor({ keepLast: 2 })
    const messages = numberedMessages(6)
    const result = await compact(messages, context)

    expect(result).toHaveLength(3)
    const summary = result[0]!
    expect(summary.role).toBe('system')
    expect(summary.content).toContain('4')
    expect(result.slice(1)).toEqual(messages.slice(-2))
  })

  it('includes truncated role: content lines for the compacted span only', async () => {
    const compact = summaryCompactor({ keepLast: 2 })
    const messages = [
      message('user', 'first question'),
      message('assistant', 'first answer'),
      message('user', 'kept question'),
      message('assistant', 'kept answer'),
    ]
    const result = await compact(messages, context)
    const summary = result[0]!
    expect(summary.content).toContain('user: first question')
    expect(summary.content).toContain('assistant: first answer')
    expect(summary.content).not.toContain('kept question')
    expect(summary.content).not.toContain('kept answer')
  })

  it('truncates long message content in summary lines', async () => {
    const compact = summaryCompactor({ keepLast: 1 })
    const long = 'x'.repeat(500)
    const result = await compact([message('user', long), message('assistant', 'tail')], context)
    const summary = result[0]!
    expect(summary.content).not.toContain(long)
    expect(summary.content).toContain('…')
    const line = summary.content.split('\n').find(l => l.startsWith('user:'))
    expect(line).toBeDefined()
    expect([...line!].length).toBeLessThan(120)
  })

  it('collapses newlines so each compacted message is one line', async () => {
    const compact = summaryCompactor({ keepLast: 1 })
    const result = await compact(
      [message('user', 'line one\nline two'), message('assistant', 'tail')],
      context,
    )
    expect(result[0]!.content).toContain('user: line one line two')
  })

  it('defaults keepLast to 4 and treats non-positive keepLast as the default', async () => {
    const messages = numberedMessages(10)

    const byDefault = await summaryCompactor()(messages, context)
    expect(byDefault).toHaveLength(5)
    expect(byDefault.slice(1)).toEqual(messages.slice(-4))

    const nonPositive = await summaryCompactor({ keepLast: 0 })(messages, context)
    expect(nonPositive).toHaveLength(5)
  })

  it('keeps the tail verbatim as deep copies', async () => {
    const compact = summaryCompactor({ keepLast: 2 })
    const messages = numberedMessages(6)
    messages[5]!.toolCalls = [{ id: 'call-1', name: 'lookup', arguments: { q: 'x' } }]
    const result = await compact(messages, context)
    const kept = result[2]!
    expect(kept).toEqual(messages[5])
    expect(kept).not.toBe(messages[5])
    expect(kept.toolCalls![0]).not.toBe(messages[5]!.toolCalls![0])
  })

  it('is deterministic for identical input', async () => {
    const compact = summaryCompactor({ keepLast: 2 })
    const messages = numberedMessages(6)
    const a = await compact(messages, context)
    const b = await compact(messages, context)
    expect(a).toEqual(b)
  })
})

describe('modelCompactor', () => {
  const context = { agentId: 'agent-42' }

  function recordingModel(content: string): Model & { requests: ModelRequest[]; signals: Array<AbortSignal | undefined> } {
    const requests: ModelRequest[] = []
    const signals: Array<AbortSignal | undefined> = []
    return {
      requests,
      signals,
      async generate(request, options) {
        requests.push(request)
        signals.push(options?.signal)
        return { message: { role: 'assistant', content } }
      },
    }
  }

  it('asks the model to summarize the older span and keeps the tail', async () => {
    const model = recordingModel('key decisions were made')
    const compact = modelCompactor({ model, keepLast: 2 })
    const messages = numberedMessages(6)
    const result = await compact(messages, context)

    expect(model.requests).toHaveLength(1)
    const request = model.requests[0]!
    expect(request.agentId).toBe('agent-42')
    expect(request.messages).toEqual(messages.slice(0, 4))
    expect(request.systemPrompt.length).toBeGreaterThan(0)

    expect(result).toHaveLength(3)
    const summary = result[0]!
    expect(summary.role).toBe('system')
    expect(summary.content).toContain('key decisions were made')
    expect(result.slice(1)).toEqual(messages.slice(-2))
  })

  it('uses the custom system prompt when provided', async () => {
    const model = recordingModel('summary')
    const compact = modelCompactor({ model, systemPrompt: 'Condense ruthlessly.', keepLast: 1 })
    await compact(numberedMessages(3), context)
    expect(model.requests[0]!.systemPrompt).toBe('Condense ruthlessly.')
  })

  it('defaults keepLast to 4', async () => {
    const model = recordingModel('summary')
    const compact = modelCompactor({ model })
    const messages = numberedMessages(6)
    const result = await compact(messages, context)
    expect(model.requests[0]!.messages).toEqual(messages.slice(0, 2))
    expect(result).toHaveLength(5)
    expect(result.slice(1)).toEqual(messages.slice(-4))
  })

  it('skips the model when the history fits keepLast', async () => {
    const model = recordingModel('unused')
    const compact = modelCompactor({ model, keepLast: 4 })
    const messages = numberedMessages(3)
    const result = await compact(messages, context)
    expect(model.requests).toHaveLength(0)
    expect(result).toEqual(messages)
    expect(result).not.toBe(messages)
  })

  it('forwards the abort signal to the model call', async () => {
    const model = recordingModel('summary')
    const compact = modelCompactor({ model, keepLast: 1 })
    const controller = new AbortController()
    await compact(numberedMessages(3), { agentId: 'agent-42', signal: controller.signal })
    expect(model.signals[0]).toBe(controller.signal)
  })

  it('wraps model failures as AgentError(compact, compact_failed) without leaking content', async () => {
    const cause = new Error('provider exploded with secret sauce')
    const model: Model = {
      async generate() {
        throw cause
      },
    }
    const compact = modelCompactor({ model, keepLast: 1 })
    const messages = [message('user', 'super secret payload'), message('assistant', 'tail')]

    let caught: unknown
    try {
      await compact(messages, context)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AgentError)
    const agentError = caught as AgentError
    expect(agentError.category).toBe('compact')
    expect(agentError.code).toBe('compact_failed')
    expect(agentError.agentId).toBe('agent-42')
    expect(agentError.cause).toBe(cause)
    expect(agentError.message).not.toContain('super secret payload')
  })

  it('substitutes a placeholder when the summarizer returns empty content', async () => {
    const model = recordingModel('   ')
    const compact = modelCompactor({ model, keepLast: 1 })
    const result = await compact(numberedMessages(3), context)
    const summary = result[0]!
    expect(summary.role).toBe('system')
    expect(summary.content.trim().length).toBeGreaterThan(0)
  })

  it('rejects a missing model at construction with a config error', () => {
    let caught: unknown
    try {
      modelCompactor({} as unknown as { model: Model })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AgentError)
    expect((caught as AgentError).category).toBe('config')
    expect((caught as AgentError).code).toBe('config')
  })
})

describe('Compactor type', () => {
  it('accepts synchronous compactors', async () => {
    const passthrough: Compactor = messages => messages.slice()
    const messages = numberedMessages(2)
    const result = await passthrough(messages, { agentId: 'agent-1' })
    expect(result).toEqual(messages)
  })
})
