import { describe, expect, it } from 'vitest'

import {
  diagnosticsFromResponse,
  modelDecodeError,
  modelErrorFromResponse,
  modelErrorFromTransport,
} from '../src/providers/diagnostics.js'
import { AgentError } from '../src/errors.js'

const SECRET_URL = 'https://user:sk-secret@api.example.com/v1/messages?api_key=sk-verysecret&beta=1'

describe('diagnosticsFromResponse', () => {
  it('extracts safe response metadata', () => {
    const headers = new Headers({
      'x-request-id': 'req_123',
      'retry-after': '30',
      'x-ratelimit-limit': '1000',
      'x-ratelimit-remaining': '5',
      'x-ratelimit-reset': '2026-07-03T00:00:00Z',
    })
    const diagnostics = diagnosticsFromResponse('anthropic', SECRET_URL, { status: 429, headers })
    expect(diagnostics).toEqual({
      provider: 'anthropic',
      httpStatus: 429,
      endpointHost: 'api.example.com',
      requestId: 'req_123',
      retryAfter: '30',
      rateLimitLimit: '1000',
      rateLimitRemaining: '5',
      rateLimitReset: '2026-07-03T00:00:00Z',
    })
  })

  it('keeps only the host: no path, query, or credentials', () => {
    const diagnostics = diagnosticsFromResponse('openai', SECRET_URL, { status: 500, headers: new Headers() })
    expect(diagnostics.endpointHost).toBe('api.example.com')
    const serialized = JSON.stringify(diagnostics)
    expect(serialized).not.toContain('sk-secret')
    expect(serialized).not.toContain('sk-verysecret')
    expect(serialized).not.toContain('/v1/messages')
    expect(serialized).not.toContain('api_key')
  })

  it('preserves a non-default port in the endpoint host', () => {
    const diagnostics = diagnosticsFromResponse('local', 'http://localhost:8080/v1/chat', {
      status: 502,
      headers: new Headers(),
    })
    expect(diagnostics.endpointHost).toBe('localhost:8080')
  })

  it('falls back through request id header variants', () => {
    for (const name of ['x-request-id', 'request-id', 'anthropic-request-id']) {
      const diagnostics = diagnosticsFromResponse('p', 'https://h.example', {
        status: 500,
        headers: new Headers({ [name]: 'req_abc' }),
      })
      expect(diagnostics.requestId).toBe('req_abc')
    }
  })

  it('prefers x-request-id over the other request id headers', () => {
    const diagnostics = diagnosticsFromResponse('p', 'https://h.example', {
      status: 500,
      headers: new Headers({ 'anthropic-request-id': 'req_anthropic', 'x-request-id': 'req_x' }),
    })
    expect(diagnostics.requestId).toBe('req_x')
  })

  it('reads anthropic rate limit header variants', () => {
    const diagnostics = diagnosticsFromResponse('anthropic', 'https://api.anthropic.com', {
      status: 429,
      headers: new Headers({
        'anthropic-ratelimit-requests-limit': '50',
        'anthropic-ratelimit-requests-remaining': '0',
        'anthropic-ratelimit-requests-reset': '2026-07-03T01:00:00Z',
      }),
    })
    expect(diagnostics.rateLimitLimit).toBe('50')
    expect(diagnostics.rateLimitRemaining).toBe('0')
    expect(diagnostics.rateLimitReset).toBe('2026-07-03T01:00:00Z')
  })

  it('omits fields for absent or blank headers', () => {
    const diagnostics = diagnosticsFromResponse('p', 'https://h.example', {
      status: 500,
      headers: new Headers({ 'x-request-id': '   ' }),
    })
    expect(diagnostics).toEqual({ provider: 'p', httpStatus: 500, endpointHost: 'h.example' })
    expect('requestId' in diagnostics).toBe(false)
    expect('retryAfter' in diagnostics).toBe(false)
  })

  it('omits the endpoint host for unparseable URLs', () => {
    const diagnostics = diagnosticsFromResponse('p', 'not a url', { status: 500, headers: new Headers() })
    expect('endpointHost' in diagnostics).toBe(false)
  })
})

