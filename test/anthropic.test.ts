import { describe, expect, it } from 'vitest'

import {
  ANTHROPIC_MESSAGES_CONTENT_METADATA_KEY,
  AnthropicMessagesModel,
  createAnthropicMessagesModel,
  type AnthropicMessagesConfig,
} from '../src/providers/anthropic.js'
import { AgentError } from '../src/errors.js'
import { capabilitiesOf, capabilityMetadataOf } from '../src/capabilities.js'
import { isStreamModel, type ModelRequest, type StreamEvent } from '../src/types.js'

const encoder = new TextEncoder()

interface FetchCall {
  url: string
  init: RequestInit
}

function fetchStub(responses: Array<Response | Error>): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const queue = [...responses]
  const impl = async (input: unknown, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init: init ?? {} })
    const next = queue.shift()
    if (next === undefined) throw new Error('unexpected fetch call')
    if (next instanceof Error) throw next
    return next
  }
  return { fetch: impl as typeof fetch, calls }
}

function modelWith(
  responses: Array<Response | Error>,
  config: Partial<AnthropicMessagesConfig> = {},
): { model: AnthropicMessagesModel; calls: FetchCall[] } {
  const stub = fetchStub(responses)
  const model = createAnthropicMessagesModel({
    apiKey: 'sk-test',
    model: 'claude-test',
    fetch: stub.fetch,
    ...config,
  })
  return { model, calls: stub.calls }
}

function requestOf(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agentId: 'agent-1',
    systemPrompt: '',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  }
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, ...init })
}

function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function sseResponse(frames: string[], headers: Record<string, string> = {}): Response {
  return new Response(frames.join(''), { status: 200, headers })
}

function bodyOf(call: FetchCall): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>
}

function headersOf(call: FetchCall): Record<string, string> {
  return call.init.headers as Record<string, string>
}

async function drain(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const event of stream) {
    events.push(event)
  }
  return events
}

async function rejectionOf(promise: Promise<unknown>): Promise<AgentError> {
  let caught: unknown
  let rejected = false
  try {
    await promise
  } catch (error) {
    caught = error
    rejected = true
  }
  expect(rejected).toBe(true)
  expect(caught).toBeInstanceOf(AgentError)
  return caught as AgentError
}

describe('AnthropicMessagesModel configuration', () => {
  it('requires a model id', () => {
    const stub = fetchStub([])
    expect(() => createAnthropicMessagesModel({ apiKey: 'k', model: '  ', fetch: stub.fetch })).toThrow(AgentError)
    try {
      createAnthropicMessagesModel({ apiKey: 'k', model: '', fetch: stub.fetch })
    } catch (error) {
      expect((error as AgentError).code).toBe('config')
    }
  })

  it('rejects a non-absolute base URL', () => {
    const stub = fetchStub([])
    expect(() =>
      createAnthropicMessagesModel({ apiKey: 'k', model: 'm', baseUrl: 'not a url', fetch: stub.fetch }),
    ).toThrow(AgentError)
  })

  it.each([
    [undefined, 'https://api.anthropic.com/v1/messages'],
    ['https://proxy.example.com', 'https://proxy.example.com/v1/messages'],
    ['https://proxy.example.com/', 'https://proxy.example.com/v1/messages'],
    ['https://proxy.example.com/v1', 'https://proxy.example.com/v1/messages'],
    ['https://proxy.example.com/v1/', 'https://proxy.example.com/v1/messages'],
    ['https://proxy.example.com/v1/messages', 'https://proxy.example.com/v1/messages'],
    ['https://proxy.example.com/gateway', 'https://proxy.example.com/gateway/v1/messages'],
  ])('normalizes baseUrl %s to the /v1/messages endpoint', async (baseUrl, expected) => {
    const { model, calls } = modelWith([jsonResponse({ content: [] })], baseUrl !== undefined ? { baseUrl } : {})
    await model.generate(requestOf())
    expect(calls[0]?.url).toBe(expected)
  })

  it('declares tools, streaming, reasoning, parallel tool calls, and token usage capabilities', () => {
    const { model } = modelWith([])
    const expected = new Set(['tools', 'streaming', 'reasoning_metadata', 'parallel_tool_calls', 'token_usage'])
    expect(new Set(model.capabilities())).toEqual(expected)
    expect(capabilitiesOf(model)).toEqual(expected)
    expect(isStreamModel(model)).toBe(true)
  })

  it('declares capability metadata identifying the adapter and configured model', () => {
    const { model } = modelWith([])
    expect(capabilityMetadataOf(model)).toEqual({
      provider: 'anthropic-messages',
      apiType: 'anthropic_messages',
      model: 'claude-test',
    })
  })
})

