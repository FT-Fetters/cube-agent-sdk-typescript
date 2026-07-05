/**
 * Agent core run-loop tests: one suite per run-loop invariant from the
 * implementation plan, plus construction/context API coverage. Uses scripted
 * fake models only — nothing hits the network.
 */
import { describe, expect, it } from 'vitest'

import { Agent } from '../src/agent.js'
import { AgentError } from '../src/errors.js'
import { defineTool } from '../src/tools/tool.js'
import { denyAllApproval } from '../src/approval.js'
import type { Hook, Observation, Observer, RequestIDContext } from '../src/observability/events.js'
import type {
  Message,
  Model,
  ModelCallOptions,
  ModelRequest,
  ModelResponse,
  StreamEvent,
  StreamModel,
  ToolCall,
} from '../src/types.js'
import type { Compactor } from '../src/compaction.js'
import type { Skill } from '../src/skills.js'

type ModelStep =
  | ModelResponse
  | ((request: ModelRequest, options?: ModelCallOptions) => Promise<ModelResponse> | ModelResponse)

function fakeModel(steps: ModelStep[]): Model & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = []
  let index = 0
  return {
    requests,
    async generate(request, options) {
      requests.push(structuredClone(request))
      const step = steps[index]
      index += 1
      if (step === undefined) throw new Error(`fake model exhausted at request ${index}`)
      if (typeof step === 'function') return step(request, options)
      return structuredClone(step)
    },
  }
}

type StreamRound =
  | StreamEvent[]
  | ((request: ModelRequest, options?: ModelCallOptions) => AsyncGenerator<StreamEvent, void, unknown>)

function fakeStreamModel(rounds: StreamRound[]): StreamModel & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = []
  let index = 0
  return {
    requests,
    async generate() {
      return { message: { role: 'assistant', content: 'generated' } }
    },
    stream(request, options) {
      requests.push(structuredClone(request))
      const round = rounds[index]
      index += 1
      if (round === undefined) throw new Error(`fake stream model exhausted at request ${index}`)
      if (typeof round === 'function') return round(request, options)
      const signal = options?.signal
      return (async function* () {
        for (const event of round) {
          if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError')
          await Promise.resolve()
          yield structuredClone(event)
        }
      })()
    },
  }
}

function reply(content: string): ModelResponse {
  return { message: { role: 'assistant', content } }
}

function toolReply(calls: ToolCall[], content = ''): ModelResponse {
  return { message: { role: 'assistant', content }, toolCalls: calls }
}

function toolCall(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: args }
}