describe('modelErrorFromResponse', () => {
  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [429, 'rate_limited'],
    [400, 'bad_request'],
    [404, 'bad_request'],
    [422, 'bad_request'],
    [500, 'server_error'],
    [503, 'server_error'],
    [599, 'server_error'],
  ] as const)('maps status %d to subcategory %s', (status, subcategory) => {
    const error = modelErrorFromResponse('anthropic', SECRET_URL, status, new Headers())
    expect(error).toBeInstanceOf(AgentError)
    expect(error.category).toBe('model')
    expect(error.code).toBe('model_error')
    expect(error.modelErrorSubcategory).toBe(subcategory)
  })

  it('maps non-error statuses to unknown', () => {
    expect(modelErrorFromResponse('p', SECRET_URL, 302, new Headers()).modelErrorSubcategory).toBe('unknown')
    expect(modelErrorFromResponse('p', SECRET_URL, 0, new Headers()).modelErrorSubcategory).toBe('unknown')
  })

  it('message contains status and host only, never path, query, or body text', () => {
    const error = modelErrorFromResponse('anthropic', SECRET_URL, 429, new Headers({ 'retry-after': '10' }))
    expect(error.message).toContain('429')
    expect(error.message).toContain('api.example.com')
    expect(error.message).not.toContain('sk-secret')
    expect(error.message).not.toContain('sk-verysecret')
    expect(error.message).not.toContain('/v1/messages')
    expect(error.message).not.toContain('?')
  })

  it('attaches provider diagnostics from the response', () => {
    const error = modelErrorFromResponse('anthropic', SECRET_URL, 429, new Headers({ 'x-request-id': 'req_1' }))
    expect(error.providerDiagnostics).toEqual({
      provider: 'anthropic',
      httpStatus: 429,
      endpointHost: 'api.example.com',
      requestId: 'req_1',
    })
  })
})

describe('modelErrorFromTransport', () => {
  it('classifies abort errors as timeout', () => {
    const cause = new DOMException('The operation was aborted.', 'AbortError')
    const error = modelErrorFromTransport('openai', SECRET_URL, cause)
    expect(error.category).toBe('model')
    expect(error.code).toBe('model_error')
    expect(error.modelErrorSubcategory).toBe('timeout')
    expect(error.cause).toBe(cause)
  })

  it('classifies TimeoutError (AbortSignal.timeout) as timeout', () => {
    const cause = new DOMException('The operation timed out.', 'TimeoutError')
    const error = modelErrorFromTransport('openai', SECRET_URL, cause)
    expect(error.modelErrorSubcategory).toBe('timeout')
  })

  it('classifies abort errors nested in a cause chain as timeout', () => {
    const inner = new Error('boom')
    inner.name = 'AbortError'
    const cause = new TypeError('fetch failed', { cause: inner })
    const error = modelErrorFromTransport('openai', SECRET_URL, cause)
    expect(error.modelErrorSubcategory).toBe('timeout')
  })

  it('classifies other fetch failures as transport_error', () => {
    const cause = new TypeError('fetch failed')
    const error = modelErrorFromTransport('openai', SECRET_URL, cause)
    expect(error.modelErrorSubcategory).toBe('transport_error')
    expect(error.cause).toBe(cause)
  })

  it('message reveals host only and never the cause text or full URL', () => {
    const cause = new TypeError('connect ECONNREFUSED user:sk-secret@api.example.com')
    const error = modelErrorFromTransport('openai', SECRET_URL, cause)
    expect(error.message).toContain('api.example.com')
    expect(error.message).not.toContain('ECONNREFUSED')
    expect(error.message).not.toContain('sk-secret')
    expect(error.message).not.toContain('/v1/messages')
  })

  it('attaches endpoint-only diagnostics without an http status', () => {
    const error = modelErrorFromTransport('openai', SECRET_URL, new TypeError('fetch failed'))
    expect(error.providerDiagnostics).toEqual({ provider: 'openai', endpointHost: 'api.example.com' })
  })
})

describe('modelDecodeError', () => {
  it('classifies decode failures with the cause preserved', () => {
    const cause = new SyntaxError('Unexpected token < in JSON at position 0')
    const error = modelDecodeError('anthropic', SECRET_URL, cause)
    expect(error).toBeInstanceOf(AgentError)
    expect(error.category).toBe('model')
    expect(error.code).toBe('model_error')
    expect(error.modelErrorSubcategory).toBe('decode_error')
    expect(error.cause).toBe(cause)
    expect(error.providerDiagnostics).toEqual({ provider: 'anthropic', endpointHost: 'api.example.com' })
  })

  it('message never contains the cause text', () => {
    const cause = new SyntaxError('Unexpected token from body: {"secret":"sk-verysecret"}')
    const error = modelDecodeError('anthropic', SECRET_URL, cause)
    expect(error.message).not.toContain('sk-verysecret')
    expect(error.message).not.toContain('Unexpected token')
  })

  it('supports AgentError.is matching through the chain', () => {
    const error = modelDecodeError('anthropic', SECRET_URL, new SyntaxError('bad json'))
    expect(AgentError.is(error, 'model_error')).toBe(true)
  })
})