describe('AnthropicMessagesModel.generate request mapping', () => {
  it('sends default headers, api key, version, and default max tokens', async () => {
    const { model, calls } = modelWith([jsonResponse({ content: [] })], {
      defaultHeaders: { 'Anthropic-Beta': 'tools-2024', 'x-api-key': 'should-not-win' },
    })
    await model.generate(requestOf())

    expect(calls[0]?.init.method).toBe('POST')
    const headers = headersOf(calls[0]!)
    expect(headers['content-type']).toBe('application/json')
    expect(headers['anthropic-version']).toBe('2023-06-01')
    expect(headers['x-api-key']).toBe('sk-test')
    expect(headers['anthropic-beta']).toBe('tools-2024')

    const body = bodyOf(calls[0]!)
    expect(body['model']).toBe('claude-test')
    expect(body['max_tokens']).toBe(4096)
    expect(body['system']).toBeUndefined()
    expect(body['stream']).toBeUndefined()
  })

  it('honors custom version, max tokens, and thinking config', async () => {
    const { model, calls } = modelWith([jsonResponse({ content: [] })], {
      anthropicVersion: '2024-10-22',
      maxTokens: 1024,
      thinking: { type: 'enabled', budgetTokens: 2048, display: 'summarized' },
    })
    await model.generate(requestOf())

    expect(headersOf(calls[0]!)['anthropic-version']).toBe('2024-10-22')
    const body = bodyOf(calls[0]!)
    expect(body['max_tokens']).toBe(1024)
    expect(body['thinking']).toEqual({ type: 'enabled', budget_tokens: 2048, display: 'summarized' })
  })

  it('maps system prompt, skills, messages, tool results, raw metadata replay, and tools', async () => {
    const { model, calls } = modelWith([jsonResponse({ content: [] })])
    await model.generate(
      requestOf({
        systemPrompt: '  You are helpful.  ',
        activeSkills: [
          { name: 'sql', instructions: 'Use ANSI SQL.' },
          { name: 'empty', instructions: '   ' },
        ],
        messages: [
          { role: 'user', content: 'question' },
          {
            role: 'assistant',
            content: 'calling',
            toolCalls: [
              { id: 'call-a', name: 'lookup', arguments: { q: 1 } },
              { id: 'call-b', name: 'lookup', arguments: { q: 2 } },
            ],
          },
          { role: 'tool', content: 'r1', toolCallId: 'call-a' },
          { role: 'tool', content: 'r2', toolCallId: 'call-b' },
          { role: 'system', content: 'mid-run note' },
          {
            role: 'assistant',
            content: 'replay',
            metadata: {
              [ANTHROPIC_MESSAGES_CONTENT_METADATA_KEY]: [
                { type: 'thinking', thinking: 'earlier reasoning', signature: 'sig-1' },
                { type: 'text', text: 'replay' },
              ],
            },
          },
          { role: 'user', content: 'next' },
        ],
        tools: [
          {
            name: 'lookup',
            description: 'Looks things up',
            risk: 'write',
            parameters: { type: 'object', properties: { q: { type: 'integer' } }, required: ['q'] },
          },
          { name: 'noparams', description: '' },
        ],
      }),
    )

    const body = bodyOf(calls[0]!)
    expect(body['system']).toBe('You are helpful.\n\nUse ANSI SQL.')
    expect(body['messages']).toEqual([
      { role: 'user', content: 'question' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'calling' },
          { type: 'tool_use', id: 'call-a', name: 'lookup', input: { q: 1 } },
          { type: 'tool_use', id: 'call-b', name: 'lookup', input: { q: 2 } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call-a', content: 'r1' },
          { type: 'tool_result', tool_use_id: 'call-b', content: 'r2' },
        ],
      },
      { role: 'user', content: 'mid-run note' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'earlier reasoning', signature: 'sig-1' },
          { type: 'text', text: 'replay' },
        ],
      },
      { role: 'user', content: 'next' },
    ])
    expect(body['tools']).toEqual([
      {
        name: 'lookup',
        description: 'Looks things up',
        input_schema: { type: 'object', properties: { q: { type: 'integer' } }, required: ['q'] },
      },
      { name: 'noparams', input_schema: { type: 'object', properties: {} } },
    ])
  })

  it('sends assistant messages without tool calls as plain string content', async () => {
    const { model, calls } = modelWith([jsonResponse({ content: [] })])
    await model.generate(
      requestOf({
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' },
        ],
      }),
    )
    expect((bodyOf(calls[0]!)['messages'] as unknown[])[1]).toEqual({ role: 'assistant', content: 'hello' })
  })

  it('rejects invalid raw content metadata', async () => {
    const { model } = modelWith([jsonResponse({ content: [] })])
    const error = await rejectionOf(
      model.generate(
        requestOf({
          messages: [
            {
              role: 'assistant',
              content: 'x',
              metadata: { [ANTHROPIC_MESSAGES_CONTENT_METADATA_KEY]: 'not-blocks' },
            },
          ],
        }),
      ),
    )
    expect(error.code).toBe('model_error')
  })
})

