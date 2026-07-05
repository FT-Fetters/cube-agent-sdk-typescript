import { describe, expect, it } from 'vitest'

import { AgentError } from '../src/errors.js'
import type { ModelRequest, StreamEvent } from '../src/types.js'
import {
  OpenAIResponsesModel,
  createOpenAIResponsesModel,
  type OpenAIResponsesConfig,
} from '../src/providers/openai-responses.js'

const encoder = new TextEncoder()

interface RecordedCall {
  url: string
  init: RequestInit
}

function recordingFetch(
  respond: (call: RecordedCall) => Response | Promise<Response>,
): { fetchFn: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const fetchFn = (async (input: unknown, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} }
    calls.push(call)
    return respond(call)
  }) as typeof fetch
  return { fetchFn, calls }
}

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  })
}

function sseResponse(frames: string[], init: { status?: number } = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  })
  return new Response(stream, {
    status: init.status ?? 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function sseFrame(type: string, payload: Record<string, unknown> = {}): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`
}

function model(config: Partial<OpenAIResponsesConfig> & { fetch: typeof fetch }): OpenAIResponsesModel {
  return createOpenAIResponsesModel({ model: 'gpt-test', ...config })
}

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agentId: 'agent-1',
    systemPrompt: '',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  }
}

function sentBody(call: RecordedCall | undefined): Record<string, unknown> {
  expect(call).toBeDefined()
  return JSON.parse(String(call?.init.body)) as Record<string, unknown>
}

async function collect(events: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const collected: StreamEvent[] = []
  for await (const event of events) collected.push(event)
  return collected
}

const textResponsePayload = {
  id: 'resp_1',
  status: 'completed',
  output: [
    {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Hello world' }],
    },
  ],
  usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
}

describe('OpenAIResponsesModel configuration', () => {
  it('defaults the endpoint to https://api.openai.com/v1/responses', async () => {
    const { fetchFn, calls } = recordingFetch(() => jsonResponse(textResponsePayload))
    await model({ fetch: fetchFn }).generate(request())
    expect(calls[0]?.url).toBe('https://api.openai.com/v1/responses')
  })

  it.each([
    ['https://example.com', 'https://example.com/v1/responses'],
    ['https://example.com/', 'https://example.com/v1/responses'],
    ['https://example.com/v1', 'https://example.com/v1/responses'],
    ['https://example.com/v1/', 'https://example.com/v1/responses'],
    ['https://example.com/v1/responses', 'https://example.com/v1/responses'],
    ['https://example.com/openai/v1', 'https://example.com/openai/v1/responses'],
    ['https://example.com/proxy', 'https://example.com/proxy/responses'],
  ])('normalizes baseUrl %s to %s', async (baseUrl, expected) => {
    const { fetchFn, calls } = recordingFetch(() => jsonResponse(textResponsePayload))
    await model({ baseUrl, fetch: fetchFn }).generate(request())
    expect(calls[0]?.url).toBe(expected)
  })

  it('rejects a relative base URL at construction', () => {
    expect(() => createOpenAIResponsesModel({ baseUrl: '/v1', model: 'gpt-test' })).toThrowError(AgentError)
  })

  it('rejects a missing model at construction', () => {
    expect(() => createOpenAIResponsesModel({ model: '   ' })).toThrowError(AgentError)
  })

  it('declares the expected capabilities', () => {
    const instance = createOpenAIResponsesModel({ model: 'gpt-test' })
    expect(new Set(instance.capabilities())).toEqual(
      new Set(['tools', 'streaming', 'reasoning_metadata', 'parallel_tool_calls', 'token_usage']),
    )
  })

  it('declares capability metadata identifying the adapter and configured model', () => {
    expect(createOpenAIResponsesModel({ model: 'gpt-test' }).capabilityMetadata()).toEqual({
      provider: 'openai-responses',
      apiType: 'openai_responses',
      model: 'gpt-test',
    })
  })
})

describe('OpenAIResponsesModel request mapping', () => {
  it('sends bearer auth, default headers, and JSON content type', async () => {
    const { fetchFn, calls } = recordingFetch(() => jsonResponse(textResponsePayload))
    await model({ apiKey: 'sk-test', defaultHeaders: { 'x-team': 'search' }, fetch: fetchFn }).generate(request())
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers['authorization']).toBe('Bearer sk-test')
    expect(headers['content-type']).toBe('application/json')
    expect(headers['x-team']).toBe('search')
  })

  it('adapter-managed headers override differently-cased default header keys without duplication', async () => {
    const { fetchFn, calls } = recordingFetch(() => jsonResponse(textResponsePayload))
    await model({
      apiKey: 'sk-test',
      defaultHeaders: { Authorization: 'Bearer proxy', 'Content-Type': 'text/plain', 'X-Team': 'search' },
      fetch: fetchFn,
    }).generate(request())
    const wire = new Headers(calls[0]?.init.headers as HeadersInit)
    expect(wire.get('authorization')).toBe('Bearer sk-test')
    expect(wire.get('content-type')).toBe('application/json')
    expect(wire.get('x-team')).toBe('search')
  })

  it('omits the authorization header without an api key', async () => {
    const { fetchFn, calls } = recordingFetch(() => jsonResponse(textResponsePayload))
    await model({ fetch: fetchFn }).generate(request())
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers['authorization']).toBeUndefined()
  })

  it('maps system prompt and active skills to instructions', async () => {
    const { fetchFn, calls } = recordingFetch(() => jsonResponse(textResponsePayload))
    await model({ fetch: fetchFn }).generate(
      request({
        systemPrompt: 'Be helpful.',
        activeSkills: [{ name: 'search', instructions: 'Prefer primary sources.' }],
      }),
    )
    expect(sentBody(calls[0])['instructions']).toBe('Be helpful.\n\nPrefer primary sources.')
  })

  it('omits instructions when system prompt and skills are empty', async () => {
    const { fetchFn, calls } = recordingFetch(() => jsonResponse(textResponsePayload))
    await model({ fetch: fetchFn }).generate(request())
    expect('instructions' in sentBody(calls[0])).toBe(false)
  })

  it('maps user, assistant, and tool messages to input items', async () => {
    const { fetchFn, calls } = recordingFetch(() => jsonResponse(textResponsePayload))
    await model({ fetch: fetchFn }).generate(
      request({
        messages: [
          { role: 'user', content: 'What is the weather?' },
          {
            role: 'assistant',
            content: 'Checking.',
            toolCalls: [{ id: 'call_1', name: 'get_weather', arguments: { city: 'Paris' } }],
          },
          { role: 'tool', content: 'sunny', toolCallId: 'call_1' },
        ],
      }),
    )
    expect(sentBody(calls[0])['input']).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What is the weather?' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking.' }] },
      { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'sunny' },
    ])
  })

  it('omits the assistant message item when content is empty', async () => {
    const { fetchFn, calls } = recordingFetch(() => jsonResponse(textResponsePayload))
    await model({ fetch: fetchFn }).generate(
      request({
        messages: [{ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'lookup', arguments: {} }] }],
      }),
    )
    expect(sentBody(calls[0])['input']).toEqual([
      { type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{}' },
    ])
  })

  it('replays preserved raw output items instead of remapping the assistant message', async () => {
    const rawItems = [
      { id: 'rs_1', type: 'reasoning', summary: [] },
      { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
    ]
    const { fetchFn, calls } = recordingFetch(() => jsonResponse(textResponsePayload))
    await model({ fetch: fetchFn }).generate(
      request({
        messages: [
          {
            role: 'assistant',
            content: 'ignored',
            toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { q: 'x' } }],
            metadata: { openai_responses_output: rawItems },
          },
          { role: 'tool', content: 'found', toolCallId: 'call_1' },
        ],
      }),
    )
    expect(sentBody(calls[0])['input']).toEqual([
      ...rawItems,
      { type: 'function_call_output', call_id: 'call_1', output: 'found' },
    ])
  })

  it('rejects preserved output metadata that is not an array of items', async () => {
    const { fetchFn } = recordingFetch(() => jsonResponse(textResponsePayload))
    await expect(
      model({ fetch: fetchFn }).generate(
        request({
          messages: [{ role: 'assistant', content: 'x', metadata: { openai_responses_output: 'bogus' } }],
        }),
      ),
    ).rejects.toMatchObject({ name: 'AgentError', category: 'config' })
  })

  it('maps tools, max_output_tokens, and store', async () => {
    const { fetchFn, calls } = recordingFetch(() => jsonResponse(textResponsePayload))
    await model({ maxTokens: 512, store: false, fetch: fetchFn }).generate(
      request({
        tools: [
          {
            name: 'get_weather',
            description: 'Look up weather',
            risk: 'write',
            parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
          },
          { name: 'noop', description: '' },
        ],
      }),
    )
    const body = sentBody(calls[0])
    expect(body['tools']).toEqual([
      {
        type: 'function',
        name: 'get_weather',
        description: 'Look up weather',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
      { type: 'function', name: 'noop', parameters: { type: 'object', properties: {} } },
    ])
    expect(body['max_output_tokens']).toBe(512)
    expect(body['store']).toBe(false)
    expect('stream' in body).toBe(false)
  })

  it('omits tools, max_output_tokens, and store when unset', async () => {
    const { fetchFn, calls } = recordingFetch(() => jsonResponse(textResponsePayload))
    await model({ fetch: fetchFn }).generate(request())
    const body = sentBody(calls[0])
    expect('tools' in body).toBe(false)
    expect('max_output_tokens' in body).toBe(false)
    expect('store' in body).toBe(false)
  })
})

describe('OpenAIResponsesModel response mapping', () => {
  it('maps text output, tool calls, raw output metadata, and usage', async () => {
    const payload = {
      id: 'resp_2',
      status: 'completed',
      output: [
        { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Let me check. ' }] },
        { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' },
        { id: 'msg_2', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'One moment.' }] },
      ],
      usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
    }
    const { fetchFn } = recordingFetch(() => jsonResponse(payload))
    const response = await model({ fetch: fetchFn }).generate(request())
    expect(response.message.role).toBe('assistant')
    expect(response.message.content).toBe('Let me check. One moment.')
    expect(response.toolCalls).toEqual([{ id: 'call_1', name: 'get_weather', arguments: { city: 'Paris' } }])
    expect(response.message.toolCalls).toEqual(response.toolCalls)
    expect(response.message.metadata?.['openai_responses_output']).toEqual(payload.output)
    expect(response.usage).toEqual({ inputTokens: 12, outputTokens: 7, totalTokens: 19 })
  })

  it('falls back to prompt/completion token names in usage', async () => {
    const payload = { ...textResponsePayload, usage: { prompt_tokens: 3, completion_tokens: 4 } }
    const { fetchFn } = recordingFetch(() => jsonResponse(payload))
    const response = await model({ fetch: fetchFn }).generate(request())
    expect(response.usage).toEqual({ inputTokens: 3, outputTokens: 4, totalTokens: 7 })
  })

  it('omits usage when the provider does not report it', async () => {
    const { fetchFn } = recordingFetch(() => jsonResponse({ output: textResponsePayload.output }))
    const response = await model({ fetch: fetchFn }).generate(request())
    expect(response.usage).toBeUndefined()
  })

  it('uses top-level output_text when message items carry no text', async () => {
    const { fetchFn } = recordingFetch(() =>
      jsonResponse({
        output: [{ id: 'fc_1', type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{}' }],
        output_text: 'aggregate text',
      }),
    )
    const response = await model({ fetch: fetchFn }).generate(request())
    expect(response.message.content).toBe('aggregate text')
    expect(response.toolCalls).toEqual([{ id: 'c1', name: 'lookup', arguments: {} }])
  })

  it('throws a decode error for invalid tool call argument JSON', async () => {
    const { fetchFn } = recordingFetch(() =>
      jsonResponse({
        output: [{ id: 'fc_1', type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{oops' }],
      }),
    )
    await expect(model({ fetch: fetchFn }).generate(request())).rejects.toMatchObject({
      name: 'AgentError',
      category: 'model',
      modelErrorSubcategory: 'decode_error',
    })
  })

  it('throws a decode error when the response has no output at all', async () => {
    const { fetchFn } = recordingFetch(() => jsonResponse({ output: [] }))
    await expect(model({ fetch: fetchFn }).generate(request())).rejects.toMatchObject({
      modelErrorSubcategory: 'decode_error',
    })
  })

  it('maps HTTP failures to sanitized model errors with diagnostics', async () => {
    const { fetchFn } = recordingFetch(() =>
      jsonResponse(
        { error: { message: 'SECRET DETAIL' } },
        { status: 429, headers: { 'x-request-id': 'req_9', 'retry-after': '7' } },
      ),
    )
    const failure = await model({ fetch: fetchFn })
      .generate(request())
      .then(() => undefined)
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AgentError)
    const agentError = failure as AgentError
    expect(agentError.code).toBe('model_error')
    expect(agentError.modelErrorSubcategory).toBe('rate_limited')
    expect(agentError.message).not.toContain('SECRET DETAIL')
    expect(agentError.providerDiagnostics).toMatchObject({
      provider: 'openai-responses',
      httpStatus: 429,
      endpointHost: 'api.openai.com',
      requestId: 'req_9',
      retryAfter: '7',
    })
  })

  it('maps transport failures with the cause preserved but not in the message', async () => {
    const { fetchFn } = recordingFetch(() => {
      throw new Error('socket exploded at 10.0.0.1')
    })
    const failure = await model({ fetch: fetchFn })
      .generate(request())
      .then(() => undefined)
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AgentError)
    const agentError = failure as AgentError
    expect(agentError.modelErrorSubcategory).toBe('transport_error')
    expect(agentError.message).not.toContain('socket exploded')
    expect((agentError.cause as Error).message).toContain('socket exploded')
  })

  it('maps unparsable response bodies to decode errors', async () => {
    const { fetchFn } = recordingFetch(() => new Response('not json', { status: 200 }))
    await expect(model({ fetch: fetchFn }).generate(request())).rejects.toMatchObject({
      modelErrorSubcategory: 'decode_error',
    })
  })
})

describe('OpenAIResponsesModel streaming', () => {
  it('sends stream:true and yields deltas then a done event assembled from response.completed', async () => {
    const { fetchFn, calls } = recordingFetch(() =>
      sseResponse([
        sseFrame('response.created', { response: { id: 'resp_1' } }),
        sseFrame('response.output_text.delta', { delta: 'Hello ' }),
        sseFrame('response.output_text.delta', { delta: 'world' }),
        sseFrame('response.completed', { response: textResponsePayload }),
      ]),
    )
    const events = await collect(model({ fetch: fetchFn }).stream(request()))
    expect(sentBody(calls[0])['stream']).toBe(true)
    expect(events).toEqual([
      { type: 'delta', delta: 'Hello ' },
      { type: 'delta', delta: 'world' },
      {
        type: 'done',
        message: {
          role: 'assistant',
          content: 'Hello world',
          metadata: { openai_responses_output: textResponsePayload.output },
        },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        finish: { reason: 'completed' },
      },
    ])
  })

  it('yields thinking deltas for reasoning summary and reasoning text events', async () => {
    const { fetchFn } = recordingFetch(() =>
      sseResponse([
        sseFrame('response.reasoning_summary_text.delta', { delta: 'thinking ' }),
        sseFrame('response.reasoning_text.delta', { delta: 'harder' }),
        sseFrame('response.output_text.delta', { delta: 'answer' }),
        sseFrame('response.completed', { response: textResponsePayload }),
      ]),
    )
    const events = await collect(model({ fetch: fetchFn }).stream(request()))
    expect(events.slice(0, 3)).toEqual([
      { type: 'thinking_delta', delta: 'thinking ' },
      { type: 'thinking_delta', delta: 'harder' },
      { type: 'delta', delta: 'answer' },
    ])
  })

  it('emits tool call boundaries and assembles tool calls in the done message', async () => {
    const functionCallItem = {
      id: 'fc_1',
      type: 'function_call',
      call_id: 'call_1',
      name: 'get_weather',
      arguments: '{"city":"Paris"}',
    }
    const { fetchFn } = recordingFetch(() =>
      sseResponse([
        sseFrame('response.output_item.added', {
          output_index: 0,
          item: { ...functionCallItem, arguments: '' },
        }),
        sseFrame('response.function_call_arguments.delta', { output_index: 0, item_id: 'fc_1', delta: '{"city":' }),
        sseFrame('response.function_call_arguments.delta', { output_index: 0, item_id: 'fc_1', delta: '"Paris"}' }),
        sseFrame('response.function_call_arguments.done', {
          output_index: 0,
          item_id: 'fc_1',
          arguments: '{"city":"Paris"}',
        }),
        sseFrame('response.output_item.done', { output_index: 0, item: functionCallItem }),
        sseFrame('response.completed', {
          response: {
            status: 'completed',
            output: [functionCallItem],
            usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
          },
        }),
      ]),
    )
    const events = await collect(model({ fetch: fetchFn }).stream(request()))
    expect(events).toEqual([
      { type: 'tool_call_start', toolCall: { id: 'call_1', name: 'get_weather', index: 0 } },
      { type: 'tool_call_done', toolCall: { id: 'call_1', name: 'get_weather', index: 0 } },
      {
        type: 'done',
        message: {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call_1', name: 'get_weather', arguments: { city: 'Paris' } }],
          metadata: { openai_responses_output: [functionCallItem] },
        },
        usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
        finish: { reason: 'completed' },
      },
    ])
  })

  it('ignores output items that are not function calls', async () => {
    const { fetchFn } = recordingFetch(() =>
      sseResponse([
        sseFrame('response.output_item.added', {
          output_index: 0,
          item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] },
        }),
        sseFrame('response.output_text.delta', { delta: 'Hello world' }),
        sseFrame('response.output_item.done', {
          output_index: 0,
          item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] },
        }),
        sseFrame('response.completed', { response: textResponsePayload }),
      ]),
    )
    const events = await collect(model({ fetch: fetchFn }).stream(request()))
    expect(events.map(event => event.type)).toEqual(['delta', 'done'])
  })

  it('falls back to accumulated text and streamed tool calls when completed omits output', async () => {
    const { fetchFn } = recordingFetch(() =>
      sseResponse([
        sseFrame('response.output_text.delta', { delta: 'partial ' }),
        sseFrame('response.output_text.delta', { delta: 'answer' }),
        sseFrame('response.output_item.added', {
          output_index: 0,
          item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":1}' },
        }),
        sseFrame('response.output_item.done', {
          output_index: 0,
          item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":1}' },
        }),
        sseFrame('response.completed', {
          response: { usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } },
        }),
      ]),
    )
    const events = await collect(model({ fetch: fetchFn }).stream(request()))
    const done = events.at(-1)
    expect(done).toEqual({
      type: 'done',
      message: {
        role: 'assistant',
        content: 'partial answer',
        toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { q: 1 } }],
      },
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      finish: { reason: 'completed' },
    })
  })

  it('emits a sanitized error event for provider failure events', async () => {
    const { fetchFn } = recordingFetch(() =>
      sseResponse([
        sseFrame('response.output_text.delta', { delta: 'par' }),
        sseFrame('response.failed', {
          response: { status: 'failed' },
          error: { code: 'boom', message: 'RAW PROVIDER TEXT' },
        }),
      ]),
    )
    const events = await collect(model({ fetch: fetchFn }).stream(request()))
    expect(events).toHaveLength(2)
    const last = events.at(-1)
    expect(last?.type).toBe('error')
    const error = (last as { type: 'error'; error: unknown }).error
    expect(error).toBeInstanceOf(AgentError)
    expect((error as AgentError).code).toBe('model_error')
    expect((error as AgentError).message).not.toContain('RAW PROVIDER TEXT')
  })

  it('emits an error event when the stream ends without response.completed', async () => {
    const { fetchFn } = recordingFetch(() => sseResponse([sseFrame('response.output_text.delta', { delta: 'x' })]))
    const events = await collect(model({ fetch: fetchFn }).stream(request()))
    expect(events.map(event => event.type)).toEqual(['delta', 'error'])
    const error = (events.at(-1) as { type: 'error'; error: unknown }).error
    expect((error as AgentError).modelErrorSubcategory).toBe('decode_error')
  })

  it('emits an error event for undecodable stream frames', async () => {
    const { fetchFn } = recordingFetch(() => sseResponse(['data: {not json\n\n']))
    const events = await collect(model({ fetch: fetchFn }).stream(request()))
    expect(events).toHaveLength(1)
    const error = (events[0] as { type: 'error'; error: unknown }).error
    expect((error as AgentError).modelErrorSubcategory).toBe('decode_error')
  })

  it('throws immediately when the stream connection is rejected', async () => {
    const { fetchFn } = recordingFetch(() => jsonResponse({ error: {} }, { status: 401 }))
    await expect(collect(model({ fetch: fetchFn }).stream(request()))).rejects.toMatchObject({
      name: 'AgentError',
      code: 'model_error',
      modelErrorSubcategory: 'auth',
    })
  })

  it('ends silently when the caller aborts mid-stream', async () => {
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller
        controller.enqueue(encoder.encode(sseFrame('response.output_text.delta', { delta: 'first' })))
      },
    })
    const { fetchFn } = recordingFetch(() => new Response(body, { status: 200 }))
    const abort = new AbortController()
    const iterator = model({ fetch: fetchFn }).stream(request(), { signal: abort.signal })[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.value).toEqual({ type: 'delta', delta: 'first' })
    abort.abort()
    const second = await iterator.next()
    expect(second.done).toBe(true)
    expect(controllerRef).toBeDefined()
  })

  it('defaults the finish reason to completed when status is missing', async () => {
    const { fetchFn } = recordingFetch(() =>
      sseResponse([
        sseFrame('response.output_text.delta', { delta: 'x' }),
        sseFrame('response.completed', { response: {} }),
      ]),
    )
    const events = await collect(model({ fetch: fetchFn }).stream(request()))
    const done = events.at(-1) as { type: 'done'; finish?: { reason?: string } }
    expect(done.type).toBe('done')
    expect(done.finish?.reason).toBe('completed')
  })
})
