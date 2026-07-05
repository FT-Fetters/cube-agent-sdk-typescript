import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { AgentError } from '../src/errors.js'
import type { ToolCall, ToolResult } from '../src/types.js'
import type { Tool, ToolExecutionContext, ToolScope } from '../src/tools/tool.js'
import {
  createToolLimiter,
  executeToolWithSafety,
  toolSafetyMetadataOf,
} from '../src/tools/safety.js'

const SAFETY_HASH_DOMAIN = 'cube-agent-sdk-tool-safety-v1'

/** Independent replica of the Go SDK hash layout, built on node:crypto. */
function goStyleHash(parts: Array<string | { u64: number }>): string {
  const hasher = createHash('sha256')
  for (const part of parts) {
    if (typeof part === 'string') {
      const bytes = Buffer.from(part, 'utf8')
      const prefix = Buffer.alloc(8)
      prefix.writeBigUInt64BE(BigInt(bytes.length))
      hasher.update(prefix)
      hasher.update(bytes)
    } else {
      const raw = Buffer.alloc(8)
      raw.writeBigUInt64BE(BigInt(part.u64))
      hasher.update(raw)
    }
  }
  return `sha256:${hasher.digest('hex')}`
}

function goScopeHash(scopes: ToolScope[]): string {
  const sorted = [...scopes].sort((a, b) => {
    const kind = Buffer.compare(Buffer.from(a.kind, 'utf8'), Buffer.from(b.kind, 'utf8'))
    if (kind !== 0) return kind
    return Buffer.compare(Buffer.from(a.value, 'utf8'), Buffer.from(b.value, 'utf8'))
  })
  const parts: Array<string | { u64: number }> = [SAFETY_HASH_DOMAIN, 'scopes', { u64: sorted.length }]
  for (const scope of sorted) parts.push(scope.kind, scope.value)
  return goStyleHash(parts)
}

function makeCall(overrides: Partial<ToolCall> = {}): ToolCall {
  return { id: 'call-1', name: 'echo', arguments: { text: 'hi' }, ...overrides }
}

function makeContext(call: ToolCall, signal?: AbortSignal): ToolExecutionContext {
  return {
    call,
    signal: signal ?? new AbortController().signal,
    agentId: 'agent-1',
    runId: 'run-1',
  }
}