describe('AnthropicMessagesModel.generate response mapping', () => {
  it('maps text, tool calls, raw content metadata, and usage', async () => {
    const content = [
      { type: 'text', text: 'Hello ' },
      { type: 'thinking', thinking: 'hmm', signature: 'sig-9' },
      { type: 'text', text: 'there' },
      { type: 'tool_use', id: 'toolu_1', name: 'calc', input: { x: 1 } },
    ]
    const { model } = modelWith([
      jsonResponse({ content, usage: { input_tokens: 10, output_tokens: 5 } }),
    ])

    const response = await model.generate(requestOf())
    expect(response.message.role).toBe('assistant')
    expect(response.message.content).toBe('Hello there')
    expect(response.toolCalls).toEqual([{ id: 'toolu_1', name: 'calc', arguments: { x: 1 } }])
    expect(response.message.toolCalls).toEqual(response.toolCalls)
    expect(response.message.metadata?.[ANTHROPIC_MESSAGES_CONTENT_METADATA_KEY]).toEqual(content)
    expect(response.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 })
  })

  it('omits usage when the provider does not report it', async () => {
    const { model } = modelWith([jsonResponse({ content: [{ type: 'text', text: 'x' }] })])
    const response = await model.generate(requestOf())
    expect(response.usage).toBeUndefined()
    expect(response.toolCalls).toBeUndefined()
    expect(response.message.content).toBe('x')
  })

  it('rejects with a decode error on invalid response JSON', async () => {
    const { model } = modelWith([new Response('not json', { status: 200 })])
    const error = await rejectionOf(model.generate(requestOf()))
    expect(error.code).toBe('model_error')
    expect(error.modelErrorSubcategory).toBe('decode_error')
  })

  it('rejects with a decode error when a content block is not an object', async () => {
    const { model } = modelWith([jsonResponse({ content: ['nope'] })])
    const error = await rejectionOf(model.generate(requestOf()))
    expect(error.modelErrorSubcategory).toBe('decode_error')
  })
})

