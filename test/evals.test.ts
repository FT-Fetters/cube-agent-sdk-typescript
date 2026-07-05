import { describe, expect, it } from 'vitest'

import { Agent } from '../src/agent.js'
import { denyToolsApproval } from '../src/approval.js'
import { capabilitiesOf } from '../src/capabilities.js'
import type { ModelCapability } from '../src/capabilities.js'
import { defineTool } from '../src/tools/tool.js'
import type { Message, ModelRequest, StreamEvent } from '../src/types.js'
import {
  EVAL_TRANSCRIPT_SCHEMA_VERSION,
  EvalRecorder,
  assertApprovalDenied,
  assertEventOrder,
  assertFinalMessage,
  assertObservation,
  assertToolCalled,
  createScriptedModel,
  createScriptedStreamModel,
  stableJson,
} from '../src/evals.js'
import type { RunTranscript } from '../src/evals.js'

function directRequest(content: string): ModelRequest {
  return { agentId: 'direct', systemPrompt: '', messages: [{ role: 'user', content }] }
}

const echoTool = defineTool<{ text: string }>({
  name: 'echo',
  description: 'Echoes the input.',
  parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  execute: () => 'handled',
})

async function runToolRoundTrip(): Promise<{ recorder: EvalRecorder; transcript: RunTranscript }> {
  const recorder = new EvalRecorder()
  const scripted = createScriptedModel([
    {
      response: {
        message: { content: '' },
        toolCalls: [
          { id: 'call-1', name: 'echo', arguments: { text: 'secret-arg-value' } },
          { id: 'call-2', name: 'echo', arguments: { text: 'secret-arg-value' } },
        ],
      },
    },
    {
      response: {
        message: { content: 'all done' },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      },
    },
  ])
  const agent = new Agent({
    model: recorder.wrapModel(scripted),
    id: 'eval-agent',
    systemPrompt: 'You are terse.',
    tools: [echoTool],
    observer: recorder.observer,
    hooks: [recorder.hook],
  })
  const message = await agent.run('please echo')
  recorder.recordOutcome({ message })
  return { recorder, transcript: recorder.transcript() }
}

describe('createScriptedModel', () => {
  it('returns scripted responses in order and records requests', async () => {
    const model = createScriptedModel([
      { response: { message: { content: 'first' } } },
      {
        response: {
          message: { role: 'assistant', content: 'second' },
          toolCalls: [{ id: 't1', name: 'lookup', arguments: {} }],
          usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        },
      },
    ])

    const one = await model.generate(directRequest('hi'))
    expect(one.message).toEqual({ role: 'assistant', content: 'first' })
    expect(one.toolCalls).toBeUndefined()

    const two = await model.generate(directRequest('again'))
    expect(two.message.content).toBe('second')
    expect(two.toolCalls).toEqual([{ id: 't1', name: 'lookup', arguments: {} }])
    expect(two.usage).toEqual({ inputTokens: 1, outputTokens: 2, totalTokens: 3 })

    expect(model.requests).toHaveLength(2)
    expect(model.requests[0]?.messages[0]?.content).toBe('hi')
    expect(model.requests[1]?.messages[0]?.content).toBe('again')
  })

  it('throws scripted errors preserving identity', async () => {
    const failure = new Error('boom')
    const model = createScriptedModel([{ error: failure }])
    await expect(model.generate(directRequest('x'))).rejects.toBe(failure)
    expect(model.requests).toHaveLength(1)
  })

  it('records the request before failing on exhaustion', async () => {
    const model = createScriptedModel([])
    await expect(model.generate(directRequest('x'))).rejects.toThrow('scripted model exhausted at request 1')
    expect(model.requests).toHaveLength(1)
    await expect(model.generate(directRequest('y'))).rejects.toThrow('scripted model exhausted at request 2')
    expect(model.requests).toHaveLength(2)
  })

  it('deep-copies recorded requests', async () => {
    const model = createScriptedModel([{ response: { message: { content: 'stable' } } }])
    const original = directRequest('mutate me')
    await model.generate(original)
    original.messages[0]!.content = 'changed'
    expect(model.requests[0]?.messages[0]?.content).toBe('mutate me')
  })

  it('clones scripted responses at construction time', async () => {
    const scriptedMessage: Partial<Message> = { content: 'stable' }
    const model = createScriptedModel([{ response: { message: scriptedMessage } }])
    scriptedMessage.content = 'mutated'
    const response = await model.generate(directRequest('x'))
    expect(response.message.content).toBe('stable')
  })

  it('rejects without recording when the signal is already aborted', async () => {
    const model = createScriptedModel([{ response: { message: { content: 'never' } } }])
    const controller = new AbortController()
    controller.abort()
    await expect(model.generate(directRequest('x'), { signal: controller.signal })).rejects.toThrow()
    expect(model.requests).toHaveLength(0)
  })
})

