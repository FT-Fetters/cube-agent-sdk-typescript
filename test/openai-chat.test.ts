import { describe, expect, it } from 'vitest'

import {
  OpenAICompatibleModel,
  createOpenAICompatibleModel,
  type OpenAICompatibleConfig,
} from '../src/providers/openai-chat.js'
import { AgentError } from '../src/errors.js'
import type { ModelRequest, StreamEvent } from '../src/types.js'

interface RecordedRequest {
  url: string
  method: string | undefined
  headers: Record<string, string>
  body: Record<string, unknown> | undefined
}

function fetchStub(
  respond: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = []
  const stub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers: Record<string, string> = {}
    new Headers(init?.headers as HeadersInit | undefined).forEach((value, key) => {
      headers[key] = value
    })
    requests.push({
      url,
      method: init?.method,
      headers,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
    })
    return respond(url, init)
  }
  return { fetch: stub as typeof fetch, requests }
}

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  })
}

function sseBody(frames: string[], options: { close?: boolean } = {}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      if (options.close !== false) controller.close()
    },
  })
}

function sseResponse(chunks: Array<unknown | string>, options: { close?: boolean } = {}): Response {
  const frames = chunks.map(chunk => `data: ${typeof chunk === 'string' ? chunk : JSON.stringify(chunk)}\n\n`)
  return new Response(sseBody(frames, options), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function model(config: Partial<OpenAICompatibleConfig>, fetchImpl: typeof fetch): OpenAICompatibleModel {
  return new OpenAICompatibleModel({ model: 'gpt-test', fetch: fetchImpl, ...config })
}

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return { agentId: 'agent-1', systemPrompt: '', messages: [{ role: 'user', content: 'hi' }], ...overrides }
}

async function collect(iterable: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const event of iterable) events.push(event)
  return events
}