describe('AnthropicMessagesModel.generate error handling', () => {
  it('maps 401 to auth without leaking the provider error body', async () => {
    const { model } = modelWith([
      new Response(JSON.stringify({ error: { type: 'authentication_error', message: 'bad key SECRET-VALUE' } }), {
        status: 401,
        headers: { 'request-id': 'req-123' },
      }),
    ])
    const error = await rejectionOf(model.generate(requestOf()))
    expect(error.category).toBe('model')
    expect(error.code).toBe('model_error')
    expect(error.modelErrorSubcategory).toBe('auth')
    expect(error.message).not.toContain('SECRET-VALUE')
    expect(error.message).not.toContain('bad key')
    expect(error.providerDiagnostics).toMatchObject({
      provider: 'anthropic-messages',
      httpStatus: 401,
      endpointHost: 'api.anthropic.com',
      requestId: 'req-123',
    })
    expect(error.cause).toEqual({ anthropicErrorType: 'authentication_error' })
  })

  it('maps 429 to rate_limited with retry-after diagnostics', async () => {
    const { model } = modelWith([
      new Response(JSON.stringify({ error: { type: 'rate_limit_error', message: 'slow down' } }), {
        status: 429,
        headers: { 'retry-after': '7' },
      }),
    ])
    const error = await rejectionOf(model.generate(requestOf()))
    expect(error.modelErrorSubcategory).toBe('rate_limited')
    expect(error.providerDiagnostics?.retryAfter).toBe('7')
  })

  it('maps 400 to bad_request and 500 to server_error', async () => {
    const { model } = modelWith([
      new Response('{}', { status: 400 }),
      new Response('{}', { status: 500 }),
    ])
    expect((await rejectionOf(model.generate(requestOf()))).modelErrorSubcategory).toBe('bad_request')
    expect((await rejectionOf(model.generate(requestOf()))).modelErrorSubcategory).toBe('server_error')
  })

  it('caps error body reads and keeps the message short for huge bodies', async () => {
    const { model } = modelWith([new Response('x'.repeat(64 * 1024), { status: 503 })])
    const error = await rejectionOf(model.generate(requestOf()))
    expect(error.modelErrorSubcategory).toBe('server_error')
    expect(error.message.length).toBeLessThan(200)
  })

  it('truncates a single oversized error-body chunk at the 16KB cap so no safe fields parse', async () => {
    const body = JSON.stringify({ error: { type: 'overloaded_error', message: 'x'.repeat(20 * 1024) } })
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(body))
        controller.close()
      },
    })
    const { model } = modelWith([new Response(stream, { status: 503 })])
    const error = await rejectionOf(model.generate(requestOf()))
    expect(error.modelErrorSubcategory).toBe('server_error')
    expect(error.cause).toBeUndefined()
  })

  it('maps fetch failures to transport_error', async () => {
    const { model } = modelWith([new TypeError('fetch failed')])
    const error = await rejectionOf(model.generate(requestOf()))
    expect(error.modelErrorSubcategory).toBe('transport_error')
    expect(error.message).not.toContain('fetch failed')
  })

  it('maps aborts to timeout', async () => {
    const { model } = modelWith([new DOMException('The operation was aborted.', 'AbortError')])
    const error = await rejectionOf(model.generate(requestOf()))
    expect(error.modelErrorSubcategory).toBe('timeout')
  })
})

