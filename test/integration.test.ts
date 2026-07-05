import { describe, expect, it } from 'vitest'
import {
  Agent,
  AgentError,
  allowRisksApproval,
  createReliableModel,
  createScriptedModel,
  createScriptedStreamModel,
  defineTool,
  snapshotFromJSON,
  snapshotToJSON,
  type AgentEventType,
  type Observation,
  type StreamEvent,
} from '../src/index.js'

const lookupTool = defineTool<{ account_id: string }>({
  name: 'lookup_account',
  description: 'Read account status',
  risk: 'read',
  parameters: {
    type: 'object',
    required: ['account_id'],
    properties: { account_id: { type: 'string', description: 'Account identifier' } },
  },
  execute: args => `account ${args.account_id} is active`,
})

describe('integration: run loop with tools, approval, and observer', () => {
  it('drives a two-round tool run and emits the full event sequence', async () => {
    const model = createScriptedModel([
      {
        response: {
          message: { role: 'assistant', content: '' },
          toolCalls: [{ id: 'call-1', name: 'lookup_account', arguments: { account_id: 'acct_1' } }],
        },
      },
      { response: { message: { role: 'assistant', content: 'Account acct_1 is active.' } } },
    ])

    const observations: Observation[] = []
    const agent = new Agent({
      model,
      systemPrompt: 'You are a support agent.',
      tools: [lookupTool],
      approvalPolicy: allowRisksApproval('read'),
      observer: observation => observations.push(observation),
    })

    const reply = await agent.run('Check acct_1 please.')
    expect(reply.content).toBe('Account acct_1 is active.')

    const types = observations.map(observation => observation.type)
    const expectedOrder: AgentEventType[] = [
      'before_model',
      'after_model',
      'before_approval',
      'after_approval',
      'before_tool',
      'after_tool',
      'before_model',
      'after_model',
    ]
    // Subsequence check: every expected event appears in order.
    let cursor = 0
    for (const type of types) if (type === expectedOrder[cursor]) cursor++
    expect(cursor).toBe(expectedOrder.length)

    // History: user, assistant tool-call, tool result, final assistant.
    const roles = agent.messages().map(message => message.role)
    expect(roles).toEqual(['user', 'assistant', 'tool', 'assistant'])

    // The tool events chain to their round's model request.
    const afterTool = observations.find(observation => observation.type === 'after_tool')
    const firstModel = observations.find(observation => observation.type === 'before_model')
    expect(afterTool?.parentRequestId).toBe(firstModel?.requestId)

    // Sanitization: observations never carry content or arguments.
    for (const observation of observations) {
      expect(JSON.stringify(observation)).not.toContain('acct_1')
    }
  })

  it('feeds tool validation failures back to the model and continues', async () => {
    const model = createScriptedModel([
      {
        response: {
          message: { role: 'assistant', content: '' },
          toolCalls: [{ id: 'call-1', name: 'lookup_account', arguments: {} }],
        },
      },
      { response: { message: { role: 'assistant', content: 'recovered' } } },
    ])
    const agent = new Agent({ model, tools: [lookupTool] })
    const reply = await agent.run('go')
    expect(reply.content).toBe('recovered')
    const toolMessage = agent.messages().find(message => message.role === 'tool')
    expect(toolMessage?.content).toMatch(/^Tool call failed: .*Fix the arguments or choose another approach\.$/)
  })

  it('aborts the run when approval denies the tool call', async () => {
    const model = createScriptedModel([
      {
        response: {
          message: { role: 'assistant', content: '' },
          toolCalls: [{ id: 'call-1', name: 'lookup_account', arguments: { account_id: 'acct_1' } }],
        },
      },
    ])
    const agent = new Agent({
      model,
      tools: [lookupTool],
      approvalPolicy: () => ({ approved: false, reason: 'not allowed' }),
    })
    await expect(agent.run('go')).rejects.toSatisfy(error => AgentError.is(error, 'approval_denied'))
  })
})