const okBody = {
  choices: [{ message: { role: 'assistant', content: 'hello' } }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
}

describe('configuration and endpoint normalization', () => {
  it('defaults to the OpenAI chat completions endpoint', async () => {
    const { fetch, requests } = fetchStub(() => jsonResponse(okBody))
    await model({}, fetch).generate(request())
    expect(requests[0]?.url).toBe('https://api.openai.com/v1/chat/completions')
    expect(requests[0]?.method).toBe('POST')
  })

  it('appends /chat/completions to a provider root base URL', async () => {
    const { fetch, requests } = fetchStub(() => jsonResponse(okBody))
    await model({ baseUrl: 'https://llm.example.com' }, fetch).generate(request())
    expect(requests[0]?.url).toBe('https://llm.example.com/chat/completions')
  })

  it('normalizes a base URL with path and trailing slash', async () => {
    const { fetch, requests } = fetchStub(() => jsonResponse(okBody))
    await model({ baseUrl: 'https://llm.example.com/v1/' }, fetch).generate(request())
    expect(requests[0]?.url).toBe('https://llm.example.com/v1/chat/completions')
  })

  it('keeps a full /chat/completions base URL as-is', async () => {
    const { fetch, requests } = fetchStub(() => jsonResponse(okBody))
    await model({ baseUrl: 'https://llm.example.com/v1/chat/completions' }, fetch).generate(request())
    expect(requests[0]?.url).toBe('https://llm.example.com/v1/chat/completions')
  })

  it('rejects a non-absolute base URL with a config error', () => {
    let thrown: unknown
    try {
      new OpenAICompatibleModel({ model: 'gpt-test', baseUrl: 'not a url' })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(AgentError)
    expect((thrown as AgentError).category).toBe('config')
    expect((thrown as AgentError).code).toBe('config')
  })

  it('rejects a blank model name with a config error', () => {
    expect(() => new OpenAICompatibleModel({ model: '   ' })).toThrowError(AgentError)
    expect(AgentError.is(captureError(() => new OpenAICompatibleModel({ model: '' })), 'config')).toBe(true)
  })

  it('sends bearer auth only when an api key is configured, plus default headers', async () => {
    const withKey = fetchStub(() => jsonResponse(okBody))
    await model({ apiKey: 'sk-test', defaultHeaders: { 'x-custom': 'yes' } }, withKey.fetch).generate(request())
    expect(withKey.requests[0]?.headers['authorization']).toBe('Bearer sk-test')
    expect(withKey.requests[0]?.headers['x-custom']).toBe('yes')
    expect(withKey.requests[0]?.headers['content-type']).toBe('application/json')

    const withoutKey = fetchStub(() => jsonResponse(okBody))
    await model({}, withoutKey.fetch).generate(request())
    expect(withoutKey.requests[0]?.headers['authorization']).toBeUndefined()
  })

  it('adapter-managed headers override differently-cased default header keys without duplication', async () => {
    const { fetch, requests } = fetchStub(() => jsonResponse(okBody))
    await model(
      {
        apiKey: 'sk-test',
        defaultHeaders: { Authorization: 'Bearer old', 'Content-Type': 'text/plain', 'X-Custom': 'yes' },
      },
      fetch,
    ).generate(request())
    expect(requests[0]?.headers['authorization']).toBe('Bearer sk-test')
    expect(requests[0]?.headers['content-type']).toBe('application/json')
    expect(requests[0]?.headers['x-custom']).toBe('yes')
  })

  it('createOpenAICompatibleModel returns a model instance', () => {
    expect(createOpenAICompatibleModel({ model: 'gpt-test' })).toBeInstanceOf(OpenAICompatibleModel)
  })
})

function captureError(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  return undefined
}

describe('generate request mapping', () => {
  it('maps system prompt, skills, history, tool calls, tool results, and tools', async () => {
    const { fetch, requests } = fetchStub(() => jsonResponse(okBody))
    await model({ maxTokens: 512, temperature: 0.25 }, fetch).generate(
      request({
        systemPrompt: 'You are helpful.',
        activeSkills: [{ name: 'search', description: 'Web search', instructions: 'Use the search tool.' }],
        messages: [
          { role: 'user', content: 'weather?', name: 'trias' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_1', name: 'get_weather', arguments: { city: 'Paris' } }],
          },
          { role: 'tool', content: 'sunny', toolCallId: 'call_1' },
        ],
        tools: [
          {
            name: 'get_weather',
            description: 'Get weather',
            risk: 'read',
            parameters: {
              type: 'object',
              properties: { city: { type: 'string' } },
              required: ['city'],
            },
          },
        ],
      }),
    )

    expect(requests[0]?.body).toEqual({
      model: 'gpt-test',
      max_tokens: 512,
      temperature: 0.25,
      messages: [
        {
          role: 'system',
          content: 'You are helpful.\n\nActive skills:\n\n## search\nWeb search\nUse the search tool.',
        },
        { role: 'user', content: 'weather?', name: 'trias' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
          ],
        },
        { role: 'tool', content: 'sunny', tool_call_id: 'call_1' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Get weather',
            parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
          },
        },
      ],
    })
  })

  it('gives schema-less tools an empty object schema', async () => {
    const { fetch, requests } = fetchStub(() => jsonResponse(okBody))
    await model({}, fetch).generate(request({ tools: [{ name: 'ping', description: 'Ping' }] }))
    expect(requests[0]?.body?.['tools']).toEqual([
      { type: 'function', function: { name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } } },
    ])
  })

  it('omits the system message when there is no system prompt and no skills', async () => {
    const { fetch, requests } = fetchStub(() => jsonResponse(okBody))
    await model({}, fetch).generate(request())
    expect(requests[0]?.body?.['messages']).toEqual([{ role: 'user', content: 'hi' }])
    expect(requests[0]?.body?.['stream']).toBeUndefined()
    expect(requests[0]?.body?.['stream_options']).toBeUndefined()
  })
})