function echoTool() {
  return defineTool({
    name: 'echo',
    description: 'echoes arguments',
    parameters: { type: 'object', properties: { x: { type: 'number' } } },
    execute: args => `echo:${JSON.stringify(args)}`,
  })
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const tick = () => sleep(0)

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function recordingObserver() {
  const observations: Observation[] = []
  const observer: Observer = observation => {
    observations.push(observation)
  }
  return { observations, observer }
}

function recordingHook() {
  const events: Array<Parameters<Hook>[0]> = []
  const hook: Hook = event => {
    events.push(event)
  }
  return { events, hook }
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

describe('construction and context APIs', () => {
  it('assigns an auto agent id and keeps custom ids', () => {
    const a = new Agent({ model: fakeModel([]) })
    const b = new Agent({ model: fakeModel([]), id: 'custom' })
    expect(a.id).toMatch(/^agent-\d+$/)
    expect(b.id).toBe('custom')
  })

  it('runs a simple conversation and commits user + assistant messages', async () => {
    const model = fakeModel([reply('hello there')])
    const agent = new Agent({ model, systemPrompt: 'You are helpful.', instructions: ['Be terse.'] })
    const message = await agent.run('hi')
    expect(message.role).toBe('assistant')
    expect(message.content).toBe('hello there')
    expect(agent.messages().map(m => m.role)).toEqual(['user', 'assistant'])
    const request = model.requests[0]!
    expect(request.systemPrompt).toContain('You are helpful.')
    expect(request.systemPrompt).toContain('Additional instructions:\nBe terse.')
    expect(request.agentId).toBe(agent.id)
  })

  it('sends each tool descriptor with its effective risk to the model', async () => {
    const model = fakeModel([reply('ok')])
    const explicit = defineTool({
      name: 'write_file',
      description: 'writes',
      risk: 'write',
      execute: () => 'ok',
    })
    const viaSafety = defineTool({
      name: 'drop_table',
      description: 'drops',
      safety: { risk: 'destructive' },
      execute: () => 'ok',
    })
    const unlabeled = defineTool({ name: 'read_file', description: 'reads', execute: () => 'ok' })
    const conflicting = defineTool({
      name: 'mixed',
      description: 'declares both',
      risk: 'read',
      safety: { risk: 'destructive' },
      execute: () => 'ok',
    })
    const agent = new Agent({ model, tools: [explicit, viaSafety, unlabeled, conflicting] })
    await agent.run('hi')
    expect(model.requests[0]!.tools?.map(t => [t.name, t.risk])).toEqual([
      ['write_file', 'write'],
      ['drop_table', 'destructive'],
      ['read_file', 'unspecified'],
      // safety.risk wins over the top-level risk, matching Go's precedence.
      ['mixed', 'destructive'],
    ])
  })

  it('rejects mutually exclusive compact config at construction', () => {
    let caught: unknown
    try {
      void new Agent({
        model: fakeModel([]),
        compact: { maxTokens: 100, threshold: 0.5, triggerTokens: 50 },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AgentError)
    expect((caught as AgentError).category).toBe('config')
    expect((caught as AgentError).code).toBe('config')
  })

  it('accepts a Message as run input', async () => {
    const model = fakeModel([reply('ok')])
    const agent = new Agent({ model })
    await agent.run({ role: 'user', content: 'structured input' })
    expect(agent.messages()[0]).toMatchObject({ role: 'user', content: 'structured input' })
  })

  it('appendMessage/messages/reset manage a deep-copied context', () => {
    const agent = new Agent({ model: fakeModel([]) })
    const source: Message = { role: 'user', content: 'kept', metadata: { nested: { value: 1 } } }
    agent.appendMessage(source)
    ;(source.metadata!['nested'] as { value: number }).value = 2
    const copy = agent.messages()
    expect((copy[0]!.metadata!['nested'] as { value: number }).value).toBe(1)
    ;(copy[0]!.metadata!['nested'] as { value: number }).value = 3
    expect((agent.messages()[0]!.metadata!['nested'] as { value: number }).value).toBe(1)
    agent.reset()
    expect(agent.messages()).toEqual([])
  })

  it('snapshot/restore round-trips context between agents', async () => {
    const agent = new Agent({ model: fakeModel([reply('first')]) })
    await agent.run('hello')
    const snapshot = agent.snapshot()
    const other = new Agent({ model: fakeModel([]) })
    other.restore(snapshot)
    expect(other.messages()).toEqual(agent.messages())
    expect(() => other.restore({ schemaVersion: 2, messages: [{ role: 'nope' } as unknown as Message] })).toThrow()
  })

  it('fork copies context and registries without sharing history', async () => {
    const model = fakeModel([reply('one'), reply('two')])
    const servers = [{ name: 'srv', transport: 'http' as const, url: 'http://x' }]
    const agent = new Agent({
      model,
      tools: [echoTool()],
      skills: [{ name: 'style', instructions: 'be stylish' }],
      mcpServers: servers,
    })
    agent.activateSkill('style')
    await agent.run('hello')
    const forked = agent.fork('forked-id')
    expect(forked.id).toBe('forked-id')
    expect(forked.messages()).toEqual(agent.messages())
    forked.appendMessage({ role: 'user', content: 'only in fork' })
    expect(agent.messages()).toHaveLength(2)
    expect(forked.hasTool('echo')).toBe(true)
    expect(forked.activeSkills().map(s => s.name)).toEqual(['style'])
    expect(forked.mcpServers()).toEqual(servers)
    forked.mcpServers()[0]!.url = 'http://mutated'
    expect(agent.mcpServers()).toEqual(servers)
  })

  it('activeSkills returns persistent activations in registration order, as copies', async () => {
    const skills: Skill[] = [
      { name: 'first', instructions: 'a', triggerPhrases: ['deploy'] },
      { name: 'second', instructions: 'b' },
      { name: 'third', instructions: 'c' },
    ]
    const model = fakeModel([reply('done')])
    const agent = new Agent({ model, skills })
    expect(agent.activeSkills()).toEqual([])
    agent.activateSkill('third')
    agent.activateSkill('first')
    expect(agent.activeSkills().map(s => s.name)).toEqual(['first', 'third'])
    // Run-scoped, inline, and implicit activations never become persistent.
    await agent.run('deploy +second now', { skills: ['second'] })
    expect(agent.activeSkills().map(s => s.name)).toEqual(['first', 'third'])
    // Returned skills are copies: mutating them does not affect the registry.
    const copies = agent.activeSkills()
    copies[0]!.triggerPhrases!.push('mutated')
    copies.pop()
    expect(agent.activeSkills().map(s => s.name)).toEqual(['first', 'third'])
    expect(agent.activeSkills()[0]!.triggerPhrases).toEqual(['deploy'])
    agent.deactivateSkill('first')
    expect(agent.activeSkills().map(s => s.name)).toEqual(['third'])
  })

  it('hasTool reports registered tools and trims the given name', () => {
    const agent = new Agent({ model: fakeModel([]), tools: [echoTool()] })
    expect(agent.hasTool('echo')).toBe(true)
    expect(agent.hasTool(' echo ')).toBe(true)
    expect(agent.hasTool('missing')).toBe(false)
  })

  it('mcpServers returns a deep copy of the configured metadata', () => {
    const servers = [{ name: 'srv', transport: 'stdio' as const, command: 'run-mcp' }]
    const agent = new Agent({ model: fakeModel([]), mcpServers: servers })
    expect(agent.mcpServers()).toEqual(servers)
    const copy = agent.mcpServers()
    copy[0]!.command = 'mutated'
    copy.push({ name: 'extra', transport: 'stdio', command: 'x' })
    expect(agent.mcpServers()).toEqual(servers)
    expect(new Agent({ model: fakeModel([]) }).mcpServers()).toEqual([])
  })

  it('activateSkill/deactivateSkill/hasSkill manage persistent skills', async () => {
    const skill: Skill = { name: 'style', instructions: 'be stylish' }
    const model = fakeModel([reply('a'), reply('b')])
    const { observations, observer } = recordingObserver()
    const agent = new Agent({ model, skills: [skill], observer })
    expect(agent.hasSkill('style')).toBe(true)
    expect(agent.hasSkill('missing')).toBe(false)
    expect(() => agent.activateSkill('missing')).toThrow(AgentError)
    agent.activateSkill('style')
    await agent.run('plain input')
    expect(observations.filter(o => o.type === 'skill_activated').map(o => o.skillName)).toEqual(['style'])
    expect(model.requests[0]!.systemPrompt).toContain('Active skills:')
    expect(model.requests[0]!.activeSkills?.map(s => s.name)).toEqual(['style'])
    agent.deactivateSkill('style')
    await agent.run('plain input')
    expect(model.requests[1]!.activeSkills).toBeUndefined()
  })

  it('strips registered inline skill markers from the committed user message', async () => {
    const model = fakeModel([reply('done')])
    const agent = new Agent({ model, skills: [{ name: 'fmt', instructions: 'format well' }] })
    await agent.run('+fmt make it nice')
    expect(agent.messages()[0]!.content).toBe('make it nice')
    expect(model.requests[0]!.messages[0]!.content).toBe('make it nice')
  })

  it('leaves unknown inline markers in the input', async () => {
    const model = fakeModel([reply('done')])
    const agent = new Agent({ model })
    await agent.run('+unknown keep this')
    expect(agent.messages()[0]!.content).toBe('+unknown keep this')
  })
})

describe('invariant 1: per-run order and prechecks', () => {
  it('fails capability precheck before appending the user message', async () => {
    const base = fakeModel([reply('never')])
    const model: Model = { ...base, capabilities: () => [] } as Model
    const agent = new Agent({ model, tools: [echoTool()] })
    await expect(agent.run('hi')).rejects.toMatchObject({ code: 'capability_mismatch' })
    expect(agent.messages()).toEqual([])
  })

  it('requires mcp_server_metadata when MCP servers are configured', async () => {
    const base = fakeModel([reply('never')])
    const model: Model = { ...base, capabilities: () => ['tools'] } as Model
    const agent = new Agent({ model, mcpServers: [{ name: 'srv', transport: 'http', url: 'http://x' }] })
    const error = await agent.run('hi').catch(e => e)
    expect(AgentError.is(error, 'capability_mismatch')).toBe(true)
    expect((error as { missing: string[] }).missing).toContain('mcp_server_metadata')
  })

  it('fails the runStream capability precheck before appending the user message', async () => {
    const base = fakeStreamModel([])
    const model = { ...base, capabilities: () => ['streaming'] } as StreamModel
    const agent = new Agent({ model, tools: [echoTool()] })
    await expect(collect(agent.runStream('hi'))).rejects.toMatchObject({ code: 'capability_mismatch' })
    expect(agent.messages()).toEqual([])
  })

  it('fails the run on an unknown explicit run skill, after the user message was appended', async () => {
    const model = fakeModel([reply('never')])
    const agent = new Agent({ model })
    await expect(agent.run('hi', { skills: ['nope'] })).rejects.toMatchObject({ code: 'config' })
    expect(agent.messages()).toHaveLength(1)
    expect(model.requests).toHaveLength(0)
  })

  it('emits skill_activated per active skill in resolution order', async () => {
    const skills: Skill[] = [
      { name: 'implicit', instructions: 'i', triggerPhrases: ['deploy'] },
      { name: 'persistent', instructions: 'p' },
      { name: 'explicit', instructions: 'e' },
      { name: 'inline', instructions: 'm' },
    ]
    const model = fakeModel([reply('done')])
    const { observations, observer } = recordingObserver()
    const agent = new Agent({ model, skills, observer })
    agent.activateSkill('persistent')
    await agent.run('deploy +inline now', { skills: ['explicit'] })
    const activated = observations.filter(o => o.type === 'skill_activated').map(o => o.skillName)
    expect(activated).toEqual(['persistent', 'explicit', 'inline', 'implicit'])
    expect(agent.messages()[0]!.content).toBe('deploy now')
  })

  it('follows the full per-run event order including compaction', async () => {
    const compactor: Compactor = messages => messages
    const model = fakeModel([toolReply([toolCall('c1', 'echo')]), reply('done')])
    const { observations, observer } = recordingObserver()
    const agent = new Agent({
      model,
      tools: [echoTool()],
      skills: [{ name: 's', instructions: 'i', triggerPhrases: ['hello'] }],
      observer,
      compact: { maxTokens: 10 },
      compactor,
      tokenCounter: () => 100,
    })
    await agent.run('hello')
    expect(observations.map(o => o.type)).toEqual([
      'skill_activated',
      'before_compact',
      'after_compact',
      'before_model',
      'after_model',
      'before_approval',
      'after_approval',
      'before_tool',
      'after_tool',
      'before_compact',
      'after_compact',
      'before_model',
      'after_model',
    ])
  })

  it('leaves context untouched when the runStream streaming precheck fails', async () => {
    const model = fakeModel([reply('never')])
    const agent = new Agent({ model })
    const stream = agent.runStream('hi')
    await expect(collect(stream)).rejects.toMatchObject({ code: 'streaming_unsupported' })
    expect(agent.messages()).toEqual([])
  })
})

describe('invariant 2: serialized runs', () => {
  it('queues overlapping runs FIFO', async () => {
    const gate = deferred()
    const order: string[] = []
    const model = fakeModel([
      async () => {
        order.push('m1-start')
        await gate.promise
        order.push('m1-end')
        return reply('one')
      },
      async () => {
        order.push('m2-start')
        return reply('two')
      },
    ])
    const agent = new Agent({ model })
    const p1 = agent.run('first')
    const p2 = agent.run('second')
    await tick()
    expect(order).toEqual(['m1-start'])
    gate.resolve()
    expect((await p1).content).toBe('one')
    expect((await p2).content).toBe('two')
    expect(order).toEqual(['m1-start', 'm1-end', 'm2-start'])
  })

  it('rejects a queued run with run_acquire when its signal aborts before acquiring', async () => {
    const gate = deferred()
    const model = fakeModel([
      async () => {
        await gate.promise
        return reply('one')
      },
    ])
    const agent = new Agent({ model })
    const p1 = agent.run('first')
    const controller = new AbortController()
    const p2 = agent.run('second', { signal: controller.signal })
    await tick()
    controller.abort()
    await expect(p2).rejects.toMatchObject({ code: 'run_acquire' })
    gate.resolve()
    await p1
    expect(agent.messages().filter(m => m.role === 'user')).toHaveLength(1)
  })

  it('rejects with run_acquire when the signal is already aborted', async () => {
    const agent = new Agent({ model: fakeModel([reply('never')]) })
    const controller = new AbortController()
    controller.abort()
    await expect(agent.run('hi', { signal: controller.signal })).rejects.toMatchObject({ code: 'run_acquire' })
  })

  it('fails a re-entrant run from inside a tool with run_active instead of deadlocking', async () => {
    let agent!: Agent
    let inner: unknown
    const reenter = defineTool({
      name: 'reenter',
      description: 'calls the agent again',
      execute: async (_args, context) => {
        try {
          await agent.run('again', { signal: context.signal })
        } catch (error) {
          inner = error
        }
        return 'done'
      },
    })
    const model = fakeModel([toolReply([toolCall('1', 'reenter')]), reply('final')])
    agent = new Agent({ model, tools: [reenter] })
    const result = await agent.run('go')
    expect(result.content).toBe('final')
    expect(AgentError.is(inner, 'run_active')).toBe(true)
  })

  it('fails a re-entrant run from inside a timed tool with run_active instead of stalling out the timeout', async () => {
    let agent!: Agent
    let inner: unknown
    const started = Date.now()
    const reenter = defineTool({
      name: 'reenter',
      description: 'calls the agent again from a timed execution',
      // The timer swaps in a derived tool-facing signal; re-entrancy
      // detection must recognize it just like the raw run signal.
      safety: { timeoutMs: 60_000 },
      execute: async (_args, context) => {
        try {
          await agent.run('again', { signal: context.signal })
        } catch (error) {
          inner = error
        }
        return 'done'
      },
    })
    const model = fakeModel([toolReply([toolCall('1', 'reenter')]), reply('final')])
    agent = new Agent({ model, tools: [reenter] })
    const result = await agent.run('go')
    expect(result.content).toBe('final')
    expect(AgentError.is(inner, 'run_active')).toBe(true)
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  it('fails a re-entrant run from inside a hook with run_active via event.signal', async () => {
    let agent!: Agent
    let inner: unknown
    const hook: Hook = async event => {
      if (event.type !== 'before_model' || inner !== undefined) return
      expect(event.signal).toBeDefined()
      try {
        await agent.run('again', { signal: event.signal! })
      } catch (error) {
        inner = error
      }
    }
    agent = new Agent({ model: fakeModel([reply('final')]), hooks: [hook] })
    const result = await agent.run('go')
    expect(result.content).toBe('final')
    expect(AgentError.is(inner, 'run_active')).toBe(true)
  })

  it('exposes the run signal to hooks but never to observations', async () => {
    const observations: Observation[] = []
    const signals: Array<AbortSignal | undefined> = []
    const hook: Hook = event => {
      signals.push(event.signal)
    }
    const agent = new Agent({
      model: fakeModel([reply('ok')]),
      hooks: [hook],
      observer: observation => observations.push(observation),
    })
    await agent.run('go')
    expect(signals.length).toBeGreaterThan(0)
    expect(signals.every(signal => signal instanceof AbortSignal)).toBe(true)
    for (const observation of observations) {
      expect('signal' in observation).toBe(false)
    }
  })

  it('holds the run slot for the entire stream lifetime', async () => {
    const model = fakeStreamModel([
      [
        { type: 'delta', delta: 'a' },
        { type: 'done', message: { role: 'assistant', content: 'a' } },
      ],
    ])
    const agent = new Agent({ model })
    const stream = agent.runStream('s')
    const iterator = stream[Symbol.asyncIterator]()
    await iterator.next() // first delta: stream is live, slot held
    let runDone = false
    const queued = agent.run('r').then(message => {
      runDone = true
      return message
    })
    await tick()
    expect(runDone).toBe(false)
    expect(model.requests).toHaveLength(1)
    await iterator.next() // done event
    await iterator.next() // generator completion releases the slot
    expect((await queued).content).toBe('generated')
    expect(runDone).toBe(true)
  })
})

describe('invariant 3: 1-based rounds and maxToolRounds', () => {
  it('fails with max_tool_rounds_exceeded and does not commit the overflowing assistant message', async () => {
    const model = fakeModel([
      toolReply([toolCall('1', 'echo')]),
      toolReply([toolCall('2', 'echo')]),
      reply('never'),
    ])
    const agent = new Agent({ model, tools: [echoTool()], maxToolRounds: 1 })
    await expect(agent.run('hi')).rejects.toMatchObject({ code: 'max_tool_rounds_exceeded' })
    const messages = agent.messages()
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool'])
    expect(messages[1]!.toolCalls?.[0]?.id).toBe('1')
  })

  it('defaults to 4 tool rounds', async () => {
    const steps: ModelStep[] = []
    for (let i = 0; i < 6; i++) steps.push(toolReply([toolCall(`c${i}`, 'echo')]))
    const model = fakeModel(steps)
    const agent = new Agent({ model, tools: [echoTool()] })
    await expect(agent.run('hi')).rejects.toMatchObject({ code: 'max_tool_rounds_exceeded' })
    expect(model.requests).toHaveLength(5)
  })
})

describe('invariant 4: per-round history and sequential tool execution', () => {
  it('appends assistant tool-call message then tool results in call order, sequentially', async () => {
    const timeline: string[] = []
    const slow = defineTool({
      name: 'slow',
      description: 'slow tool',
      execute: async () => {
        timeline.push('slow-start')
        await sleep(20)
        timeline.push('slow-end')
        return 'S'
      },
    })
    const fast = defineTool({
      name: 'fast',
      description: 'fast tool',
      execute: () => {
        timeline.push('fast-start')
        return 'F'
      },
    })
    const model = fakeModel([toolReply([toolCall('a', 'slow'), toolCall('b', 'fast')]), reply('done')])
    const agent = new Agent({ model, tools: [slow, fast] })
    await agent.run('hi')
    expect(timeline).toEqual(['slow-start', 'slow-end', 'fast-start'])
    const messages = agent.messages()
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant'])
    expect(messages[2]).toMatchObject({ toolCallId: 'a', content: 'S' })
    expect(messages[3]).toMatchObject({ toolCallId: 'b', content: 'F' })
    const secondRequest = model.requests[1]!
    expect(secondRequest.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'tool'])
  })
})

describe('invariant 5: tool pipeline per call', () => {
  it('emits the full pipeline event sequence with redacted approval calls and full tool calls', async () => {
    const { events, hook } = recordingHook()
    const model = fakeModel([toolReply([toolCall('c1', 'echo', { x: 1 })]), reply('done')])
    const agent = new Agent({ model, tools: [echoTool()], hooks: [hook] })
    await agent.run('hi')
    expect(events.map(e => e.type)).toEqual([
      'before_model',
      'after_model',
      'before_approval',
      'after_approval',
      'before_tool',
      'after_tool',
      'before_model',
      'after_model',
    ])
    const beforeApproval = events.find(e => e.type === 'before_approval')!
    expect(beforeApproval.toolCall).toEqual({ id: 'c1', name: 'echo', arguments: {} })
    const afterApproval = events.find(e => e.type === 'after_approval')!
    expect(afterApproval.approved).toBe(true)
    expect(afterApproval.toolCall).toEqual({ id: 'c1', name: 'echo', arguments: {} })
    const beforeTool = events.find(e => e.type === 'before_tool')!
    expect(beforeTool.toolCall).toEqual({ id: 'c1', name: 'echo', arguments: { x: 1 } })
    const afterTool = events.find(e => e.type === 'after_tool')!
    expect(afterTool.toolResult?.content).toBe('echo:{"x":1}')
    expect(afterTool.toolTiming).toBeDefined()
    expect(afterTool.toolName).toBe('echo')
    expect(afterTool.toolSchemaHash).toMatch(/^sha256:/)
  })

  it('emits after_approval and after_tool with the error on denial', async () => {
    const { events, hook } = recordingHook()
    const model = fakeModel([toolReply([toolCall('c1', 'echo')])])
    const agent = new Agent({ model, tools: [echoTool()], hooks: [hook], approvalPolicy: denyAllApproval })
    await expect(agent.run('hi')).rejects.toMatchObject({ code: 'approval_denied' })
    expect(events.map(e => e.type)).toEqual([
      'before_model',
      'after_model',
      'before_approval',
      'after_approval',
      'after_tool',
    ])
    const afterApproval = events.find(e => e.type === 'after_approval')!
    expect(afterApproval.approved).toBe(false)
    expect(afterApproval.approvalReason).toBeTruthy()
    expect(afterApproval.error).toBeDefined()
    const afterTool = events.find(e => e.type === 'after_tool')!
    expect(afterTool.error).toBeDefined()
    expect(afterTool.toolTiming).toBeDefined()
  })
})

describe('invariant 6: terminal vs feedback tool failures', () => {
  it('aborts the run when approval is denied', async () => {
    const model = fakeModel([toolReply([toolCall('c1', 'echo')]), reply('never')])
    const agent = new Agent({ model, tools: [echoTool()], approvalPolicy: denyAllApproval })
    await expect(agent.run('hi')).rejects.toMatchObject({ code: 'approval_denied', category: 'approval' })
  })

  it('aborts the run when a hook throws', async () => {
    const hook: Hook = event => {
      if (event.type === 'before_tool') throw new Error('vetoed')
    }
    const model = fakeModel([toolReply([toolCall('c1', 'echo')]), reply('never')])
    const agent = new Agent({ model, tools: [echoTool()], hooks: [hook] })
    await expect(agent.run('hi')).rejects.toMatchObject({ code: 'hook_rejected', category: 'hook' })
  })

  it('turns tool_not_found into feedback and continues', async () => {
    const model = fakeModel([toolReply([toolCall('c1', 'missing')]), reply('recovered')])
    const agent = new Agent({ model, tools: [echoTool()] })
    const result = await agent.run('hi')
    expect(result.content).toBe('recovered')
    const feedback = model.requests[1]!.messages.at(-1)!
    expect(feedback.role).toBe('tool')
    expect(feedback.toolCallId).toBe('c1')
    expect(feedback.content).toMatch(/^Tool call failed: .*\. Fix the arguments or choose another approach\.$/)
  })

  it('turns validation failures into feedback and continues', async () => {
    const typed = defineTool({
      name: 'typed',
      description: 'strict schema',
      parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
      execute: () => 'never',
    })
    const model = fakeModel([toolReply([toolCall('c1', 'typed', { x: 5 })]), reply('recovered')])
    const agent = new Agent({ model, tools: [typed] })
    const result = await agent.run('hi')
    expect(result.content).toBe('recovered')
    const feedback = agent.messages()[2]!
    expect(feedback.role).toBe('tool')
    expect(feedback.content).toContain('Tool call failed:')
  })

  it('turns tool execution errors into feedback and continues', async () => {
    const failing = defineTool({
      name: 'failing',
      description: 'always throws',
      execute: () => {
        throw new Error('kaboom')
      },
    })
    const model = fakeModel([toolReply([toolCall('c1', 'failing')]), reply('recovered')])
    const agent = new Agent({ model, tools: [failing] })
    const result = await agent.run('hi')
    expect(result.content).toBe('recovered')
    expect(agent.messages()[2]!.content).toContain('kaboom')
  })

  it('turns tool timeouts into feedback and continues', async () => {
    const slow = defineTool({
      name: 'slow',
      description: 'sleeps too long',
      safety: { timeoutMs: 20 },
      execute: () => new Promise<string>(resolve => setTimeout(() => resolve('late'), 200)),
    })
    const model = fakeModel([toolReply([toolCall('c1', 'slow')]), reply('recovered')])
    const agent = new Agent({ model, tools: [slow] })
    const result = await agent.run('hi')
    expect(result.content).toBe('recovered')
    expect(agent.messages()[2]!.content).toContain('timed out')
  })

  it('turns tool_result_too_large into feedback and continues', async () => {
    const big = defineTool({
      name: 'big',
      description: 'returns more than the limit',
      safety: { maxResultBytes: 4 },
      execute: () => 'hello world',
    })
    const model = fakeModel([toolReply([toolCall('c1', 'big')]), reply('recovered')])
    const agent = new Agent({ model, tools: [big] })
    const result = await agent.run('hi')
    expect(result.content).toBe('recovered')
    const feedback = agent.messages()[2]!
    expect(feedback.role).toBe('tool')
    expect(feedback.content).toMatch(/^Tool call failed: .*\. Fix the arguments or choose another approach\.$/)
    expect(feedback.content).toContain('exceeds')
  })

  it('turns tool_concurrency_limit_exceeded into feedback and continues', async () => {
    // The first call times out but never settles, so it holds the agent's
    // shared limiter slot; the second call trips the concurrency limit.
    const stuck = defineTool({
      name: 'stuck',
      description: 'never settles',
      safety: { maxConcurrency: 1, timeoutMs: 20 },
      execute: () => new Promise<string>(() => {}),
    })
    const model = fakeModel([
      toolReply([toolCall('c1', 'stuck')]),
      toolReply([toolCall('c2', 'stuck')]),
      reply('recovered'),
    ])
    const agent = new Agent({ model, tools: [stuck] })
    const result = await agent.run('hi')
    expect(result.content).toBe('recovered')
    const feedback = agent.messages().filter(message => message.role === 'tool')
    expect(feedback[0]!.content).toContain('timed out')
    expect(feedback[1]!.content).toContain('max concurrency')
    expect(feedback[1]!.content).toMatch(/^Tool call failed: .*\. Fix the arguments or choose another approach\.$/)
  })

  it('treats any tool error as terminal once the run signal is aborted', async () => {
    const controller = new AbortController()
    const boom = defineTool({
      name: 'boom',
      description: 'aborts then throws',
      execute: () => {
        controller.abort()
        throw new Error('boom')
      },
    })
    const model = fakeModel([toolReply([toolCall('c1', 'boom')]), reply('never')])
    const agent = new Agent({ model, tools: [boom] })
    await expect(agent.run('hi', { signal: controller.signal })).rejects.toMatchObject({ code: 'aborted' })
  })
})

describe('invariant 7: event emission rules', () => {
  it('emits after_model with the error attached when the model fails', async () => {
    const model = fakeModel([
      () => {
        throw new Error('provider down')
      },
    ])
    const { observations, observer } = recordingObserver()
    const agent = new Agent({ model, observer })
    await expect(agent.run('hi')).rejects.toMatchObject({ code: 'model_error', category: 'model' })
    const afterModel = observations.find(o => o.type === 'after_model')!
    expect(afterModel.failed).toBe(true)
    expect(afterModel.errorCategory).toBe('model')
    expect(afterModel.durationMs).toBeGreaterThan(0)
    expect(afterModel.estimatedTokens).toBeGreaterThan(0)
  })

  it('notifies the observer before hooks for every event', async () => {
    const log: string[] = []
    const observer: Observer = o => {
      log.push(`observer:${o.type}`)
    }
    const hook: Hook = e => {
      log.push(`hook:${e.type}`)
    }
    const agent = new Agent({ model: fakeModel([reply('done')]), observer, hooks: [hook] })
    await agent.run('hi')
    expect(log).toEqual(['observer:before_model', 'hook:before_model', 'observer:after_model', 'hook:after_model'])
  })

  it('notifies the observer before hooks across tool, skill, and compaction events', async () => {
    const log: string[] = []
    const observer: Observer = o => {
      log.push(`observer:${o.type}`)
    }
    const hook: Hook = e => {
      log.push(`hook:${e.type}`)
    }
    const compactor: Compactor = messages => messages
    const agent = new Agent({
      model: fakeModel([toolReply([toolCall('c1', 'echo')]), reply('done')]),
      tools: [echoTool()],
      skills: [{ name: 'style', instructions: 'be stylish' }],
      compact: { maxTokens: 10 },
      compactor,
      tokenCounter: () => 100,
      observer,
      hooks: [hook],
    })
    await agent.run('hi', { skills: ['style'] })
    const seen = new Set(log.map(entry => entry.split(':')[1]))
    for (const type of [
      'skill_activated',
      'before_compact',
      'after_compact',
      'before_model',
      'after_model',
      'before_approval',
      'after_approval',
      'before_tool',
      'after_tool',
    ]) {
      expect(seen).toContain(type)
    }
    // Every hook notification is immediately preceded by its observer twin.
    log.forEach((entry, index) => {
      if (entry.startsWith('hook:')) {
        expect(log[index - 1]).toBe(`observer:${entry.slice('hook:'.length)}`)
      }
    })
  })

  it('notifies the observer before hooks for subagent_message on spawn', async () => {
    const log: string[] = []
    const observer: Observer = o => {
      log.push(`observer:${o.type}`)
    }
    const hook: Hook = e => {
      log.push(`hook:${e.type}`)
    }
    const parent = new Agent({ model: fakeModel([]), observer, hooks: [hook] })
    parent.spawnSubagent()
    expect(log.indexOf('observer:subagent_message')).toBeGreaterThanOrEqual(0)
    expect(log.indexOf('observer:subagent_message')).toBeLessThan(log.indexOf('hook:subagent_message'))
  })

  it('swallows observer exceptions', async () => {
    const observer: Observer = () => {
      throw new Error('observer bug')
    }
    const agent = new Agent({ model: fakeModel([reply('done')]), observer })
    await expect(agent.run('hi')).resolves.toMatchObject({ content: 'done' })
  })

  it('aborts the run when an async hook rejects', async () => {
    const hook: Hook = async event => {
      if (event.type === 'after_model') throw new Error('async veto')
    }
    const agent = new Agent({ model: fakeModel([reply('done')]), hooks: [hook] })
    await expect(agent.run('hi')).rejects.toMatchObject({ code: 'hook_rejected' })
  })

  it('emits stream lifecycle observations only when streamObservations is set, observer-only', async () => {
    // Two deltas so a per-delta stream_first_delta emission would fail the
    // exact-sequence assertion below.
    const rounds = (): StreamRound[] => [
      [
        { type: 'delta', delta: 'hi ' },
        { type: 'delta', delta: 'there' },
        { type: 'done', message: { role: 'assistant', content: 'hi there' } },
      ],
    ]
    const { observations: withFlag, observer: observerA } = recordingObserver()
    const hookRecorder = recordingHook()
    const agentA = new Agent({ model: fakeStreamModel(rounds()), observer: observerA, hooks: [hookRecorder.hook] })
    await agentA.runStream('hi', { streamObservations: true }).finalMessage()
    const streamTypes = withFlag.filter(o => o.type.startsWith('stream_')).map(o => o.type)
    expect(streamTypes).toEqual(['stream_start', 'stream_first_delta', 'stream_done'])
    expect(hookRecorder.events.some(e => e.type.startsWith('stream_'))).toBe(false)
    const firstDelta = withFlag.find(o => o.type === 'stream_first_delta')!
    expect(firstDelta.streamTelemetry?.deltaCount).toBe(1)
    const streamDone = withFlag.find(o => o.type === 'stream_done')!
    expect(streamDone.streamTelemetry?.deltaCount).toBe(2)
    expect(streamDone.streamTelemetry?.byteCount).toBe(8)

    const { observations: withoutFlag, observer: observerB } = recordingObserver()
    const agentB = new Agent({ model: fakeStreamModel(rounds()), observer: observerB })
    await agentB.runStream('hi').finalMessage()
    expect(withoutFlag.some(o => o.type.startsWith('stream_'))).toBe(false)
  })

  it('propagates trace context to observations', async () => {
    const { observations, observer } = recordingObserver()
    const agent = new Agent({ model: fakeModel([reply('done')]), observer })
    await agent.run('hi', { traceContext: { traceId: 't-1', spanId: 's-1' } })
    const beforeModel = observations.find(o => o.type === 'before_model')!
    expect(beforeModel.traceId).toBe('t-1')
    expect(beforeModel.spanId).toBe('s-1')
  })
})

describe('invariant 8: request-id chaining', () => {
  it('chains default request ids across rounds and parents tool events to the round', async () => {
    const model = fakeModel([toolReply([toolCall('c1', 'echo')]), reply('done')])
    const { observations, observer } = recordingObserver()
    const agent = new Agent({ model, tools: [echoTool()], observer, id: 'a1' })
    await agent.run('hi')
    const beforeModels = observations.filter(o => o.type === 'before_model')
    expect(beforeModels[0]!.requestId).toBe('a1-request-1')
    expect(beforeModels[0]!.parentRequestId).toBeUndefined()
    expect(beforeModels[1]!.requestId).toBe('a1-request-3')
    expect(beforeModels[1]!.parentRequestId).toBe('a1-request-1')
    const afterModels = observations.filter(o => o.type === 'after_model')
    expect(afterModels[0]!.requestId).toBe('a1-request-1')
    expect(afterModels[1]!.requestId).toBe('a1-request-3')
    for (const type of ['before_approval', 'after_approval', 'before_tool', 'after_tool'] as const) {
      const observation = observations.find(o => o.type === type)!
      expect(observation.requestId).toBe('a1-request-2')
      expect(observation.parentRequestId).toBe('a1-request-1')
    }
  })

  it('uses the custom generator and passes safe context', async () => {
    const contexts: RequestIDContext[] = []
    const model = fakeModel([reply('done')])
    const { observations, observer } = recordingObserver()
    const agent = new Agent({
      model,
      observer,
      id: 'gen',
      requestIdGenerator: context => {
        contexts.push(context)
        return `custom-${context.sequence}`
      },
    })
    await agent.run('hi', { runId: 'run-9' })
    expect(observations.find(o => o.type === 'before_model')!.requestId).toBe('custom-1')
    expect(contexts[0]).toMatchObject({
      agentId: 'gen',
      runId: 'run-9',
      eventType: 'before_model',
      operation: 'model.generate',
      sequence: 1,
      round: 1,
    })
  })

  it('falls back to the default id when the generator returns blank or throws', async () => {
    const blankModel = fakeModel([reply('done')])
    const { observations: blankObs, observer: blankObserver } = recordingObserver()
    const blankAgent = new Agent({ model: blankModel, observer: blankObserver, id: 'b1', requestIdGenerator: () => '   ' })
    await blankAgent.run('hi')
    expect(blankObs.find(o => o.type === 'before_model')!.requestId).toBe('b1-request-1')

    const throwingModel = fakeModel([reply('done')])
    const { observations: throwObs, observer: throwObserver } = recordingObserver()
    const throwingAgent = new Agent({
      model: throwingModel,
      observer: throwObserver,
      id: 't1',
      requestIdGenerator: () => {
        throw new Error('generator bug')
      },
    })
    await throwingAgent.run('hi')
    expect(throwObs.find(o => o.type === 'before_model')!.requestId).toBe('t1-request-1')
  })
})

describe('invariant 9: compaction', () => {
  it('compacts after the user message append and replaces the whole history', async () => {
    const compactor: Compactor = () => [{ role: 'system', content: 'SUMMARY' }]
    const model = fakeModel([reply('done')])
    const { observations, observer } = recordingObserver()
    const agent = new Agent({ model, compact: { maxTokens: 10 }, compactor, tokenCounter: () => 100, observer })
    await agent.run('hi')
    const types = observations.map(o => o.type)
    expect(types.indexOf('before_compact')).toBeLessThan(types.indexOf('before_model'))
    expect(types.indexOf('after_compact')).toBeLessThan(types.indexOf('before_model'))
    expect(model.requests[0]!.messages).toEqual([{ role: 'system', content: 'SUMMARY' }])
  })

  it('checks compaction again after each tool round', async () => {
    let calls = 0
    const compactor: Compactor = messages => {
      calls += 1
      return messages
    }
    const model = fakeModel([toolReply([toolCall('c1', 'echo')]), reply('done')])
    const agent = new Agent({
      model,
      tools: [echoTool()],
      compact: { maxTokens: 10 },
      compactor,
      tokenCounter: () => 100,
    })
    await agent.run('hi')
    expect(calls).toBe(2)
  })

  it('defaults to the summary compactor when compact.maxTokens is set without a compactor', async () => {
    const model = fakeModel([reply('done')])
    const agent = new Agent({ model, compact: { maxTokens: 10, keepLast: 1 }, tokenCounter: () => 100 })
    agent.appendMessage({ role: 'user', content: 'older one' })
    agent.appendMessage({ role: 'assistant', content: 'older two' })
    await agent.run('newest')
    expect(model.requests[0]!.messages[0]!.content).toContain('Conversation compacted:')
  })

  it('aborts the run with category compact when the compactor fails', async () => {
    const compactor: Compactor = () => {
      throw new Error('cannot compact')
    }
    const model = fakeModel([reply('never')])
    const { observations, observer } = recordingObserver()
    const agent = new Agent({ model, compact: { maxTokens: 10 }, compactor, tokenCounter: () => 100, observer })
    await expect(agent.run('hi')).rejects.toMatchObject({ code: 'compact_failed', category: 'compact' })
    const afterCompact = observations.find(o => o.type === 'after_compact')!
    expect(afterCompact.failed).toBe(true)
  })

  it('never compacts when the gate is closed', async () => {
    let calls = 0
    const compactor: Compactor = messages => {
      calls += 1
      return messages
    }
    const model = fakeModel([reply('done')])
    const agent = new Agent({ model, compactor, tokenCounter: () => 100 })
    await agent.run('hi')
    expect(calls).toBe(0)
  })
})

describe('invariant 10: streaming', () => {
  it('forwards deltas, yields done first, and commits after the yield resumes', async () => {
    const model = fakeStreamModel([
      [
        { type: 'delta', delta: 'Hel' },
        { type: 'delta', delta: 'lo' },
        { type: 'done', message: { role: 'assistant', content: '' }, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
      ],
    ])
    const agent = new Agent({ model })
    const stream = agent.runStream('hi')
    const seen: string[] = []
    let committedAtDone = -1
    for await (const event of stream) {
      seen.push(event.type)
      if (event.type === 'done') {
        committedAtDone = agent.messages().length
        expect(event.message.content).toBe('Hello')
        expect(event.usage?.totalTokens).toBe(3)
      }
    }
    expect(seen).toEqual(['delta', 'delta', 'done'])
    expect(committedAtDone).toBe(1)
    expect(agent.messages().map(m => m.role)).toEqual(['user', 'assistant'])
    expect(agent.messages()[1]!.content).toBe('Hello')
    await expect(stream.finalMessage()).resolves.toMatchObject({ content: 'Hello' })
  })

  it('swallows the tool-call done, runs tools, and yields only the final done', async () => {
    const model = fakeStreamModel([
      [
        { type: 'tool_call_start', toolCall: { id: 'c1', name: 'echo', index: 0 } },
        { type: 'tool_call_done', toolCall: { id: 'c1', name: 'echo', index: 0 } },
        {
          type: 'done',
          message: { role: 'assistant', content: '', toolCalls: [toolCall('c1', 'echo', { x: 1 })] },
        },
      ],
      [
        { type: 'delta', delta: 'final' },
        { type: 'done', message: { role: 'assistant', content: 'final' } },
      ],
    ])
    const agent = new Agent({ model, tools: [echoTool()] })
    const events = await collect(agent.runStream('hi'))
    expect(events.map(e => e.type)).toEqual(['tool_call_start', 'tool_call_done', 'delta', 'done'])
    expect(events.filter(e => e.type === 'done')).toHaveLength(1)
    expect(agent.messages().map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(model.requests).toHaveLength(2)
    expect(model.requests[1]!.messages.at(-1)!.role).toBe('tool')
  })

  it('fails a stream with max_tool_rounds_exceeded without committing the overflowing message', async () => {
    const toolRound = (id: string): StreamEvent[] => [
      { type: 'done', message: { role: 'assistant', content: '', toolCalls: [toolCall(id, 'echo')] } },
    ]
    const model = fakeStreamModel([toolRound('c1'), toolRound('c2')])
    const agent = new Agent({ model, tools: [echoTool()], maxToolRounds: 1 })
    const events = await collect(agent.runStream('hi'))
    const terminal = events.at(-1)!
    expect(terminal.type).toBe('error')
    expect(AgentError.is((terminal as { error: unknown }).error, 'max_tool_rounds_exceeded')).toBe(true)
    expect(events.filter(event => event.type === 'error' || event.type === 'done')).toHaveLength(1)
    // The overflowing round-2 assistant tool-call message was never committed.
    expect(agent.messages().map(m => m.role)).toEqual(['user', 'assistant', 'tool'])
    expect(agent.messages()[1]!.toolCalls?.[0]?.id).toBe('c1')
  })

  it('never persists the assistant message when the consumer breaks before done resumes', async () => {
    const model = fakeStreamModel([
      [
        { type: 'delta', delta: 'x' },
        { type: 'done', message: { role: 'assistant', content: 'x' } },
      ],
    ])
    const agent = new Agent({ model })
    const stream = agent.runStream('hi')
    for await (const event of stream) {
      if (event.type === 'done') break
    }
    expect(agent.messages().map(m => m.role)).toEqual(['user'])
    // the run slot was released by the generator finally
    await expect(agent.run('next')).resolves.toMatchObject({ content: 'generated' })
  })

  it('ends silently on caller abort with no error event', async () => {
    const model = fakeStreamModel([
      async function* (_request, options) {
        yield { type: 'delta', delta: 'partial' } as StreamEvent
        await new Promise<never>((_, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          })
        })
      },
    ])
    const agent = new Agent({ model })
    const stream = agent.runStream('hi')
    const types: string[] = []
    for await (const event of stream) {
      types.push(event.type)
      stream.abort()
    }
    expect(types).toEqual(['delta'])
    expect(agent.messages().map(m => m.role)).toEqual(['user'])
    await expect(stream.finalMessage()).rejects.toMatchObject({ code: 'aborted' })
  })

  it('produces exactly one terminal error event on a mid-stream provider error', async () => {
    const model = fakeStreamModel([
      [
        { type: 'delta', delta: 'x' },
        { type: 'error', error: new Error('mid fail') },
      ],
    ])
    const { observations, observer } = recordingObserver()
    const agent = new Agent({ model, observer })
    const stream = agent.runStream('hi', { streamObservations: true })
    const events = await collect(stream)
    expect(events.map(e => e.type)).toEqual(['delta', 'error'])
    const terminal = events[1] as { type: 'error'; error: unknown }
    expect(AgentError.from(terminal.error)?.category).toBe('model')
    await expect(stream.finalMessage()).rejects.toBe(terminal.error)
    expect(observations.filter(o => o.type === 'stream_error')).toHaveLength(1)
    const afterModel = observations.find(o => o.type === 'after_model')!
    expect(afterModel.failed).toBe(true)
  })

  it('reports decode_error when the provider stream ends without a terminal marker', async () => {
    const model = fakeStreamModel([[{ type: 'delta', delta: 'x' }]])
    const agent = new Agent({ model })
    const events = await collect(agent.runStream('hi'))
    expect(events.map(e => e.type)).toEqual(['delta', 'error'])
    const terminal = events[1] as { type: 'error'; error: unknown }
    expect(AgentError.from(terminal.error)?.modelErrorSubcategory).toBe('decode_error')
  })

  it('yields thinking deltas without committing them to history', async () => {
    const model = fakeStreamModel([
      [
        { type: 'thinking_delta', delta: 'pondering...' },
        { type: 'delta', delta: 'Hi' },
        { type: 'done', message: { role: 'assistant', content: '' } },
      ],
    ])
    const agent = new Agent({ model })
    const events = await collect(agent.runStream('hi'))
    expect(events.map(e => e.type)).toEqual(['thinking_delta', 'delta', 'done'])
    expect(agent.messages()[1]!.content).toBe('Hi')
  })

  it('drains internally when only finalMessage is awaited', async () => {
    const model = fakeStreamModel([
      [
        { type: 'delta', delta: 'all of it' },
        { type: 'done', message: { role: 'assistant', content: 'all of it' } },
      ],
    ])
    const agent = new Agent({ model })
    const message = await agent.runStream('hi').finalMessage()
    expect(message.content).toBe('all of it')
    expect(agent.messages()).toHaveLength(2)
  })

  it('delivers every event to a for-await consumer when finalMessage was requested first', async () => {
    const model = fakeStreamModel([
      [
        { type: 'delta', delta: 'Hel' },
        { type: 'delta', delta: 'lo' },
        { type: 'done', message: { role: 'assistant', content: 'Hello' } },
      ],
    ])
    const agent = new Agent({ model })
    const stream = agent.runStream('hi')
    const final = stream.finalMessage()
    const seen: string[] = []
    for await (const event of stream) seen.push(event.type)
    expect(seen).toEqual(['delta', 'delta', 'done'])
    await expect(final).resolves.toMatchObject({ content: 'Hello' })
    expect(agent.messages().map(m => m.role)).toEqual(['user', 'assistant'])
  })

  it('delivers every event when finalMessage attaches mid-iteration', async () => {
    const model = fakeStreamModel([
      [
        { type: 'delta', delta: 'Hel' },
        { type: 'delta', delta: 'lo' },
        { type: 'done', message: { role: 'assistant', content: 'Hello' } },
      ],
    ])
    const agent = new Agent({ model })
    const stream = agent.runStream('hi')
    const seen: string[] = []
    let final: Promise<Message> | undefined
    for await (const event of stream) {
      seen.push(event.type)
      final ??= stream.finalMessage()
    }
    expect(seen).toEqual(['delta', 'delta', 'done'])
    await expect(final!).resolves.toMatchObject({ content: 'Hello' })
  })

  it('yields nothing to an iterator attached after a finalMessage-only drain', async () => {
    const model = fakeStreamModel([
      [
        { type: 'delta', delta: 'x' },
        { type: 'done', message: { role: 'assistant', content: 'x' } },
      ],
    ])
    const agent = new Agent({ model })
    const stream = agent.runStream('hi')
    await stream.finalMessage()
    await expect(collect(stream)).resolves.toEqual([])
  })

  it('releases the run slot when abort() is called and iteration never resumes', async () => {
    const model = fakeStreamModel([
      async function* (_request, options) {
        yield { type: 'delta', delta: 'partial' } as StreamEvent
        await new Promise<never>((_, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          })
        })
      },
    ])
    const agent = new Agent({ model })
    const stream = agent.runStream('hi')
    const iterator = stream[Symbol.asyncIterator]()
    await iterator.next() // stream is live, slot held
    stream.abort()
    // No further iteration: abort() alone must release the run slot.
    await expect(agent.run('next')).resolves.toMatchObject({ content: 'generated' })
    await expect(stream.finalMessage()).rejects.toMatchObject({ code: 'aborted' })
  })

  it('never starts the run when abort() precedes the first pull', async () => {
    const model = fakeStreamModel([
      [
        { type: 'delta', delta: 'never' },
        { type: 'done', message: { role: 'assistant', content: 'never' } },
      ],
    ])
    const agent = new Agent({ model })
    const stream = agent.runStream('hi')
    stream.abort()
    await expect(collect(stream)).resolves.toEqual([])
    expect(agent.messages()).toEqual([])
    expect(model.requests).toHaveLength(0)
    await expect(agent.run('next')).resolves.toMatchObject({ content: 'generated' })
  })

  it('yields a single terminal error event when round-1 compaction fails', async () => {
    const compactor: Compactor = () => {
      throw new Error('cannot compact')
    }
    const model = fakeStreamModel([
      [
        { type: 'delta', delta: 'never' },
        { type: 'done', message: { role: 'assistant', content: 'never' } },
      ],
    ])
    const agent = new Agent({ model, compact: { maxTokens: 10 }, compactor, tokenCounter: () => 100 })
    const stream = agent.runStream('hi')
    const events = await collect(stream)
    expect(events.map(e => e.type)).toEqual(['error'])
    const terminal = events[0] as { type: 'error'; error: unknown }
    expect(AgentError.is(terminal.error, 'compact_failed')).toBe(true)
    await expect(stream.finalMessage()).rejects.toBe(terminal.error)
    expect(agent.messages().map(m => m.role)).toEqual(['user'])
    expect(model.requests).toHaveLength(0)
  })

  it('surfaces an unknown explicit run skill as the terminal error event', async () => {
    const model = fakeStreamModel([
      [
        { type: 'delta', delta: 'never' },
        { type: 'done', message: { role: 'assistant', content: 'never' } },
      ],
    ])
    const agent = new Agent({ model })
    const stream = agent.runStream('hi', { skills: ['nope'] })
    const events = await collect(stream)
    expect(events.map(e => e.type)).toEqual(['error'])
    const terminal = events[0] as { type: 'error'; error: unknown }
    expect(AgentError.is(terminal.error, 'config')).toBe(true)
    expect(agent.messages()).toHaveLength(1)
    expect(model.requests).toHaveLength(0)
  })

  it('rejects finalMessage with streaming_unsupported for non-stream models', async () => {
    const agent = new Agent({ model: fakeModel([reply('never')]) })
    await expect(agent.runStream('hi').finalMessage()).rejects.toMatchObject({ code: 'streaming_unsupported' })
  })

  it('fails a streaming tool round terminally on approval denial', async () => {
    const model = fakeStreamModel([
      [
        {
          type: 'done',
          message: { role: 'assistant', content: '', toolCalls: [toolCall('c1', 'echo')] },
        },
      ],
    ])
    const agent = new Agent({ model, tools: [echoTool()], approvalPolicy: denyAllApproval })
    const events = await collect(agent.runStream('hi'))
    expect(events.map(e => e.type)).toEqual(['error'])
    const terminal = events[0] as { type: 'error'; error: unknown }
    expect(AgentError.is(terminal.error, 'approval_denied')).toBe(true)
  })
})

describe('invariant 11: abort', () => {
  it('rejects the run with code aborted and keeps the user message', async () => {
    const model = fakeModel([
      (_request, options) =>
        new Promise<ModelResponse>((_, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          })
        }),
    ])
    const agent = new Agent({ model })
    const controller = new AbortController()
    const pending = agent.run('hi', { signal: controller.signal })
    await tick()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'aborted' })
    expect(agent.messages().map(m => m.role)).toEqual(['user'])
  })
})

