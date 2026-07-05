/**
 * Model factory: one config shape dispatching to the built-in provider
 * adapters. Useful when the provider choice comes from configuration files
 * rather than code.
 */

import type { StreamModel } from '../types.js'
import { AgentError } from '../errors.js'
import { AnthropicMessagesModel } from './anthropic.js'
import { OpenAICompatibleModel } from './openai-chat.js'
import { OpenAIResponsesModel } from './openai-responses.js'

/** Wire protocol spoken by a built-in provider adapter. */
export type ModelAPIType = 'openai_compatible' | 'openai_responses' | 'anthropic_messages'

/** Provider-agnostic model configuration consumed by {@link createModel}. */
export interface ModelConfig {
  apiType: ModelAPIType
  /** Provider base URL; each adapter applies its own default and path normalization. */
  baseUrl?: string
  /** Credential; sent as `Authorization: Bearer` (OpenAI APIs) or `x-api-key` (Anthropic). */
  apiKey?: string
  /** Model name sent in the request body. */
  model: string
  /** Output token limit; adapters map it to their own request field. */
  maxTokens?: number
  /** Custom fetch implementation (tests, proxies, Electron nets). */
  fetch?: typeof fetch
}

/**
 * Creates the adapter matching `config.apiType`.
 *
 * Throws `AgentError('config', 'model_api_unsupported')` for unknown API
 * types; adapter constructor errors (e.g. empty model name, invalid base
 * URL) propagate unchanged.
 */
export function createModel(config: ModelConfig): StreamModel {
  const shared = {
    model: config.model,
    ...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}),
    ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
    ...(config.fetch !== undefined ? { fetch: config.fetch } : {}),
  }
  switch (config.apiType) {
    case 'openai_compatible':
      return new OpenAICompatibleModel({
        ...shared,
        ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
      })
    case 'openai_responses':
      return new OpenAIResponsesModel({
        ...shared,
        ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
      })
    case 'anthropic_messages':
      return new AnthropicMessagesModel({ ...shared, apiKey: config.apiKey ?? '' })
    default:
      throw new AgentError(
        'config',
        'model_api_unsupported',
        `unsupported model api type: ${String(config.apiType)}`,
      )
  }
}