function makeTool(overrides: Partial<Tool> = {}): Tool {
  return {
    name: 'echo',
    description: 'echoes text',
    execute: () => 'ok',
    ...overrides,
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('createToolLimiter', () => {
  it('grants slots up to the limit and rejects beyond it', () => {
    const limiter = createToolLimiter()
    expect(limiter.tryAcquire('a', 2)).toBe(true)
    expect(limiter.tryAcquire('a', 2)).toBe(true)
    expect(limiter.tryAcquire('a', 2)).toBe(false)
    expect(limiter.activeCount('a')).toBe(2)
  })

  it('tracks tools independently by name', () => {
    const limiter = createToolLimiter()
    expect(limiter.tryAcquire('a', 1)).toBe(true)
    expect(limiter.tryAcquire('b', 1)).toBe(true)
    expect(limiter.tryAcquire('a', 1)).toBe(false)
    expect(limiter.activeCount('a')).toBe(1)
    expect(limiter.activeCount('b')).toBe(1)
  })

  it('release frees a slot for reuse', () => {
    const limiter = createToolLimiter()
    expect(limiter.tryAcquire('a', 1)).toBe(true)
    limiter.release('a')
    expect(limiter.activeCount('a')).toBe(0)
    expect(limiter.tryAcquire('a', 1)).toBe(true)
  })
})

describe('executeToolWithSafety', () => {
  it('normalizes a plain string return into a ToolResult', async () => {
    const call = makeCall()
    const tool = makeTool({ execute: () => 'hello' })
    const result = await executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())
    expect(result).toEqual({ callId: 'call-1', name: 'echo', content: 'hello' })
  })

  it('fills callId and name on a partial ToolResult and keeps metadata', async () => {
    const call = makeCall()
    const partial = { callId: '', name: '', content: 'data', metadata: { key: 'value' } } as ToolResult
    const tool = makeTool({ execute: () => partial })
    const result = await executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())
    expect(result).toEqual({ callId: 'call-1', name: 'echo', content: 'data', metadata: { key: 'value' } })
  })

  it('preserves an explicit callId and name on the returned result', async () => {
    const call = makeCall()
    const tool = makeTool({
      execute: () => ({ callId: 'other-call', name: 'other-name', content: 'x' }),
    })
    const result = await executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())
    expect(result.callId).toBe('other-call')
    expect(result.name).toBe('other-name')
  })

  it('wraps async tool failures as tool_execution with toolName and cause', async () => {
    const call = makeCall()
    const cause = new Error('boom')
    const tool = makeTool({ execute: () => Promise.reject(cause) })
    const failure = await executeToolWithSafety(tool, call, makeContext(call), createToolLimiter()).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(AgentError)
    const agentError = failure as AgentError
    expect(agentError.category).toBe('tool')
    expect(agentError.code).toBe('tool_execution')
    expect(agentError.toolName).toBe('echo')
    expect(agentError.cause).toBe(cause)
    // Raw tool error text stays on the cause chain, never in the message.
    expect(agentError.message).not.toContain('boom')
  })

  it('wraps synchronous throws from execute', async () => {
    const call = makeCall()
    const tool = makeTool({
      execute: () => {
        throw new Error('sync boom')
      },
    })
    await expect(executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())).rejects.toMatchObject({
      code: 'tool_execution',
      toolName: 'echo',
    })
  })

  it('passes the original context through when no timeout is configured', async () => {
    const call = makeCall()
    const context = makeContext(call)
    let seen: ToolExecutionContext | undefined
    const tool = makeTool({
      execute: (_args, toolContext) => {
        seen = toolContext
        return 'ok'
      },
    })
    await executeToolWithSafety(tool, call, context, createToolLimiter())
    expect(seen).toBe(context)
    expect(seen?.signal).toBe(context.signal)
  })

  describe('timeout enforcement', () => {
    it('fails with tool_timeout when execution exceeds timeoutMs', async () => {
      const call = makeCall()
      const tool = makeTool({
        safety: { timeoutMs: 20 },
        execute: () => new Promise<string>(() => {}),
      })
      const failure = await executeToolWithSafety(tool, call, makeContext(call), createToolLimiter()).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(failure).toBeInstanceOf(AgentError)
      const agentError = failure as AgentError
      expect(agentError.category).toBe('tool')
      expect(agentError.code).toBe('tool_timeout')
      expect(agentError.toolName).toBe('echo')
    })

    it('aborts the tool-facing signal on timeout for cooperative cancellation', async () => {
      const call = makeCall()
      let toolSignal: AbortSignal | undefined
      const tool = makeTool({
        safety: { timeoutMs: 20 },
        execute: (_args, toolContext) => {
          toolSignal = toolContext.signal
          return new Promise<string>(() => {})
        },
      })
      await expect(executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())).rejects.toMatchObject({
        code: 'tool_timeout',
      })
      expect(toolSignal?.aborted).toBe(true)
    })

    it('resolves normally when the tool finishes inside the timeout', async () => {
      const call = makeCall()
      const tool = makeTool({
        safety: { timeoutMs: 200 },
        execute: async () => {
          await sleep(5)
          return 'fast'
        },
      })
      const result = await executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())
      expect(result.content).toBe('fast')
    })

    it('treats timeoutMs Infinity as no timeout instead of a 1ms trap', async () => {
      const call = makeCall()
      const tool = makeTool({
        safety: { timeoutMs: Infinity },
        execute: async () => {
          await sleep(50)
          return 'slow but fine'
        },
      })
      const result = await executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())
      expect(result.content).toBe('slow but fine')
    })

    it('clamps finite timeoutMs above the Node timer maximum instead of overflowing to 1ms', async () => {
      const call = makeCall()
      const tool = makeTool({
        safety: { timeoutMs: 2 ** 31 },
        execute: async () => {
          await sleep(50)
          return 'slow but fine'
        },
      })
      const result = await executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())
      expect(result.content).toBe('slow but fine')
    })

    it('registers the derived tool-facing signal for exactly the execution lifetime', async () => {
      const call = makeCall()
      const registry = new Set<AbortSignal>()
      let insideRegistered = false
      let toolSignal: AbortSignal | undefined
      const tool = makeTool({
        safety: { timeoutMs: 1_000 },
        execute: async (_args, toolContext) => {
          toolSignal = toolContext.signal
          insideRegistered = registry.has(toolContext.signal)
          return 'ok'
        },
      })
      const result = await executeToolWithSafety(tool, call, makeContext(call), createToolLimiter(), registry)
      expect(result.content).toBe('ok')
      expect(toolSignal).toBeDefined()
      expect(insideRegistered).toBe(true)
      // Deregistered once the execution settled.
      expect(registry.size).toBe(0)
    })

    it('deregisters the derived signal when execution throws synchronously', async () => {
      const call = makeCall()
      const registry = new Set<AbortSignal>()
      const tool = makeTool({
        safety: { timeoutMs: 1_000 },
        execute: () => {
          throw new Error('boom')
        },
      })
      await expect(
        executeToolWithSafety(tool, call, makeContext(call), createToolLimiter(), registry),
      ).rejects.toMatchObject({ code: 'tool_execution' })
      expect(registry.size).toBe(0)
    })

    it('handles an orphaned rejection after timeout without unhandled rejections', async () => {
      const call = makeCall()
      const orphan = deferred<string>()
      const tool = makeTool({
        safety: { timeoutMs: 15 },
        execute: () => orphan.promise,
      })
      await expect(executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())).rejects.toMatchObject({
        code: 'tool_timeout',
      })
      orphan.reject(new Error('late failure'))
      await sleep(20)
    })

    it('rejects with the abort reason when the run signal aborts during a timed call', async () => {
      const call = makeCall()
      const controller = new AbortController()
      const reason = new Error('run canceled')
      const tool = makeTool({
        safety: { timeoutMs: 5_000 },
        execute: () => new Promise<string>(() => {}),
      })
      const pending = executeToolWithSafety(tool, call, makeContext(call, controller.signal), createToolLimiter())
      const outcome = pending.then(
        () => undefined,
        (error: unknown) => error,
      )
      controller.abort(reason)
      expect(await outcome).toBe(reason)
    })

    it('treats timeoutMs <= 0 as no timeout', async () => {
      const call = makeCall()
      const tool = makeTool({
        safety: { timeoutMs: 0 },
        execute: async () => {
          await sleep(30)
          return 'slow but fine'
        },
      })
      const result = await executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())
      expect(result.content).toBe('slow but fine')
    })
  })

  describe('concurrency enforcement', () => {
    it('fails immediately with tool_concurrency_limit_exceeded instead of queuing', async () => {
      const limiter = createToolLimiter()
      const gate = deferred<string>()
      const tool = makeTool({ safety: { maxConcurrency: 1 }, execute: () => gate.promise })
      const call1 = makeCall({ id: 'call-1' })
      const call2 = makeCall({ id: 'call-2' })

      const first = executeToolWithSafety(tool, call1, makeContext(call1), limiter)
      const second = executeToolWithSafety(tool, call2, makeContext(call2), limiter)
      await expect(second).rejects.toMatchObject({
        category: 'tool',
        code: 'tool_concurrency_limit_exceeded',
        toolName: 'echo',
      })

      gate.resolve('done')
      await expect(first).resolves.toMatchObject({ content: 'done' })
    })

    it('increments the counter synchronously before the first await', () => {
      const limiter = createToolLimiter()
      const tool = makeTool({ safety: { maxConcurrency: 1 }, execute: () => new Promise<string>(() => {}) })
      const call = makeCall()
      const pending = executeToolWithSafety(tool, call, makeContext(call), limiter)
      // No await between the two invocations: the slot must already be taken.
      expect(limiter.activeCount('echo')).toBe(1)
      pending.catch(() => {})
    })

    it('releases the slot when the call settles', async () => {
      const limiter = createToolLimiter()
      const tool = makeTool({ safety: { maxConcurrency: 1 }, execute: () => 'ok' })
      const call = makeCall()
      await executeToolWithSafety(tool, call, makeContext(call), limiter)
      expect(limiter.activeCount('echo')).toBe(0)
      await expect(executeToolWithSafety(tool, call, makeContext(call), limiter)).resolves.toMatchObject({
        content: 'ok',
      })
    })

    it('releases the slot when the tool fails', async () => {
      const limiter = createToolLimiter()
      const tool = makeTool({
        safety: { maxConcurrency: 1 },
        execute: () => Promise.reject(new Error('nope')),
      })
      const call = makeCall()
      await expect(executeToolWithSafety(tool, call, makeContext(call), limiter)).rejects.toMatchObject({
        code: 'tool_execution',
      })
      expect(limiter.activeCount('echo')).toBe(0)
    })

    it('keeps the slot held by a timed-out tool until the orphan settles', async () => {
      const limiter = createToolLimiter()
      const orphan = deferred<string>()
      let callCount = 0
      const tool = makeTool({
        safety: { maxConcurrency: 1, timeoutMs: 15 },
        execute: () => {
          callCount += 1
          return callCount === 1 ? orphan.promise : 'second'
        },
      })
      const call = makeCall()

      await expect(executeToolWithSafety(tool, call, makeContext(call), limiter)).rejects.toMatchObject({
        code: 'tool_timeout',
      })
      // Orphan still running: the slot must still be occupied.
      expect(limiter.activeCount('echo')).toBe(1)
      await expect(executeToolWithSafety(tool, call, makeContext(call), limiter)).rejects.toMatchObject({
        code: 'tool_concurrency_limit_exceeded',
      })

      orphan.resolve('late')
      await sleep(5)
      expect(limiter.activeCount('echo')).toBe(0)
      await expect(executeToolWithSafety(tool, call, makeContext(call), limiter)).resolves.toMatchObject({
        content: 'second',
      })
    })

    it('does not limit tools without maxConcurrency', async () => {
      const limiter = createToolLimiter()
      const gate = deferred<string>()
      const tool = makeTool({ execute: () => gate.promise })
      const call = makeCall()
      const pending = [
        executeToolWithSafety(tool, call, makeContext(call), limiter),
        executeToolWithSafety(tool, call, makeContext(call), limiter),
        executeToolWithSafety(tool, call, makeContext(call), limiter),
      ]
      expect(limiter.activeCount('echo')).toBe(0)
      gate.resolve('all good')
      const results = await Promise.all(pending)
      expect(results.every(result => result.content === 'all good')).toBe(true)
    })
  })

  describe('result size enforcement', () => {
    it('fails with tool_result_too_large when content exceeds maxResultBytes', async () => {
      const call = makeCall()
      const tool = makeTool({ safety: { maxResultBytes: 4 }, execute: () => 'hello' })
      await expect(executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())).rejects.toMatchObject({
        category: 'tool',
        code: 'tool_result_too_large',
        toolName: 'echo',
      })
    })

    it('counts UTF-8 bytes, not code units', async () => {
      const call = makeCall()
      // '✓✓' is 2 code units but 6 UTF-8 bytes.
      const over = makeTool({ safety: { maxResultBytes: 4 }, execute: () => '✓✓' })
      await expect(executeToolWithSafety(over, call, makeContext(call), createToolLimiter())).rejects.toMatchObject({
        code: 'tool_result_too_large',
      })
      const under = makeTool({ safety: { maxResultBytes: 4 }, execute: () => 'abcd' })
      await expect(executeToolWithSafety(under, call, makeContext(call), createToolLimiter())).resolves.toMatchObject({
        content: 'abcd',
      })
    })

    it('never counts metadata toward the limit', async () => {
      const call = makeCall()
      const tool = makeTool({
        safety: { maxResultBytes: 8 },
        execute: () => ({ callId: '', name: '', content: 'tiny', metadata: { blob: 'x'.repeat(10_000) } }),
      })
      await expect(executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())).resolves.toMatchObject({
        content: 'tiny',
      })
    })

    it('does not size-check failed executions', async () => {
      const call = makeCall()
      const tool = makeTool({
        safety: { maxResultBytes: 1 },
        execute: () => Promise.reject(new Error('a very long failure message that is not a result')),
      })
      await expect(executeToolWithSafety(tool, call, makeContext(call), createToolLimiter())).rejects.toMatchObject({
        code: 'tool_execution',
      })
    })

    it('releases the concurrency slot when the result is too large', async () => {
      const limiter = createToolLimiter()
      const call = makeCall()
      const tool = makeTool({ safety: { maxConcurrency: 1, maxResultBytes: 1 }, execute: () => 'too big' })
      await expect(executeToolWithSafety(tool, call, makeContext(call), limiter)).rejects.toMatchObject({
        code: 'tool_result_too_large',
      })
      expect(limiter.activeCount('echo')).toBe(0)
    })
  })
})