describe('createScriptedStreamModel', () => {
  it('emits scripted events in order', async () => {
    const model = createScriptedStreamModel([
      {
        events: [
          { type: 'delta', delta: 'he' },
          { type: 'delta', delta: 'llo' },
          { type: 'done', message: { role: 'assistant', content: 'hello' } },
        ],
      },
    ])
    const events: StreamEvent[] = []
    for await (const event of model.stream(directRequest('hi'))) events.push(event)
    expect(events.map(event => event.type)).toEqual(['delta', 'delta', 'done'])
    expect(events[2]).toMatchObject({ message: { content: 'hello' } })
  })

  it('clones scripted events at construction time', async () => {
    const doneMessage: Message = { role: 'assistant', content: 'hello' }
    const model = createScriptedStreamModel([{ events: [{ type: 'done', message: doneMessage }] }])
    doneMessage.content = 'mutated'
    const events: StreamEvent[] = []
    for await (const event of model.stream(directRequest('x'))) events.push(event)
    expect(events[0]).toMatchObject({ message: { content: 'hello' } })
  })

  it('fails the stream on exhaustion', async () => {
    const model = createScriptedStreamModel([])
    const consume = async (): Promise<void> => {
      for await (const event of model.stream(directRequest('x'))) void event
    }
    await expect(consume()).rejects.toThrow('scripted stream model exhausted at request 1')
  })

  it('throws scripted startup errors preserving identity', async () => {
    const failure = new Error('no stream')
    const model = createScriptedStreamModel([{ error: failure }])
    const consume = async (): Promise<void> => {
      for await (const event of model.stream(directRequest('x'))) void event
    }
    await expect(consume()).rejects.toBe(failure)
  })

  it('does not script generate calls', async () => {
    const model = createScriptedStreamModel([])
    await expect(model.generate(directRequest('x'))).rejects.toThrow(/generate/)
  })
})