describe('integration: streaming with a tool round', () => {
  it('streams deltas, executes the tool round, and commits only after the final done', async () => {
    const model = createScriptedStreamModel([
      {
        events: [
          {
            type: 'done',
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 'call-1', name: 'lookup_account', arguments: { account_id: 'acct_9' } }],
            },
          },
        ],
      },
      {
        events: [
          { type: 'delta', delta: 'All ' },
          { type: 'delta', delta: 'good.' },
          { type: 'done', message: { role: 'assistant', content: 'All good.' } },
        ],
      },
    ])

    const agent = new Agent({ model, tools: [lookupTool] })
    const events: StreamEvent[] = []
    const stream = agent.runStream('check acct_9')
    for await (const event of stream) events.push(event)

    const deltas = events.filter(event => event.type === 'delta')
    expect(deltas.map(event => (event.type === 'delta' ? event.delta : ''))).toEqual(['All ', 'good.'])
    const done = events.at(-1)
    expect(done?.type).toBe('done')
    expect(await stream.finalMessage()).toMatchObject({ role: 'assistant', content: 'All good.' })
    expect(agent.messages().at(-1)).toMatchObject({ role: 'assistant', content: 'All good.' })
  })
})

describe('integration: session snapshot restore continues the conversation', () => {
  it('round-trips through wire JSON into a fresh agent', async () => {
    const first = new Agent({
      model: createScriptedModel([{ response: { message: { role: 'assistant', content: 'hello there' } } }]),
    })
    await first.run('hello')

    const wire = snapshotToJSON(first.snapshot())
    const restored = snapshotFromJSON(wire)

    const second = new Agent({
      model: createScriptedModel([{ response: { message: { role: 'assistant', content: 'welcome back' } } }]),
    })
    second.restore(restored)
    expect(second.messages().map(message => message.role)).toEqual(['user', 'assistant'])

    const reply = await second.run('are you there?')
    expect(reply.content).toBe('welcome back')
    expect(second.messages()).toHaveLength(4)
  })

  it('emits a Go-compatible v1 snapshot on request', async () => {
    const agent = new Agent({
      model: createScriptedModel([{ response: { message: { role: 'assistant', content: 'ok' } } }]),
    })
    await agent.run('hi')
    const v1 = JSON.parse(snapshotToJSON(agent.snapshot(), { target: 1 })) as {
      schema_version: number
      messages: Array<Record<string, unknown>>
    }
    expect(v1.schema_version).toBe(1)
    expect(v1.messages[0]).toMatchObject({ Role: 'user', Content: 'hi' })
    // And the v1 shape reads back losslessly.
    const reread = snapshotFromJSON(JSON.stringify(v1))
    expect(reread.messages.map(message => message.content)).toEqual(['hi', 'ok'])
  })
})

describe('integration: reliability wrapper around a flaky model', () => {
  it('retries a server error then succeeds', async () => {
    const flaky = createScriptedModel([
      { error: new AgentError('model', 'model_error', 'provider 1 (api.test)', { modelErrorSubcategory: 'server_error' }) },
      { response: { message: { role: 'assistant', content: 'second try' } } },
    ])
    const model = createReliableModel(flaky, { maxAttempts: 2, backoff: () => 0 })
    const agent = new Agent({ model })
    const reply = await agent.run('go')
    expect(reply.content).toBe('second try')
    expect(flaky.requests).toHaveLength(2)
  })

  it('does not retry auth failures', async () => {
    const flaky = createScriptedModel([
      { error: new AgentError('model', 'model_error', 'provider auth', { modelErrorSubcategory: 'auth' }) },
      { response: { message: { role: 'assistant', content: 'never reached' } } },
    ])
    const model = createReliableModel(flaky, { maxAttempts: 3, backoff: () => 0 })
    const agent = new Agent({ model })
    await expect(agent.run('go')).rejects.toSatisfy(
      error => AgentError.from(error)?.modelErrorSubcategory === 'auth',
    )
    expect(flaky.requests).toHaveLength(1)
  })
})
