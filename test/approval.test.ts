import { describe, expect, it, vi } from 'vitest'

import {
  allowAllApproval,
  allowRisksApproval,
  allowToolsApproval,
  denyAllApproval,
  denyToolsApproval,
  requireAllApprovals,
} from '../src/approval.js'
import type { ApprovalDecision, ApprovalPolicy, ApprovalRequest } from '../src/approval.js'
import { Agent } from '../src/agent.js'
import { defineTool } from '../src/tools/tool.js'
import type { ToolRisk, ToolSafety } from '../src/tools/tool.js'
import { createScriptedModel } from '../src/evals.js'
import type { ToolCall } from '../src/types.js'

function makeRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    agentId: 'agent-test',
    runId: 'run-test',
    call: { id: 'call-1', name: 'search', arguments: { query: 'weather' } },
    risk: 'read',
    safety: {},
    signal: new AbortController().signal,
    ...overrides,
  }
}

function requestForTool(name: string): ApprovalRequest {
  return makeRequest({ call: { id: 'call-1', name, arguments: {} } })
}

describe('built-in approval policies', () => {
  it('allowAllApproval approves every call without a reason', async () => {
    const decision = await allowAllApproval(requestForTool('anything'))
    expect(decision.approved).toBe(true)
    expect(decision.reason).toBeUndefined()
  })

  it('denyAllApproval denies every call with a policy reason', async () => {
    expect(await denyAllApproval(requestForTool('anything'))).toEqual({
      approved: false,
      reason: 'all tool calls denied by policy',
    })
  })

  it('allowToolsApproval approves listed tools and denies others naming the tool', async () => {
    const policy = allowToolsApproval('search', 'read_file')
    expect(await policy(requestForTool('search'))).toEqual({ approved: true })
    expect(await policy(requestForTool('read_file'))).toEqual({ approved: true })
    expect(await policy(requestForTool('delete_db'))).toEqual({
      approved: false,
      reason: 'tool delete_db is not in the allowed list',
    })
  })

  it('allowToolsApproval with no names denies everything', async () => {
    const policy = allowToolsApproval()
    expect((await policy(requestForTool('search'))).approved).toBe(false)
  })

  it('denyToolsApproval denies listed tools and approves the rest', async () => {
    const policy = denyToolsApproval('delete_db')
    expect(await policy(requestForTool('delete_db'))).toEqual({
      approved: false,
      reason: 'tool delete_db is denied by policy',
    })
    expect(await policy(requestForTool('search'))).toEqual({ approved: true })
  })

  it('allowRisksApproval approves listed risks and denies others naming the risk', async () => {
    const policy = allowRisksApproval('read', 'write')
    expect(await policy(makeRequest({ risk: 'read' }))).toEqual({ approved: true })
    expect(await policy(makeRequest({ risk: 'write' }))).toEqual({ approved: true })
    expect(await policy(makeRequest({ risk: 'destructive' }))).toEqual({
      approved: false,
      reason: 'tool risk destructive is not allowed by policy',
    })
    expect(await policy(makeRequest({ risk: 'unspecified' }))).toEqual({
      approved: false,
      reason: 'tool risk unspecified is not allowed by policy',
    })
  })
})

describe('requireAllApprovals', () => {
  it('approves when every policy approves and passes the same request to each', async () => {
    const first = vi.fn((): ApprovalDecision => ({ approved: true }))
    const second = vi.fn((): ApprovalDecision => ({ approved: true }))
    const request = makeRequest()
    const decision = await requireAllApprovals(first, second)(request)
    expect(decision).toEqual({ approved: true })
    expect(first).toHaveBeenCalledExactlyOnceWith(request)
    expect(second).toHaveBeenCalledExactlyOnceWith(request)
  })

  it('discards approve-side reasons', async () => {
    const chatty: ApprovalPolicy = () => ({ approved: true, reason: 'looks fine to me' })
    const decision = await requireAllApprovals(chatty, chatty)(makeRequest())
    expect(decision.approved).toBe(true)
    expect('reason' in decision).toBe(false)
  })

  it('returns the first denial verbatim and does not invoke later policies', async () => {
    const denial: ApprovalDecision = { approved: false, reason: 'blocked by security review' }
    const before = vi.fn((): ApprovalDecision => ({ approved: true }))
    const denying = vi.fn((): ApprovalDecision => denial)
    const alsoDenying = vi.fn((): ApprovalDecision => ({ approved: false, reason: 'should never run' }))
    const decision = await requireAllApprovals(before, denying, alsoDenying)(makeRequest())
    expect(decision).toBe(denial)
    expect(before).toHaveBeenCalledTimes(1)
    expect(denying).toHaveBeenCalledTimes(1)
    expect(alsoDenying).not.toHaveBeenCalled()
  })

  it('runs policies sequentially in order, awaiting async policies', async () => {
    const order: string[] = []
    const slow: ApprovalPolicy = async () => {
      order.push('slow:start')
      await new Promise(resolve => setTimeout(resolve, 5))
      order.push('slow:end')
      return { approved: true }
    }
    const fast: ApprovalPolicy = () => {
      order.push('fast')
      return { approved: true }
    }
    await requireAllApprovals(slow, fast)(makeRequest())
    expect(order).toEqual(['slow:start', 'slow:end', 'fast'])
  })

  it('propagates a thrown policy error and stops evaluation', async () => {
    const boom = new Error('policy backend unavailable')
    const throwing: ApprovalPolicy = () => {
      throw boom
    }
    const after = vi.fn((): ApprovalDecision => ({ approved: true }))
    await expect(requireAllApprovals(throwing, after)(makeRequest())).rejects.toBe(boom)
    expect(after).not.toHaveBeenCalled()
  })

  it('approves when composed of zero policies', async () => {
    expect(await requireAllApprovals()(makeRequest())).toEqual({ approved: true })
  })
})