describe('generate response mapping', () => {
  it('maps content and usage', async () => {
    const { fetch } = fetchStub(() => jsonResponse(okBody))
    const response = await model({}, fetch).generate(request())
    expect(response.message).toEqual({ role: 'assistant', content: 'hello' })
    expect(response.toolCalls).toBeUndefined()
    expect(response.usage).toEqual({ inputTokens: 3, outputTokens: 2, totalTokens: 5 })
  })

  it('parses tool calls onto the response and the assistant message', async () => {
    const { fetch } = fetchStub(() =>
      jsonResponse({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
              ],
            },
          },
        ],
      }),
    )
    const response = await model({}, fetch).generate(request())
    expect(response.message.content).toBe('')
    expect(response.toolCalls).toEqual([{ id: 'call_1', name: 'get_weather', arguments: { city: 'Paris' } }])
    expect(response.message.toolCalls).toEqual(response.toolCalls)
    expect(response.message.toolCalls).not.toBe(response.toolCalls)
    expect(response.usage).toBeUndefined()
  })

  it('rejects invalid tool call argument JSON as a decode error', async () => {
    const { fetch } = fetchStub(() =>
      jsonResponse({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'x', arguments: '{oops' } }],
            },
          },
        ],
      }),
    )
    const error = await model({}, fetch).generate(request()).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AgentError)
    expect((error as AgentError).modelErrorSubcategory).toBe('decode_error')
  })

  it('rejects empty tool call arguments as a decode error', async () => {
    const { fetch } = fetchStub(() =>
      jsonResponse({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'x', arguments: '' } }],
            },
          },
        ],
      }),
    )
    const error = await model({}, fetch).generate(request()).catch((e: unknown) => e)
    expect((error as AgentError).modelErrorSubcategory).toBe('decode_error')
  })

  it('rejects non-string response message content as a decode error', async () => {
    const { fetch } = fetchStub(() =>
      jsonResponse({
        choices: [{ message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }],
      }),
    )
    const error = await model({}, fetch).generate(request()).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AgentError)
    expect((error as AgentError).modelErrorSubcategory).toBe('decode_error')
  })

  it('rejects a response without choices as a decode error', async () => {
    const { fetch } = fetchStub(() => jsonResponse({ choices: [] }))
    const error = await model({}, fetch).generate(request()).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AgentError)
    expect((error as AgentError).category).toBe('model')
    expect((error as AgentError).modelErrorSubcategory).toBe('decode_error')
  })

  it('rejects a non-JSON body as a decode error', async () => {
    const { fetch } = fetchStub(() => new Response('<html>oops</html>', { status: 200 }))
    const error = await model({}, fetch).generate(request()).catch((e: unknown) => e)
    expect((error as AgentError).modelErrorSubcategory).toBe('decode_error')
  })

  it.each([
    [401, 'auth'],
    [429, 'rate_limited'],
    [500, 'server_error'],
  ] as const)('maps HTTP %d to a model error with subcategory %s', async (status, subcategory) => {
    const { fetch } = fetchStub(() => new Response('{"error":{"message":"sk-leak"}}', { status }))
    const error = await model({}, fetch).generate(request()).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AgentError)
    expect((error as AgentError).code).toBe('model_error')
    expect((error as AgentError).modelErrorSubcategory).toBe(subcategory)
    expect((error as AgentError).message).not.toContain('sk-leak')
    expect((error as AgentError).providerDiagnostics?.httpStatus).toBe(status)
    expect((error as AgentError).providerDiagnostics?.endpointHost).toBe('api.openai.com')
  })

  it('maps fetch failures to transport errors', async () => {
    const { fetch } = fetchStub(() => {
      throw new TypeError('fetch failed')
    })
    const error = await model({}, fetch).generate(request()).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AgentError)
    expect((error as AgentError).modelErrorSubcategory).toBe('transport_error')
  })

  it('omits usage when the provider does not report it', async () => {
    const { fetch } = fetchStub(() => jsonResponse({ choices: [{ message: { role: 'assistant', content: 'x' } }] }))
    const response = await model({}, fetch).generate(request())
    expect(response.usage).toBeUndefined()
  })
})

