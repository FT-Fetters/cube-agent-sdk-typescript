/**
 * Sanitized provider diagnostics and model error construction shared by all
 * provider adapters.
 *
 * Diagnostics and error messages intentionally reveal only metadata that is
 * safe to surface: provider name, endpoint host (never path, query string, or
 * credentials), HTTP status, request id, and rate limit headers. Raw provider
 * error bodies and transport failure text stay on the `cause` chain and never
 * enter an {@link AgentError} message.
 */

import type { ProviderDiagnostics } from '../types.js'
import { AgentError, isAbortError, type ModelErrorSubcategory } from '../errors.js'

const REQUEST_ID_HEADERS = ['x-request-id', 'request-id', 'anthropic-request-id'] as const
const RETRY_AFTER_HEADERS = ['retry-after'] as const
const RATE_LIMIT_LIMIT_HEADERS = [
  'x-ratelimit-limit',
  'ratelimit-limit',
  'anthropic-ratelimit-requests-limit',
  'anthropic-ratelimit-tokens-limit',
] as const
const RATE_LIMIT_REMAINING_HEADERS = [
  'x-ratelimit-remaining',
  'ratelimit-remaining',
  'anthropic-ratelimit-requests-remaining',
  'anthropic-ratelimit-tokens-remaining',
] as const
const RATE_LIMIT_RESET_HEADERS = [
  'x-ratelimit-reset',
  'ratelimit-reset',
  'anthropic-ratelimit-requests-reset',
  'anthropic-ratelimit-tokens-reset',
] as const

/**
 * Builds sanitized diagnostics from a provider HTTP response: endpoint host
 * only (no path/query/credentials), status, request id, retry-after, and
 * rate limit headers (standard and Anthropic variants). Absent or blank
 * values are omitted.
 */
export function diagnosticsFromResponse(
  provider: string,
  url: string,
  response: { status: number; headers: Headers },
): ProviderDiagnostics {
  const requestId = headerValue(response.headers, REQUEST_ID_HEADERS)
  const retryAfter = headerValue(response.headers, RETRY_AFTER_HEADERS)
  const rateLimitLimit = headerValue(response.headers, RATE_LIMIT_LIMIT_HEADERS)
  const rateLimitRemaining = headerValue(response.headers, RATE_LIMIT_REMAINING_HEADERS)
  const rateLimitReset = headerValue(response.headers, RATE_LIMIT_RESET_HEADERS)
  return {
    ...endpointDiagnostics(provider, url),
    ...(response.status !== 0 ? { httpStatus: response.status } : {}),
    ...(requestId !== '' ? { requestId } : {}),
    ...(retryAfter !== '' ? { retryAfter } : {}),
    ...(rateLimitLimit !== '' ? { rateLimitLimit } : {}),
    ...(rateLimitRemaining !== '' ? { rateLimitRemaining } : {}),
    ...(rateLimitReset !== '' ? { rateLimitReset } : {}),
  }
}

/**
 * Builds a model error for a provider HTTP failure. Subcategory: 401/403 →
 * `auth`, 429 → `rate_limited`, other 4xx → `bad_request`, 5xx →
 * `server_error`, anything else → `unknown`. The message carries only the
 * status and endpoint host — never the response body.
 */
export function modelErrorFromResponse(
  provider: string,
  url: string,
  status: number,
  headers: Headers,
): AgentError {
  const diagnostics = diagnosticsFromResponse(provider, url, { status, headers })
  return new AgentError('model', 'model_error', failureMessage(diagnostics, `request failed with status ${status}`), {
    providerDiagnostics: diagnostics,
    modelErrorSubcategory: subcategoryFromStatus(status),
  })
}

/**
 * Builds a model error for a fetch/transport failure. Abort and timeout
 * causes (anywhere in the cause chain) classify as `timeout`; everything
 * else as `transport_error`. The cause is preserved on the error chain but
 * its text never enters the message.
 */
export function modelErrorFromTransport(provider: string, url: string, cause: unknown): AgentError {
  const diagnostics = endpointDiagnostics(provider, url)
  const timedOut = isTimeoutLike(cause)
  return new AgentError(
    'model',
    'model_error',
    failureMessage(diagnostics, timedOut ? 'request timed out' : 'request transport failed'),
    {
      cause,
      providerDiagnostics: diagnostics,
      modelErrorSubcategory: timedOut ? 'timeout' : 'transport_error',
    },
  )
}

/**
 * Builds a model error for a provider response that could not be decoded
 * (e.g. JSON parse failure). Subcategory `decode_error`; the cause text
 * never enters the message.
 */
export function modelDecodeError(provider: string, url: string, cause: unknown): AgentError {
  const diagnostics = endpointDiagnostics(provider, url)
  return new AgentError('model', 'model_error', failureMessage(diagnostics, 'response decode failed'), {
    cause,
    providerDiagnostics: diagnostics,
    modelErrorSubcategory: 'decode_error',
  })
}

function endpointDiagnostics(provider: string, url: string): ProviderDiagnostics {
  const name = provider.trim()
  const host = endpointHost(url)
  return {
    ...(name !== '' ? { provider: name } : {}),
    ...(host !== '' ? { endpointHost: host } : {}),
  }
}

function endpointHost(url: string): string {
  try {
    return new URL(url.trim()).host
  } catch {
    return ''
  }
}

function headerValue(headers: Headers, names: readonly string[]): string {
  for (const name of names) {
    const value = headers.get(name)
    if (value !== null && value.trim() !== '') return value.trim()
  }
  return ''
}

function failureMessage(diagnostics: ProviderDiagnostics, detail: string): string {
  const name = diagnostics.provider ?? 'model provider'
  const host = diagnostics.endpointHost
  return `${name} ${detail}${host !== undefined ? ` (host ${host})` : ''}`
}

function subcategoryFromStatus(status: number): ModelErrorSubcategory {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate_limited'
  if (status >= 400 && status <= 499) return 'bad_request'
  if (status >= 500 && status <= 599) return 'server_error'
  return 'unknown'
}

function isTimeoutLike(error: unknown): boolean {
  if (isAbortError(error)) return true
  let current: unknown = error
  for (let depth = 0; depth < 64 && current !== undefined && current !== null; depth++) {
    if (current instanceof DOMException && current.name === 'TimeoutError') return true
    if (current instanceof Error && current.name === 'TimeoutError') return true
    current = current instanceof Error ? current.cause : undefined
  }
  return false
}