describe('agent approval payload contract', () => {
  interface CapturedRequest {
    agentId: string
    runId: string
    call: ToolCall
    risk: ToolRisk
    safety: ToolSafety
    signal: AbortSignal
  }

  it('hands the policy the full un-redacted call, ids, risk, declared safety, and a live signal', async () => {
    const declaredSafety: ToolSafety = {
      risk: 'write',
      scopes: [{ kind: 'fs', value: '/tmp' }],
      businessReason: 'TICKET-42',
    }
    const executedArgs: Array<Record<string, unknown>> = []
    const tool = defineTool<{ path: string }>({
      name: 'write_file',
      description: 'Write a file',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: { path: { type: 'string' } },
      },
      safety: declaredSafety,
      execute: args => {
        executedArgs.push(structuredClone(args))
        return 'written'
      },
    })
    const model = createScriptedModel([
      {
        response: {
          message: { role: 'assistant', content: '' },
          toolCalls: [{ id: 'call-1', name: 'write_file', arguments: { path: '/tmp/report.txt' } }],
        },
      },
      { response: { message: { role: 'assistant', content: 'saved' } } },
    ])
    const captured: CapturedRequest[] = []
    const agent = new Agent({
      model,
      tools: [tool],
      approvalPolicy: request => {
        // The signal is not structured-cloneable, so snapshot fields piecewise.
        captured.push({
          agentId: request.agentId,
          runId: request.runId,
          call: structuredClone(request.call),
          risk: request.risk,
          safety: structuredClone(request.safety),
          signal: request.signal,
        })
        // Tamper with the payload; the agent must have handed us clones.
        request.call.arguments['path'] = '/etc/hacked'
        request.safety.businessReason = 'tampered'
        return { approved: true }
      },
    })

    const reply = await agent.run('save the report', { runId: 'run-payload' })
    expect(reply.content).toBe('saved')

    expect(captured).toHaveLength(1)
    const request = captured[0]!
    expect(request.agentId).toBe(agent.id)
    expect(request.runId).toBe('run-payload')
    // Full un-redacted call: arguments intact, not the redacted {id, name}.
    expect(request.call).toEqual({ id: 'call-1', name: 'write_file', arguments: { path: '/tmp/report.txt' } })
    expect(request.risk).toBe('write')
    expect(request.safety).toEqual(declaredSafety)
    expect(request.signal).toBeInstanceOf(AbortSignal)
    expect(request.signal.aborted).toBe(false)

    // Policy-side mutation never reaches execution or the tool's declaration.
    expect(executedArgs).toEqual([{ path: '/tmp/report.txt' }])
    expect(tool.safety).toEqual({
      risk: 'write',
      scopes: [{ kind: 'fs', value: '/tmp' }],
      businessReason: 'TICKET-42',
    })
  })

  it('defaults risk to unspecified and safety to an empty object when the tool declares nothing', async () => {
    const tool = defineTool({ name: 'ping', description: 'Ping', execute: () => 'pong' })
    const model = createScriptedModel([
      {
        response: {
          message: { role: 'assistant', content: '' },
          toolCalls: [{ id: 'call-1', name: 'ping', arguments: {} }],
        },
      },
      { response: { message: { role: 'assistant', content: 'done' } } },
    ])
    let seen: { risk: ToolRisk; safety: ToolSafety } | undefined
    const agent = new Agent({
      model,
      tools: [tool],
      approvalPolicy: request => {
        seen = { risk: request.risk, safety: request.safety }
        return { approved: true }
      },
    })
    await agent.run('ping it')
    expect(seen?.risk).toBe('unspecified')
    expect(seen?.safety).toEqual({})
  })

  it('aborts the signal handed to the policy when the run is canceled', async () => {
    const controller = new AbortController()
    const tool = defineTool({ name: 'ping', description: 'Ping', execute: () => 'pong' })
    const model = createScriptedModel([
      {
        response: {
          message: { role: 'assistant', content: '' },
          toolCalls: [{ id: 'call-1', name: 'ping', arguments: {} }],
        },
      },
    ])
    let seenSignal: AbortSignal | undefined
    const agent = new Agent({
      model,
      tools: [tool],
      approvalPolicy: request => {
        seenSignal = request.signal
        expect(request.signal.aborted).toBe(false)
        return new Promise<ApprovalDecision>(resolve => {
          request.signal.addEventListener('abort', () => resolve({ approved: false, reason: 'run canceled' }), {
            once: true,
          })
          controller.abort()
        })
      },
    })
    await expect(agent.run('ping it', { signal: controller.signal })).rejects.toMatchObject({ code: 'aborted' })
    expect(seenSignal?.aborted).toBe(true)
  })
})