describe('EvalRecorder', () => {
  it('records a sanitized transcript for a real agent tool round-trip', async () => {
    const { transcript } = await runToolRoundTrip()

    expect(transcript.schemaVersion).toBe(EVAL_TRANSCRIPT_SCHEMA_VERSION)

    expect(transcript.modelExchanges).toHaveLength(2)
    expect(transcript.modelExchanges[0]?.request).toEqual({
      systemPrompt: 'You are terse.',
      messageCount: 1,
      toolNames: ['echo'],
    })
    expect(transcript.modelExchanges[0]?.response).toEqual({ content: '', toolCallNames: ['echo', 'echo'] })
    expect(transcript.modelExchanges[1]?.request.messageCount).toBe(4)
    expect(transcript.modelExchanges[1]?.response).toEqual({
      content: 'all done',
      toolCallNames: [],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    })

    expect(transcript.toolCalls).toEqual([
      { name: 'echo', callId: 'call-1', approved: true, resultContentBytes: 7 },
      { name: 'echo', callId: 'call-2', approved: true, resultContentBytes: 7 },
    ])

    expect(transcript.outcome).toEqual({ finalMessageContent: 'all done' })

    expect(transcript.observations.length).toBeGreaterThan(0)
    for (const observation of transcript.observations) {
      expect(observation).not.toHaveProperty('durationMs')
      expect(observation).not.toHaveProperty('toolTiming')
      expect(observation).not.toHaveProperty('streamTelemetry')
    }

    const serialized = JSON.stringify(transcript)
    expect(serialized).not.toContain('secret-arg-value')
    expect(serialized).not.toContain('"arguments"')
  })

  it('supports transcript assertions with clear failures', async () => {
    const { transcript } = await runToolRoundTrip()

    assertToolCalled(transcript, 'echo')
    assertToolCalled(transcript, 'echo', 2)
    expect(() => assertToolCalled(transcript, 'echo', 3)).toThrow(/echo/)
    expect(() => assertToolCalled(transcript, 'missing')).toThrow(/missing/)

    assertObservation(transcript, 'after_tool')
    assertObservation(
      transcript,
      observation => observation.type === 'after_model' && observation.tokenUsage?.totalTokens === 15,
    )
    expect(() => assertObservation(transcript, 'stream_error')).toThrow(/stream_error/)

    assertFinalMessage(transcript, 'all done')
    assertFinalMessage(transcript, /done$/)
    assertFinalMessage(transcript, content => content.startsWith('all'))
    expect(() => assertFinalMessage(transcript, 'other')).toThrow(/final message/)

    assertEventOrder(transcript, [
      'before_model',
      'after_model',
      'before_approval',
      'after_approval',
      'before_tool',
      'after_tool',
      'before_model',
      'after_model',
    ])
    expect(() => assertEventOrder(transcript, ['after_model', 'before_model', 'before_model'])).toThrow(/order/)

    expect(() => assertApprovalDenied(transcript)).toThrow(/denial/)
  })

  it('records approval denials as terminal outcomes', async () => {
    const recorder = new EvalRecorder()
    const scripted = createScriptedModel([
      {
        response: {
          message: { content: '' },
          toolCalls: [{ id: 'call-9', name: 'rm', arguments: { path: '/tmp/x' } }],
        },
      },
    ])
    const agent = new Agent({
      model: recorder.wrapModel(scripted),
      tools: [defineTool({ name: 'rm', description: 'Removes.', execute: () => 'removed' })],
      approvalPolicy: denyToolsApproval('rm'),
      observer: recorder.observer,
      hooks: [recorder.hook],
    })

    let caught: unknown
    try {
      await agent.run('remove it')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeDefined()
    recorder.recordOutcome({ error: caught })
    const transcript = recorder.transcript()

    expect(transcript.toolCalls).toHaveLength(1)
    expect(transcript.toolCalls[0]).toMatchObject({
      name: 'rm',
      callId: 'call-9',
      approved: false,
      errorCategory: 'approval',
    })
    expect(transcript.toolCalls[0]?.error).toContain('approval denied')

    assertApprovalDenied(transcript)
    assertApprovalDenied(transcript, 'rm')
    expect(() => assertApprovalDenied(transcript, 'echo')).toThrow(/denial/)

    expect(transcript.outcome.error).toContain('approval denied')
    expect(transcript.outcome.finalMessageContent).toBeUndefined()
    expect(() => assertFinalMessage(transcript, 'anything')).toThrow(/final message/)

    assertObservation(
      transcript,
      observation => observation.type === 'after_approval' && observation.approved === false,
    )
  })

  it('records model failures as strings', async () => {
    const recorder = new EvalRecorder()
    const scripted = createScriptedModel([{ error: new Error('boom') }])
    const agent = new Agent({
      model: recorder.wrapModel(scripted),
      observer: recorder.observer,
      hooks: [recorder.hook],
    })

    let caught: unknown
    try {
      await agent.run('hello')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeDefined()
    recorder.recordOutcome({ error: caught })
    const transcript = recorder.transcript()

    expect(transcript.modelExchanges).toEqual([
      { request: { systemPrompt: '', messageCount: 1, toolNames: [] }, error: 'boom' },
    ])
    expect(transcript.outcome.error).toContain('boom')
    assertObservation(transcript, observation => observation.type === 'after_model' && observation.failed)
  })

  it('wraps streaming models and records the stream exchange', async () => {
    const recorder = new EvalRecorder()
    const streaming = createScriptedStreamModel([
      {
        events: [
          { type: 'delta', delta: 'hel' },
          { type: 'delta', delta: 'lo' },
          {
            type: 'done',
            message: { role: 'assistant', content: 'hello' },
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
          },
        ],
      },
    ])
    const agent = new Agent({
      model: recorder.wrapModel(streaming),
      observer: recorder.observer,
      hooks: [recorder.hook],
    })

    const stream = agent.runStream('hi')
    const deltas: string[] = []
    for await (const event of stream) {
      if (event.type === 'delta') deltas.push(event.delta)
    }
    const final = await stream.finalMessage()
    recorder.recordOutcome({ message: final })
    const transcript = recorder.transcript()

    expect(deltas).toEqual(['hel', 'lo'])
    expect(transcript.modelExchanges).toHaveLength(1)
    expect(transcript.modelExchanges[0]?.response).toEqual({
      content: 'hello',
      toolCallNames: [],
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    })
    assertFinalMessage(transcript, 'hello')
  })

  it('preserves declared capabilities on wrapped models', async () => {
    const recorder = new EvalRecorder()
    const scripted = createScriptedModel([{ response: { message: { content: 'ok' } } }])
    const declaring = {
      generate: scripted.generate.bind(scripted),
      capabilities: (): ModelCapability[] => ['tools', 'token_usage'],
    }
    const wrapped = recorder.wrapModel(declaring)
    expect(capabilitiesOf(wrapped)).toEqual(new Set(['tools', 'token_usage']))
    await expect(wrapped.generate(directRequest('x'))).resolves.toMatchObject({ message: { content: 'ok' } })
  })

  it('reset clears recorded state', async () => {
    const { recorder } = await runToolRoundTrip()
    recorder.reset()
    const transcript = recorder.transcript()
    expect(transcript.modelExchanges).toEqual([])
    expect(transcript.toolCalls).toEqual([])
    expect(transcript.observations).toEqual([])
    expect(transcript.outcome).toEqual({})
  })

  it('produces byte-identical transcripts across identical runs', async () => {
    const first = await runToolRoundTrip()
    const second = await runToolRoundTrip()
    expect(stableJson(first.transcript)).toBe(stableJson(second.transcript))
  })
})

describe('stableJson', () => {
  it('serializes with sorted keys, two-space indent, and a trailing newline', () => {
    expect(stableJson({ b: 1, a: 'two' })).toBe('{\n  "a": "two",\n  "b": 1\n}\n')
  })

  it('omits empty values but keeps zero and false', () => {
    const output = stableJson({
      empty: '',
      list: [],
      obj: {},
      missing: undefined,
      nul: null,
      zero: 0,
      flag: false,
      nested: { keep: 0, drop: '' },
    })
    expect(output).toBe('{\n  "flag": false,\n  "nested": {\n    "keep": 0\n  },\n  "zero": 0\n}\n')
  })

  it('is deterministic across key insertion order', () => {
    const a = stableJson({ x: 1, y: { b: 2, a: 3 } })
    const b = stableJson({ y: { a: 3, b: 2 }, x: 1 })
    expect(a).toBe(b)
  })

  it('keeps array elements in place', () => {
    expect(stableJson({ items: [0, false, 'x'] })).toBe('{\n  "items": [\n    0,\n    false,\n    "x"\n  ]\n}\n')
  })

  it('drops non-finite numbers', () => {
    expect(stableJson({ nan: Number.NaN, ok: 1 })).toBe('{\n  "ok": 1\n}\n')
  })
})