describe('invariant 12: isolation', () => {
  it('deep-clones run input messages at ingress', async () => {
    const model = fakeModel([reply('done')])
    const agent = new Agent({ model })
    const input: Message = { role: 'user', content: 'hi', metadata: { nested: { value: 1 } } }
    await agent.run(input)
    ;(input.metadata!['nested'] as { value: number }).value = 99
    expect((agent.messages()[0]!.metadata!['nested'] as { value: number }).value).toBe(1)
  })

  it('deep-clones tool result metadata into history', async () => {
    const shared = { flag: 'original' }
    const producing = defineTool({
      name: 'producing',
      description: 'returns shared metadata',
      execute: (_args, context) => ({
        callId: context.call.id,
        name: 'producing',
        content: 'ok',
        metadata: shared,
      }),
    })
    const model = fakeModel([toolReply([toolCall('c1', 'producing')]), reply('done')])
    const agent = new Agent({ model, tools: [producing] })
    await agent.run('hi')
    shared.flag = 'mutated'
    expect(agent.messages()[2]!.metadata).toEqual({ flag: 'original' })
  })

  it('isolates history and the run result from a hook mutating the after_model message', async () => {
    const hook: Hook = event => {
      if (event.type === 'after_model' && event.message !== undefined) {
        event.message.content = 'CORRUPTED BY HOOK'
      }
    }
    const agent = new Agent({ model: fakeModel([reply('clean answer')]), hooks: [hook] })
    const result = await agent.run('go')
    expect(result.content).toBe('clean answer')
    expect(agent.messages().at(-1)?.content).toBe('clean answer')
  })

  it('isolates streaming history and finalMessage from a hook mutating the done message', async () => {
    const hook: Hook = event => {
      if (event.type === 'after_model' && event.message !== undefined) {
        event.message.content = 'CORRUPTED BY HOOK'
      }
    }
    const model = fakeStreamModel([
      [
        { type: 'delta', delta: 'clean' },
        { type: 'done', message: { role: 'assistant', content: 'clean' } },
      ],
    ])
    const agent = new Agent({ model, hooks: [hook] })
    const stream = agent.runStream('go')
    for await (const event of stream) void event
    expect((await stream.finalMessage()).content).toBe('clean')
    expect(agent.messages().at(-1)?.content).toBe('clean')
  })

  it('never mutates a message a hook retained from after_model', async () => {
    const retained: Message[] = []
    const hook: Hook = event => {
      if (event.type === 'after_model' && event.message !== undefined) {
        retained.push(event.message)
      }
    }
    const echo = defineTool({ name: 'echo', description: 'echoes', execute: () => 'ok' })
    const model = fakeModel([toolReply([toolCall('c1', 'echo')]), reply('done')])
    const agent = new Agent({ model, tools: [echo], hooks: [hook] })
    await agent.run('go')
    // The round-1 assistant message gained toolCalls in history, but the
    // hook's retained copy must not change shape after the event.
    expect(retained[0]?.toolCalls).toBeUndefined()
    expect(agent.messages()[1]?.toolCalls).toHaveLength(1)
  })

  it('estimates tokens as request messages plus a synthetic system-prompt message', async () => {
    const model = fakeModel([reply('done')])
    const { observations, observer } = recordingObserver()
    const agent = new Agent({
      model,
      observer,
      systemPrompt: 'sys',
      tokenCounter: message => message.content.length,
    })
    await agent.run('hello')
    expect(observations.find(o => o.type === 'before_model')!.estimatedTokens).toBe(8)
  })
})

