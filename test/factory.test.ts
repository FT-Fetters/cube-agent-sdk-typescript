import { describe, expect, it } from 'vitest'

import { createModel, type ModelAPIType, type ModelConfig } from '../src/providers/factory.js'
import { AnthropicMessagesModel } from '../src/providers/anthropic.js'
import { OpenAICompatibleModel } from '../src/providers/openai-chat.js'
import { OpenAIResponsesModel } from '../src/providers/openai-responses.js'
import { AgentError } from '../src/errors.js'
import { isStreamModel, type ModelRequest } from '../src/types.js'

interface RecordedRequest {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

function fetchStub(body: unknown): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = []
  const stub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers: Record<string, string> = {}
    new Headers(init?.headers as HeadersInit | undefined).forEach((value, key) => {
      headers[key] = value
    })
    requests.push({
      url,
      headers,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    })
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return { fetch: stub as typeof fetch, requests }
}

function request(): ModelRequest {
  return { agentId: 'agent-1', systemPrompt: '', messages: [{ role: 'user', content: 'hi' }] }
}

const responsesOkBody = {
  output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
}

function config(overrides: Partial<ModelConfig> & { apiType: ModelConfig['apiType'] }): ModelConfig {
  return { model: 'test-model', ...overrides }
}

describe('createModel dispatch', () => {
  it('creates an OpenAICompatibleModel for openai_compatible', () => {
    const model = createModel(config({ apiType: 'openai_compatible' }))
    expect(model).toBeInstanceOf(OpenAICompatibleModel)
    expect(isStreamModel(model)).toBe(true)
  })

  it('creates an OpenAIResponsesModel for openai_responses', () => {
    const model = createModel(config({ apiType: 'openai_responses' }))
    expect(model).toBeInstanceOf(OpenAIResponsesModel)
    expect(isStreamModel(model)).toBe(true)
  })

  it('creates an AnthropicMessagesModel for anthropic_messages', () => {
    const model = createModel(config({ apiType: 'anthropic_messages', apiKey: 'sk-test' }))
    expect(model).toBeInstanceOf(AnthropicMessagesModel)
    expect(isStreamModel(model)).toBe(true)
  })

  it('accepts the Go SDK hyphenated spellings as aliases', () => {
    expect(createModel(config({ apiType: 'openai-compatible' }))).toBeInstanceOf(OpenAICompatibleModel)
    expect(createModel(config({ apiType: 'openai-responses' }))).toBeInstanceOf(OpenAIResponsesModel)
    const anthropic = createModel(config({ apiType: 'anthropic-messages', apiKey: 'sk-test' }))
    expect(anthropic).toBeInstanceOf(AnthropicMessagesModel)
    expect(isStreamModel(anthropic)).toBe(true)
  })

  it('throws model_api_unsupported for an unknown api type', () => {
    let caught: unknown
    try {
      createModel(config({ apiType: 'grpc_thing' as ModelAPIType }))
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AgentError)
    const error = caught as AgentError
    expect(error.category).toBe('config')
    expect(error.code).toBe('model_api_unsupported')
    expect(AgentError.is(caught, 'model_api_unsupported')).toBe(true)
  })

  it('throws model_api_unsupported for unknown hyphenated values, echoing the original spelling', () => {
    let caught: unknown
    try {
      createModel(config({ apiType: 'grpc-thing' as ModelAPIType }))
    } catch (error) {
      caught = error
    }
    expect(AgentError.is(caught, 'model_api_unsupported')).toBe(true)
    expect((caught as AgentError).message).toContain('grpc-thing')
  })

  it('propagates adapter config errors (empty model name)', () => {
    expect(() => createModel({ apiType: 'openai_compatible', model: '   ' })).toThrowError(AgentError)
    expect(() => createModel({ apiType: 'openai_responses', model: '' })).toThrowError(AgentError)
    expect(() => createModel({ apiType: 'anthropic_messages', model: '', apiKey: 'k' })).toThrowError(AgentError)
  })
})