describe('toolSafetyMetadataOf', () => {
  it('returns undefined when the tool declares no safety', () => {
    expect(toolSafetyMetadataOf(makeTool())).toBeUndefined()
  })

  it('returns undefined when safety declares nothing auditable', () => {
    expect(toolSafetyMetadataOf(makeTool({ safety: { risk: 'read' } }))).toBeUndefined()
    expect(toolSafetyMetadataOf(makeTool({ safety: {} }))).toBeUndefined()
    expect(toolSafetyMetadataOf(makeTool({ safety: { businessReason: '   ' } }))).toBeUndefined()
  })

  it('reports limits and timeout configuration', () => {
    const tool = makeTool({ safety: { timeoutMs: 1500, maxConcurrency: 2, maxResultBytes: 1024 } })
    expect(toolSafetyMetadataOf(tool)).toEqual({
      timeoutConfigured: true,
      timeoutMs: 1500,
      maxConcurrency: 2,
      maxResultBytes: 1024,
      scopeCount: 0,
      scopeHash: '',
      businessReasonHash: '',
    })
  })

  it('normalizes negative limits to zero', () => {
    const tool = makeTool({ safety: { timeoutMs: -5, maxConcurrency: -1, maxResultBytes: 100 } })
    expect(toolSafetyMetadataOf(tool)).toEqual({
      timeoutConfigured: false,
      timeoutMs: 0,
      maxConcurrency: 0,
      maxResultBytes: 100,
      scopeCount: 0,
      scopeHash: '',
      businessReasonHash: '',
    })
  })

  it('hashes scopes with the Go byte layout', () => {
    const scopes: ToolScope[] = [
      { kind: 'fs', value: '/tmp' },
      { kind: 'net', value: 'example.com' },
    ]
    const metadata = toolSafetyMetadataOf(makeTool({ safety: { scopes } }))
    expect(metadata?.scopeCount).toBe(2)
    expect(metadata?.scopeHash).toBe(goScopeHash(scopes))
    expect(metadata?.scopeHash).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('produces the same scope hash regardless of declaration order', () => {
    const forward = toolSafetyMetadataOf(
      makeTool({ safety: { scopes: [{ kind: 'a', value: '1' }, { kind: 'b', value: '2' }] } }),
    )
    const reversed = toolSafetyMetadataOf(
      makeTool({ safety: { scopes: [{ kind: 'b', value: '2' }, { kind: 'a', value: '1' }] } }),
    )
    expect(forward?.scopeHash).toBe(reversed?.scopeHash)
  })

  it('sorts scopes by UTF-8 bytes like Go, not UTF-16 code units', () => {
    // '｡' encodes as EF BD A1 and '\u{10000}' as F0 90 80 80: their
    // UTF-8 order is the reverse of their UTF-16 code-unit order.
    const scopes: ToolScope[] = [
      { kind: '\u{10000}', value: 'astral' },
      { kind: '｡', value: 'halfwidth' },
    ]
    const metadata = toolSafetyMetadataOf(makeTool({ safety: { scopes } }))
    expect(metadata?.scopeHash).toBe(goScopeHash(scopes))
  })

  it('trims scope fields and drops fully empty scopes like Go', () => {
    const declared = toolSafetyMetadataOf(
      makeTool({
        safety: {
          scopes: [
            { kind: ' fs ', value: ' /tmp ' },
            { kind: '  ', value: '' },
          ],
        },
      }),
    )
    expect(declared?.scopeCount).toBe(1)
    expect(declared?.scopeHash).toBe(goScopeHash([{ kind: 'fs', value: '/tmp' }]))
  })

  it('hashes the business reason with the Go byte layout after trimming', () => {
    const metadata = toolSafetyMetadataOf(makeTool({ safety: { businessReason: '  TICKET-42  ' } }))
    expect(metadata?.businessReasonHash).toBe(
      goStyleHash([SAFETY_HASH_DOMAIN, 'business_reason', 'TICKET-42']),
    )
    expect(metadata?.businessReasonHash).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('never exposes raw scope values or business reasons', () => {
    const metadata = toolSafetyMetadataOf(
      makeTool({
        safety: {
          scopes: [{ kind: 'account', value: 'secret-account-id' }],
          businessReason: 'confidential reason',
        },
      }),
    )
    const serialized = JSON.stringify(metadata)
    expect(serialized).not.toContain('secret-account-id')
    expect(serialized).not.toContain('confidential reason')
  })
})

describe('Go strings.TrimSpace parity for hashed safety fields', () => {
  const NEL = '\u0085'
  const ZWNBSP = '\ufeff'

  it('trims U+0085 NEL like Go so the business reason hash matches the plain value', () => {
    const plain = toolSafetyMetadataOf(makeTool({ safety: { businessReason: 'reason' } }))
    const withNel = toolSafetyMetadataOf(makeTool({ safety: { businessReason: `reason${NEL}` } }))
    expect(withNel?.businessReasonHash).toBe(plain?.businessReasonHash)
    expect(withNel?.businessReasonHash).toBe(goStyleHash([SAFETY_HASH_DOMAIN, 'business_reason', 'reason']))
  })

  it('keeps U+FEFF ZWNBSP like Go so the hash differs from the plain value', () => {
    const plain = toolSafetyMetadataOf(makeTool({ safety: { businessReason: 'reason' } }))
    const withBom = toolSafetyMetadataOf(makeTool({ safety: { businessReason: `${ZWNBSP}reason` } }))
    expect(withBom?.businessReasonHash).not.toBe(plain?.businessReasonHash)
    expect(withBom?.businessReasonHash).toBe(
      goStyleHash([SAFETY_HASH_DOMAIN, 'business_reason', `${ZWNBSP}reason`]),
    )
  })

  it('filters a scope whose kind and value are pure U+0085 whitespace', () => {
    const metadata = toolSafetyMetadataOf(
      makeTool({
        safety: {
          scopes: [
            { kind: NEL, value: `${NEL}${NEL}` },
            { kind: 'fs', value: '/tmp' },
          ],
        },
      }),
    )
    expect(metadata?.scopeCount).toBe(1)
    expect(metadata?.scopeHash).toBe(goScopeHash([{ kind: 'fs', value: '/tmp' }]))
  })
})