describe('stream', () => {
  it('requests streaming with usage in the final chunk', async () => {
    const { fetch, requests } = fetchStub(() =>
      sseResponse([{ choices: [{ delta: { content: 'hi' } }] }, '[DONE]']),
    )
    await collect(model({}, fetch).stream(request()))
    expect(requests[0]?.body?.['stream']).toBe(true)
    expect(requests[0]?.body?.['stream_options']).toEqual({ include_usage: true })
    expect(requests[0]?.headers['accept']).toBe('text/event-stream')
  })

  it('forwards text deltas and assembles the final message with usage and finish reason', async () => {
    const { fetch } = fetchStub(() =>
      sseResponse([
        { choices: [{ delta: { role: 'assistant', content: '' } }] },
        { choices: [{ delta: { content: 'Hel' } }] },
        { choices: [{ delta: { content: 'lo' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } },
        '[DONE]',
      ]),
    )
    const events = await collect(model({}, fetch).stream(request()))
    expect(events).toEqual([
      { type: 'delta', delta: 'Hel' },
      { type: 'delta', delta: 'lo' },
      {
        type: 'done',
        message: { role: 'assistant', content: 'Hello' },
        usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 },
        finish: { reason: 'stop' },
      },
    ])
  })

  it('accumulates streamed tool-call fragments by index and emits boundaries', async () => {
    const { fetch } = fetchStub(() =>
      sseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }],
              },
            },
          ],
        },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'get_time', arguments: '{"zone":"UTC"}' } }],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 20, completion_tokens: 9, total_tokens: 29 } },
        '[DONE]',
      ]),
    )
    const events = await collect(model({}, fetch).stream(request()))
    expect(events).toEqual([
      { type: 'tool_call_start', toolCall: { id: 'call_1', name: 'get_weather', index: 0 } },
      { type: 'tool_call_done', toolCall: { id: 'call_1', name: 'get_weather', index: 0 } },
      { type: 'tool_call_start', toolCall: { id: 'call_2', name: 'get_time', index: 1 } },
      { type: 'tool_call_done', toolCall: { id: 'call_2', name: 'get_time', index: 1 } },
      {
        type: 'done',
        message: {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'call_1', name: 'get_weather', arguments: { city: 'Paris' } },
            { id: 'call_2', name: 'get_time', arguments: { zone: 'UTC' } },
          ],
        },
        usage: { inputTokens: 20, outputTokens: 9, totalTokens: 29 },
        finish: { reason: 'tool_calls' },
      },
    ])
  })

  it('delays tool_call_start until a fragment carries the name', async () => {
    const { fetch } = fetchStub(() =>
      sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_9', function: { arguments: '{' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'lookup', arguments: '}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        '[DONE]',
      ]),
    )
    const events = await collect(model({}, fetch).stream(request()))
    expect(events).toEqual([
      { type: 'tool_call_start', toolCall: { id: 'call_9', name: 'lookup', index: 0 } },
      { type: 'tool_call_done', toolCall: { id: 'call_9', name: 'lookup', index: 0 } },
      {
        type: 'done',
        message: { role: 'assistant', content: '', toolCalls: [{ id: 'call_9', name: 'lookup', arguments: {} }] },
        finish: { reason: 'tool_calls' },
      },
    ])
  })

  it('emits a decode error when accumulated tool arguments are invalid JSON', async () => {
    const { fetch } = fetchStub(() =>
      sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'x', arguments: '{bad' } }] } }] },
        '[DONE]',
      ]),
    )
    const events = await collect(model({}, fetch).stream(request()))
    const last = events[events.length - 1]
    expect(last?.type).toBe('error')
    const error = (last as Extract<StreamEvent, { type: 'error' }>).error
    expect(error).toBeInstanceOf(AgentError)
    expect((error as AgentError).modelErrorSubcategory).toBe('decode_error')
    expect(events.filter(event => event.type === 'done')).toHaveLength(0)
  })

  it('emits a terminal decode error for non-string stream delta content', async () => {
    const { fetch } = fetchStub(() =>
      sseResponse([
        { choices: [{ delta: { content: 'par' } }] },
        { choices: [{ delta: { content: [{ type: 'text', text: 'tial' }] } }] },
        '[DONE]',
      ]),
    )
    const events = await collect(model({}, fetch).stream(request()))
    expect(events.map(event => event.type)).toEqual(['delta', 'error'])
    const error = (events[1] as Extract<StreamEvent, { type: 'error' }>).error
    expect(error).toBeInstanceOf(AgentError)
    expect((error as AgentError).modelErrorSubcategory).toBe('decode_error')
    expect(events.filter(event => event.type === 'done')).toHaveLength(0)
  })

  it('turns a mid-stream provider error into a terminal error event without provider text', async () => {
    const { fetch } = fetchStub(() =>
      sseResponse([
        { choices: [{ delta: { content: 'par' } }] },
        { error: { message: 'secret provider detail', type: 'server_error' } },
        { choices: [{ delta: { content: 'never' } }] },
        '[DONE]',
      ]),
    )
    const events = await collect(model({}, fetch).stream(request()))
    expect(events.map(event => event.type)).toEqual(['delta', 'error'])
    const error = (events[1] as Extract<StreamEvent, { type: 'error' }>).error
    expect(error).toBeInstanceOf(AgentError)
    expect((error as AgentError).code).toBe('model_error')
    expect((error as AgentError).message).not.toContain('secret provider detail')
  })

  it('throws immediately on an HTTP error at connect time', async () => {
    const { fetch } = fetchStub(() => new Response('nope', { status: 503 }))
    const error = await collect(model({}, fetch).stream(request())).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AgentError)
    expect((error as AgentError).modelErrorSubcategory).toBe('server_error')
    expect((error as AgentError).providerDiagnostics?.httpStatus).toBe(503)
  })

  it('emits a decode error when the stream ends without the done marker', async () => {
    const { fetch } = fetchStub(() => sseResponse([{ choices: [{ delta: { content: 'hi' } }] }]))
    const events = await collect(model({}, fetch).stream(request()))
    expect(events.map(event => event.type)).toEqual(['delta', 'error'])
    const error = (events[1] as Extract<StreamEvent, { type: 'error' }>).error
    expect((error as AgentError).modelErrorSubcategory).toBe('decode_error')
  })

  it('ends silently when the caller aborts mid-stream', async () => {
    const { fetch } = fetchStub(() =>
      sseResponse([{ choices: [{ delta: { content: 'partial' } }] }], { close: false }),
    )
    const controller = new AbortController()
    const iterator = model({}, fetch).stream(request(), { signal: controller.signal })[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.value).toEqual({ type: 'delta', delta: 'partial' })
    controller.abort()
    const second = await iterator.next()
    expect(second.done).toBe(true)
  })
})

describe('capabilities', () => {
  it('declares tools, streaming, parallel tool calls, and token usage', () => {
    const capabilities = new Set(new OpenAICompatibleModel({ model: 'gpt-test' }).capabilities())
    expect(capabilities).toEqual(new Set(['tools', 'streaming', 'parallel_tool_calls', 'token_usage']))
  })

  it('declares capability metadata identifying the adapter and configured model', () => {
    expect(new OpenAICompatibleModel({ model: 'gpt-test' }).capabilityMetadata()).toEqual({
      provider: 'openai-compatible',
      apiType: 'openai_compatible',
      model: 'gpt-test',
    })
  })
})