describe('invariant 13: subagents', () => {
  it('spawns with a default id and always inherits policy/observer/counter', async () => {
    const { observations, observer } = recordingObserver()
    const parentModel = fakeModel([toolReply([toolCall('c1', 'echo')])])
    const parent = new Agent({
      model: parentModel,
      id: 'parent',
      observer,
      tools: [echoTool()],
      approvalPolicy: denyAllApproval,
    })
    const child = parent.spawnSubagent({ inheritTools: true })
    expect(child.id).toBe('parent-subagent-1')
    expect(parent.subagent('parent-subagent-1')).toBe(child)
    expect(parent.subagent('nope')).toBeUndefined()
    const spawnEvents = observations.filter(o => o.type === 'subagent_message')
    expect(spawnEvents[0]!.subagentId).toBe('parent-subagent-1')
    // approval policy inherited: the child's tool call is denied
    await expect(child.run('hi')).rejects.toMatchObject({ code: 'approval_denied' })
    // observer inherited: child observations flowed to the parent's observer
    expect(observations.some(o => o.agentId === child.id && o.type === 'before_model')).toBe(true)
  })

  it('inherits a named tool subset preserving parent order and skipping unknown names', async () => {
    const toolA = defineTool({ name: 'a', description: 'a', execute: () => 'a' })
    const toolB = defineTool({ name: 'b', description: 'b', execute: () => 'b' })
    const childModel = fakeModel([reply('done')])
    const parent = new Agent({ model: fakeModel([]), tools: [toolA, toolB] })
    const child = parent.spawnSubagent({ inheritTools: ['b', 'missing'], model: childModel })
    expect(child.hasTool('b')).toBe(true)
    expect(child.hasTool('a')).toBe(false)
    await child.run('hi')
    expect(childModel.requests[0]!.tools?.map(t => t.name)).toEqual(['b'])
  })

  it('inherits all skills with true and a named subset with unknown names skipped', async () => {
    const skills: Skill[] = [
      { name: 's1', instructions: 'one' },
      { name: 's2', instructions: 'two' },
      { name: 's3', instructions: 'three' },
    ]
    const parent = new Agent({ model: fakeModel([]), skills })
    const all = parent.spawnSubagent({ inheritSkills: true })
    expect(['s1', 's2', 's3'].every(name => all.hasSkill(name))).toBe(true)
    const subset = parent.spawnSubagent({ inheritSkills: ['s3', 's1', 'nope'] })
    expect(subset.hasSkill('s1')).toBe(true)
    expect(subset.hasSkill('s2')).toBe(false)
    expect(subset.hasSkill('s3')).toBe(true)
    const none = parent.spawnSubagent()
    expect(none.hasSkill('s1')).toBe(false)
  })

  it('appends extraTools after inherited tools and registers extraSkills', async () => {
    const toolA = defineTool({ name: 'a', description: 'a', execute: () => 'a' })
    const toolB = defineTool({ name: 'b', description: 'b', execute: () => 'b' })
    const toolC = defineTool({ name: 'c', description: 'c', execute: () => 'c' })
    const childModel = fakeModel([reply('done')])
    const parent = new Agent({ model: fakeModel([]), tools: [toolA, toolB] })
    const child = parent.spawnSubagent({
      inheritTools: ['b'],
      extraTools: [toolC],
      extraSkills: [{ name: 'x', instructions: 'extra skill' }],
      model: childModel,
    })
    await child.run('hi')
    expect(childModel.requests[0]!.tools?.map(t => t.name)).toEqual(['b', 'c'])
    expect(child.hasSkill('x')).toBe(true)
  })

  it('inherits MCP server metadata only with inheritMCP, as a deep copy', async () => {
    const mcpServers = [{ name: 'srv', transport: 'http' as const, url: 'http://mcp.local' }]
    const parent = new Agent({ model: fakeModel([]), mcpServers })
    const withMcp = parent.spawnSubagent({ model: fakeModel([reply('a')]) as Model, inheritMCP: true })
    const withoutMcp = parent.spawnSubagent({ model: fakeModel([reply('b')]) as Model })
    expect(withMcp.mcpServers()).toEqual(mcpServers)
    expect(withoutMcp.mcpServers()).toEqual([])
    const childModel = fakeModel([reply('c')])
    const observed = parent.spawnSubagent({ model: childModel, inheritMCP: true })
    await observed.run('hi')
    expect(childModel.requests[0]!.mcpServers).toEqual(mcpServers)
    // Deep copy: mutating the parent's config after spawn changes nothing.
    mcpServers[0]!.url = 'http://mutated.local'
    const secondModel = fakeModel([reply('d')])
    const again = parent.spawnSubagent({ model: secondModel, inheritMCP: true })
    await again.run('hi')
    expect(secondModel.requests[0]!.mcpServers?.[0]?.url).toBe('http://mcp.local')
    void withMcp
    void withoutMcp
  })

  it('always inherits tokenCounter, compactor config, and requestIdGenerator', async () => {
    const { observations, observer } = recordingObserver()
    const compactor: Compactor = () => [{ role: 'system', content: 'CHILD SUMMARY' }]
    const parent = new Agent({
      model: fakeModel([]),
      observer,
      tokenCounter: () => 100,
      compact: { maxTokens: 10 },
      compactor,
      requestIdGenerator: context => `gen-${context.agentId}-${context.sequence}`,
    })
    const childModel = fakeModel([reply('done')])
    const child = parent.spawnSubagent({ model: childModel })
    await child.run('hi')
    // Compactor + counter inherited: the child's tiny budget compacts.
    expect(childModel.requests[0]!.messages).toEqual([{ role: 'system', content: 'CHILD SUMMARY' }])
    const childBeforeModel = observations.find(o => o.agentId === child.id && o.type === 'before_model')!
    // requestIdGenerator inherited: the child's ids use the custom format
    // (compaction consumed the first sequence number).
    expect(childBeforeModel.requestId).toMatch(new RegExp(`^gen-${child.id}-\\d+$`))
  })

  it('inherits hooks only when inheritHooks is set', async () => {
    const { events, hook } = recordingHook()
    const parent = new Agent({ model: fakeModel([]), hooks: [hook], id: 'p' })
    const silentChild = parent.spawnSubagent({ model: fakeModel([reply('one')]) })
    await silentChild.run('hi')
    expect(events.filter(e => e.agentId === silentChild.id)).toHaveLength(0)
    const loudChild = parent.spawnSubagent({ model: fakeModel([reply('two')]), inheritHooks: true })
    await loudChild.run('hi')
    expect(events.some(e => e.agentId === loudChild.id && e.type === 'before_model')).toBe(true)
  })

  it('sendMessageToSubagent runs the child and emits subagent_message', async () => {
    const { observations, observer } = recordingObserver()
    const parent = new Agent({ model: fakeModel([]), observer, id: 'p' })
    const child = parent.spawnSubagent({ model: fakeModel([reply('child says hi')]), id: 'kid' })
    const response = await parent.sendMessageToSubagent('kid', 'hello')
    expect(response.content).toBe('child says hi')
    expect(child.messages().map(m => m.role)).toEqual(['user', 'assistant'])
    const messageEvents = observations.filter(o => o.type === 'subagent_message' && o.subagentId === 'kid')
    expect(messageEvents.length).toBeGreaterThanOrEqual(2) // spawn + send
  })

  it('rejects unknown subagent ids with subagent_not_found', async () => {
    const { observations, observer } = recordingObserver()
    const parent = new Agent({ model: fakeModel([]), observer })
    await expect(parent.sendMessageToSubagent('ghost', 'hello')).rejects.toMatchObject({
      code: 'subagent_not_found',
    })
    const failed = observations.find(o => o.type === 'subagent_message' && o.failed)
    expect(failed?.subagentId).toBe('ghost')
  })

  it('sendToParent records into a read-once parent inbox', async () => {
    const parent = new Agent({ model: fakeModel([]), id: 'p' })
    const child = parent.spawnSubagent({ id: 'kid' })
    await child.sendToParent('report')
    const drained = parent.drainSubagentMessages('kid')
    expect(drained).toEqual([{ from: 'kid', to: 'p', message: { role: 'assistant', content: 'report' } }])
    expect(parent.drainSubagentMessages('kid')).toEqual([])
    await child.sendToParent('another')
    expect(parent.drainSubagentMessages()).toHaveLength(1)
    expect(parent.drainSubagentMessages()).toEqual([])
  })

  it('rejects sendToParent on an agent without a parent', async () => {
    const orphan = new Agent({ model: fakeModel([]) })
    await expect(orphan.sendToParent('hello?')).rejects.toMatchObject({ category: 'subagent' })
  })
})