describe('createModel config threading', () => {
  it('threads baseUrl/apiKey/model/maxTokens/fetch to the chat completions adapter', async () => {
    const { fetch, requests } = fetchStub({ choices: [{ message: { role: 'assistant', content: 'ok' } }] })
    const model = createModel({
      apiType: 'openai_compatible',
      baseUrl: 'https://example.test/v1',
      apiKey: 'key-chat',
      model: 'chat-model',
      maxTokens: 128,
      fetch,
    })
    await model.generate(request())
    expect(requests).toHaveLength(1)
    const sent = requests[0]!
    expect(sent.url).toBe('https://example.test/v1/chat/completions')
    expect(sent.headers['authorization']).toBe('Bearer key-chat')
    expect(sent.body['model']).toBe('chat-model')
    expect(sent.body['max_tokens']).toBe(128)
  })

  it('threads baseUrl/apiKey/model/maxTokens/fetch to the responses adapter', async () => {
    const { fetch, requests } = fetchStub(responsesOkBody)
    const model = createModel({
      apiType: 'openai_responses',
      baseUrl: 'https://example.test',
      apiKey: 'key-resp',
      model: 'resp-model',
      maxTokens: 256,
      fetch,
    })
    await model.generate(request())
    expect(requests).toHaveLength(1)
    const sent = requests[0]!
    expect(sent.url).toBe('https://example.test/v1/responses')
    expect(sent.headers['authorization']).toBe('Bearer key-resp')
    expect(sent.body['model']).toBe('resp-model')
    expect(sent.body['max_output_tokens']).toBe(256)
  })

  it('threads baseUrl/apiKey/model/maxTokens/fetch to the anthropic adapter', async () => {
    const { fetch, requests } = fetchStub({ content: [] })
    const model = createModel({
      apiType: 'anthropic_messages',
      baseUrl: 'https://example.test',
      apiKey: 'key-anthropic',
      model: 'claude-test',
      maxTokens: 512,
      fetch,
    })
    await model.generate(request())
    expect(requests).toHaveLength(1)
    const sent = requests[0]!
    expect(sent.url).toBe('https://example.test/v1/messages')
    expect(sent.headers['x-api-key']).toBe('key-anthropic')
    expect(sent.headers['anthropic-version']).toBe('2023-06-01')
    expect(sent.body['model']).toBe('claude-test')
    expect(sent.body['max_tokens']).toBe(512)
  })

  it('threads config through an alias exactly like the canonical spelling', async () => {
    const { fetch, requests } = fetchStub({ content: [] })
    const model = createModel({
      apiType: 'anthropic-messages',
      baseUrl: 'https://example.test',
      apiKey: 'key-anthropic',
      model: 'claude-test',
      maxTokens: 512,
      fetch,
    })
    await model.generate(request())
    const sent = requests[0]!
    expect(sent.url).toBe('https://example.test/v1/messages')
    expect(sent.headers['x-api-key']).toBe('key-anthropic')
    expect(sent.body['model']).toBe('claude-test')
    expect(sent.body['max_tokens']).toBe(512)
  })

  it('uses each provider default endpoint when baseUrl is omitted', async () => {
    const { fetch, requests } = fetchStub({ choices: [{ message: { role: 'assistant', content: 'ok' } }] })
    await createModel({ apiType: 'openai_compatible', model: 'm', fetch }).generate(request())
    expect(requests[0]!.url).toBe('https://api.openai.com/v1/chat/completions')

    const responses = fetchStub(responsesOkBody)
    await createModel({ apiType: 'openai_responses', model: 'm', fetch: responses.fetch }).generate(request())
    expect(responses.requests[0]!.url).toBe('https://api.openai.com/v1/responses')

    const anthropic = fetchStub({ content: [] })
    await createModel({ apiType: 'anthropic_messages', model: 'm', apiKey: 'k', fetch: anthropic.fetch }).generate(
      request(),
    )
    expect(anthropic.requests[0]!.url).toBe('https://api.anthropic.com/v1/messages')
  })

  it('constructs an anthropic model without an apiKey and omits the auth header', async () => {
    const { fetch, requests } = fetchStub({ content: [] })
    const model = createModel({ apiType: 'anthropic_messages', model: 'claude-test', fetch })
    expect(model).toBeInstanceOf(AnthropicMessagesModel)
    await model.generate(request())
    expect(requests[0]!.headers['x-api-key']).toBeUndefined()
  })

  it('omits keyless auth on the openai adapters when apiKey is not set', async () => {
    const chat = fetchStub({ choices: [{ message: { role: 'assistant', content: 'ok' } }] })
    await createModel({ apiType: 'openai_compatible', model: 'm', fetch: chat.fetch }).generate(request())
    expect(chat.requests[0]!.headers['authorization']).toBeUndefined()

    const responses = fetchStub(responsesOkBody)
    await createModel({ apiType: 'openai_responses', model: 'm', fetch: responses.fetch }).generate(request())
    expect(responses.requests[0]!.headers['authorization']).toBeUndefined()
  })
})