describe('AnthropicMessagesModel.stream', () => {
  const fullStreamFrames = [
    sseFrame('message_start', {
      type: 'message_start',
      message: { usage: { input_tokens: 25, output_tokens: 1 } },
    }),
    sseFrame('ping', { type: 'ping' }),
    sseFrame('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '' },
    }),
    sseFrame('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'pondering' },
    }),
    sseFrame('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'sig-1' },
    }),
    sseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    sseFrame('content_block_start', {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'text', text: '' },
    }),
    sseFrame('content_block_delta', {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: 'Hello' },
    }),
    sseFrame('content_block_delta', {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: ' world' },
    }),
    sseFrame('content_block_stop', { type: 'content_block_stop', index: 1 }),
    sseFrame('content_block_start', {
      type: 'content_block_start',
      index: 2,
      content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} },
    }),
    sseFrame('content_block_delta', {
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'input_json_delta', partial_json: '{"city":' },
    }),
    sseFrame('content_block_delta', {
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'input_json_delta', partial_json: '"Paris"}' },
    }),
    sseFrame('content_block_stop', { type: 'content_block_stop', index: 2 }),
    sseFrame('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use' },
      usage: { output_tokens: 12 },
    }),
    sseFrame('message_stop', { type: 'message_stop' }),
  ]

  it('sets stream:true and the SSE accept header', async () => {
    const { model, calls } = modelWith([sseResponse([sseFrame('message_stop', { type: 'message_stop' })])])
    await drain(model.stream(requestOf()))
    expect(bodyOf(calls[0]!)['stream']).toBe(true)
    expect(headersOf(calls[0]!)['accept']).toBe('text/event-stream')
  })

  it('emits deltas, thinking deltas, tool call boundaries, and an assembled done event', async () => {
    const { model } = modelWith([sseResponse(fullStreamFrames)])
    const events = await drain(model.stream(requestOf()))

    expect(events).toEqual([
      { type: 'thinking_delta', delta: 'pondering' },
      { type: 'delta', delta: 'Hello' },
      { type: 'delta', delta: ' world' },
      { type: 'tool_call_start', toolCall: { id: 'toolu_1', name: 'get_weather', index: 2 } },
      { type: 'tool_call_done', toolCall: { id: 'toolu_1', name: 'get_weather', index: 2 } },
      {
        type: 'done',
        message: {
          role: 'assistant',
          content: 'Hello world',
          toolCalls: [{ id: 'toolu_1', name: 'get_weather', arguments: { city: 'Paris' } }],
          metadata: {
            [ANTHROPIC_MESSAGES_CONTENT_METADATA_KEY]: [
              { type: 'thinking', thinking: 'pondering', signature: 'sig-1' },
              { type: 'text', text: 'Hello world' },
              { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } },
            ],
          },
        },
        usage: { inputTokens: 25, outputTokens: 12, totalTokens: 37 },
        finish: { reason: 'tool_use' },
      },
    ])
  })

  it('emits tool call boundaries in real time and exactly one terminal event', async () => {
    const { model } = modelWith([sseResponse(fullStreamFrames)])
    const events = await drain(model.stream(requestOf()))
    const types = events.map(event => event.type)
    expect(types.indexOf('tool_call_start')).toBeGreaterThan(types.indexOf('delta'))
    expect(types.indexOf('tool_call_done')).toBe(types.indexOf('tool_call_start') + 1)
    expect(types.filter(type => type === 'done')).toHaveLength(1)
  })

  it('emits initial text carried on content_block_start as a delta', async () => {
    const { model } = modelWith([
      sseResponse([
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: 'Hi' },
        }),
        sseFrame('message_stop', { type: 'message_stop' }),
      ]),
    ])
    const events = await drain(model.stream(requestOf()))
    expect(events[0]).toEqual({ type: 'delta', delta: 'Hi' })
    const done = events.at(-1)
    expect(done?.type).toBe('done')
    if (done?.type === 'done') {
      expect(done.message.content).toBe('Hi')
    }
  })

  it('throws immediately on a connect HTTP error', async () => {
    const { model } = modelWith([
      new Response(JSON.stringify({ error: { type: 'rate_limit_error' } }), { status: 429 }),
    ])
    const error = await rejectionOf(drain(model.stream(requestOf())))
    expect(error.code).toBe('model_error')
    expect(error.modelErrorSubcategory).toBe('rate_limited')
  })

  it('throws on a transport failure at connect', async () => {
    const { model } = modelWith([new TypeError('socket hangup')])
    const error = await rejectionOf(drain(model.stream(requestOf())))
    expect(error.modelErrorSubcategory).toBe('transport_error')
  })

  it('emits one terminal error event on a mid-stream provider error without leaking text', async () => {
    const { model } = modelWith([
      sseResponse(
        [
          sseFrame('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'partial' },
          }),
          sseFrame('error', { type: 'error', error: { type: 'overloaded_error', message: 'SECRET DETAIL' } }),
        ],
        { 'request-id': 'req-stream-1' },
      ),
    ])
    const events = await drain(model.stream(requestOf()))
    expect(events).toHaveLength(2)
    expect(events[0]).toEqual({ type: 'delta', delta: 'partial' })
    expect(events[1]?.type).toBe('error')
    if (events[1]?.type === 'error') {
      const error = events[1].error as AgentError
      expect(error).toBeInstanceOf(AgentError)
      expect(error.code).toBe('model_error')
      expect(error.modelErrorSubcategory).toBe('server_error')
      expect(error.message).not.toContain('SECRET')
      expect(error.providerDiagnostics?.requestId).toBe('req-stream-1')
      expect(error.providerDiagnostics?.endpointHost).toBe('api.anthropic.com')
    }
  })

  it('emits a decode error event for invalid frame JSON', async () => {
    const { model } = modelWith([new Response('data: {not json\n\n', { status: 200 })])
    const events = await drain(model.stream(requestOf()))
    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('error')
    if (events[0]?.type === 'error') {
      expect((events[0].error as AgentError).modelErrorSubcategory).toBe('decode_error')
    }
  })

  it('emits a decode error event for invalid streamed tool input JSON', async () => {
    const { model } = modelWith([
      sseResponse([
        sseFrame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 't1', name: 'calc' },
        }),
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: 'not-json' },
        }),
        sseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }),
        sseFrame('message_stop', { type: 'message_stop' }),
      ]),
    ])
    const events = await drain(model.stream(requestOf()))
    expect(events.map(event => event.type)).toEqual(['tool_call_start', 'tool_call_done', 'error'])
    const last = events.at(-1)
    if (last?.type === 'error') {
      expect((last.error as AgentError).modelErrorSubcategory).toBe('decode_error')
    }
  })

  it('emits a decode error event when the stream ends before message_stop', async () => {
    const { model } = modelWith([
      sseResponse([
        sseFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'partial' },
        }),
      ]),
    ])
    const events = await drain(model.stream(requestOf()))
    expect(events.map(event => event.type)).toEqual(['delta', 'error'])
    const last = events.at(-1)
    if (last?.type === 'error') {
      expect((last.error as AgentError).modelErrorSubcategory).toBe('decode_error')
    }
  })

  it('ends silently when the caller aborts mid-stream', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            sseFrame('content_block_start', {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: 'x' },
            }),
          ),
        )
        // never closes: the consumer aborts instead
      },
    })
    const { model } = modelWith([new Response(body, { status: 200 })])
    const controller = new AbortController()
    const events: StreamEvent[] = []
    for await (const event of model.stream(requestOf(), { signal: controller.signal })) {
      events.push(event)
      controller.abort()
    }
    expect(events).toEqual([{ type: 'delta', delta: 'x' }])
  })

  it('merges usage reported only at message_start', async () => {
    const { model } = modelWith([
      sseResponse([
        sseFrame('message_start', {
          type: 'message_start',
          message: { usage: { input_tokens: 3, output_tokens: 2 } },
        }),
        sseFrame('message_stop', { type: 'message_stop' }),
      ]),
    ])
    const events = await drain(model.stream(requestOf()))
    const done = events.at(-1)
    expect(done?.type).toBe('done')
    if (done?.type === 'done') {
      expect(done.usage).toEqual({ inputTokens: 3, outputTokens: 2, totalTokens: 5 })
      expect(done.message).toEqual({ role: 'assistant', content: '' })
      expect(done.finish).toBeUndefined()
    }
  })
})