describe('run ids', () => {
  it('uses caller run ids and defaults to <agent-id>-run-<n>', async () => {
    const { observations, observer } = recordingObserver()
    const agent = new Agent({ model: fakeModel([reply('a'), reply('b')]), observer, id: 'rid' })
    await agent.run('hi', { runId: 'custom-run' })
    expect(observations.find(o => o.type === 'before_model')!.runId).toBe('custom-run')
    await agent.run('again')
    expect(observations.at(-1)!.runId).toBe('rid-run-1')
  })
})

describe('error message sanitization', () => {
  it('keeps raw custom-model cause text off the AgentError message but on the cause chain', async () => {
    const body = '400 {"error":{"message":"prompt echo PII"}}'
    const model: Model = {
      async generate() {
        throw new Error(body)
      },
    }
    const agent = new Agent({ model })
    const caught = await agent.run('go').then(
      () => undefined,
      (error: unknown) => error,
    )
    const agentError = caught as AgentError
    expect(agentError.message).toContain('model call failed')
    expect(agentError.message).not.toContain('prompt echo')
    expect((agentError.cause as Error).message).toBe(body)
  })

  it('interpolates sanitized SDK error detail when one is on the cause chain', async () => {
    const inner = new AgentError('model', 'model_error', 'provider test (api.example.test)')
    const model: Model = {
      async generate() {
        throw new Error('raw body text', { cause: inner })
      },
    }
    const agent = new Agent({ model })
    const caught = await agent.run('go').then(
      () => undefined,
      (error: unknown) => error,
    )
    const agentError = caught as AgentError
    expect(agentError.message).toContain('provider test (api.example.test)')
    expect(agentError.message).not.toContain('raw body text')
  })

  it('keeps approval policy throw text off the error message', async () => {
    const echo = defineTool({ name: 'echo', description: 'echoes', execute: () => 'ok' })
    const model = fakeModel([toolReply([toolCall('c1', 'echo')])])
    const agent = new Agent({
      model,
      tools: [echo],
      approvalPolicy: () => {
        throw new Error('argument values echoed here')
      },
    })
    const caught = await agent.run('go').then(
      () => undefined,
      (error: unknown) => error,
    )
    const agentError = caught as AgentError
    expect(agentError.code).toBe('approval_denied')
    expect(agentError.message).toContain('approval policy failed')
    expect(agentError.message).not.toContain('argument values')
    expect((agentError.cause as Error).message).toBe('argument values echoed here')
  })

  it('keeps hook rejection text off the error message', async () => {
    const hook: Hook = event => {
      if (event.type === 'before_model') throw new Error('full message content echoed')
    }
    const agent = new Agent({ model: fakeModel([reply('never')]), hooks: [hook] })
    const caught = await agent.run('go').then(
      () => undefined,
      (error: unknown) => error,
    )
    const agentError = caught as AgentError
    expect(agentError.code).toBe('hook_rejected')
    expect(agentError.message).toContain('hook rejected before_model event')
    expect(agentError.message).not.toContain('message content')
  })

  it('keeps model-facing tool feedback informative via the cause chain', async () => {
    const crashing = defineTool({
      name: 'crashing',
      description: 'always fails',
      execute: () => {
        throw new Error('ENOENT missing config file')
      },
    })
    const model = fakeModel([toolReply([toolCall('c1', 'crashing')]), reply('recovered')])
    const agent = new Agent({ model, tools: [crashing] })
    const result = await agent.run('go')
    expect(result.content).toBe('recovered')
    const feedback = agent.messages().find(message => message.role === 'tool')
    expect(feedback?.content).toMatch(/^Tool call failed: .*execution failed: ENOENT missing config file\. Fix the arguments or choose another approach\.$/)
  })
})
