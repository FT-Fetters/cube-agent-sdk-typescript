/**
 * Anthropic Messages API adapter.
 *
 * Maps the SDK's {@link ModelRequest}/{@link ModelResponse} contracts onto the
 * Anthropic Messages wire format over `fetch`, including SSE streaming.
 * Assistant messages keep the provider's raw content blocks under
 * `metadata['anthropic_messages_content']` so thinking / redacted_thinking
 * blocks and their signatures replay verbatim on later rounds (the key is
 * shared with the Go SDK for session interop).
 */

import type {
  Message,
  ModelCallOptions,
  ModelRequest,
  ModelResponse,
  ProviderDiagnostics,
  StreamEvent,
  StreamModel,
  StreamToolCallInfo,
  TokenUsage,
  ToolCall,
  ToolDescriptor,
} from '../types.js'
import { isZeroTokenUsage } from '../types.js'
import type { ModelCapabilitiesProvider, ModelCapability, ModelCapabilityMetadata } from '../capabilities.js'
import { AgentError, isAbortError, type ModelErrorSubcategory } from '../errors.js'
import { parseSSEStream } from './sse.js'
import {
  diagnosticsFromResponse,
  modelDecodeError,
  modelErrorFromResponse,
  modelErrorFromTransport,
} from './diagnostics.js'

/**
 * Message metadata key holding the provider's raw content block array.
 * Byte-compatible with the Go SDK; never rename.
 */
export const ANTHROPIC_MESSAGES_CONTENT_METADATA_KEY = 'anthropic_messages_content'

const PROVIDER = 'anthropic-messages'
const DEFAULT_BASE_URL = 'https://api.anthropic.com'
const MESSAGES_PATH = '/v1/messages'
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01'
const DEFAULT_MAX_TOKENS = 4096
const MAX_ERROR_BODY_BYTES = 16 * 1024

/** Anthropic extended/adaptive thinking configuration passed through per request. */
export interface AnthropicThinkingConfig {
  type: string
  display?: string
  budgetTokens?: number
}

/** Configuration for {@link AnthropicMessagesModel}. */
export interface AnthropicMessagesConfig {
  /** Root URL, `/v1` URL, or full `/v1/messages` URL. Default `https://api.anthropic.com`. */
  baseUrl?: string
  /** Sent as the `x-api-key` header when non-empty. */
  apiKey: string
  model: string
  /** Default 4096. */
  maxTokens?: number
  /** `anthropic-version` header value; default `2023-06-01`. */
  anthropicVersion?: string
  thinking?: AnthropicThinkingConfig
  /** Custom fetch implementation (testing, proxies). Defaults to the global fetch. */
  fetch?: typeof fetch
  /** Extra headers merged into every request; adapter-required headers win on conflict. */
  defaultHeaders?: Record<string, string>
}

/** Creates an Anthropic Messages adapter. */
export function createAnthropicMessagesModel(config: AnthropicMessagesConfig): AnthropicMessagesModel {
  return new AnthropicMessagesModel(config)
}

/** Anthropic Messages API adapter implementing {@link StreamModel}. */
export class AnthropicMessagesModel implements StreamModel, ModelCapabilitiesProvider {
  private readonly endpoint: string
  private readonly apiKey: string
  private readonly model: string
  private readonly maxTokens: number
  private readonly anthropicVersion: string
  private readonly thinking: AnthropicThinkingConfig | undefined
  private readonly fetchImpl: typeof fetch
  private readonly defaultHeaders: Record<string, string>

  constructor(config: AnthropicMessagesConfig) {
    this.endpoint = anthropicMessagesEndpoint(config.baseUrl)
    const model = config.model.trim()
    if (model === '') {
      throw new AgentError('config', 'config', 'anthropic messages model is required')
    }
    this.model = model
    this.apiKey = config.apiKey
    this.maxTokens = config.maxTokens !== undefined && config.maxTokens > 0 ? config.maxTokens : DEFAULT_MAX_TOKENS
    const version = (config.anthropicVersion ?? '').trim()
    this.anthropicVersion = version === '' ? DEFAULT_ANTHROPIC_VERSION : version
    this.thinking = config.thinking !== undefined ? { ...config.thinking } : undefined
    this.fetchImpl = config.fetch ?? globalThis.fetch.bind(globalThis)
    const defaults: Record<string, string> = {}
    for (const [key, value] of Object.entries(config.defaultHeaders ?? {})) {
      defaults[key.toLowerCase()] = value
    }
    this.defaultHeaders = defaults
  }

  capabilities(): ModelCapability[] {
    return ['tools', 'streaming', 'reasoning_metadata', 'parallel_tool_calls', 'token_usage']
  }

  /** Diagnostic identification surfaced in capability mismatch errors. */
  capabilityMetadata(): ModelCapabilityMetadata {
    return { provider: PROVIDER, apiType: 'anthropic_messages', model: this.model }
  }

  async generate(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse> {
    const body = JSON.stringify(this.requestPayload(request, false))
    const response = await this.send(body, false, options?.signal)
    if (!response.ok) {
      throw await this.responseError(response)
    }
    let decoded: unknown
    try {
      decoded = await response.json()
    } catch (cause) {
      throw modelDecodeError(PROVIDER, this.endpoint, cause)
    }
    return this.modelResponseOf(decoded)
  }

  stream(request: ModelRequest, options?: ModelCallOptions): AsyncIterable<StreamEvent> {
    return this.streamEvents(request, options)
  }

  private async *streamEvents(
    request: ModelRequest,
    options?: ModelCallOptions,
  ): AsyncGenerator<StreamEvent, void, undefined> {
    const body = JSON.stringify(this.requestPayload(request, true))
    const response = await this.send(body, true, options?.signal)
    if (!response.ok) {
      throw await this.responseError(response)
    }
    if (response.body === null) {
      throw modelDecodeError(PROVIDER, this.endpoint, new Error('stream response has no body'))
    }
    const diagnostics = diagnosticsFromResponse(PROVIDER, this.endpoint, response)
    const assembler = new AnthropicStreamAssembler()
    try {
      for await (const frame of parseSSEStream(response.body, options?.signal)) {
        const data = frame.data.trim()
        if (data === '') continue
        let decoded: unknown
        try {
          decoded = JSON.parse(data)
        } catch (cause) {
          yield errorEvent(modelDecodeError(PROVIDER, this.endpoint, cause))
          return
        }
        if (!isRecord(decoded)) {
          yield errorEvent(modelDecodeError(PROVIDER, this.endpoint, new Error('stream event is not a JSON object')))
          return
        }
        const eventType =
          typeof decoded['type'] === 'string' && decoded['type'] !== '' ? decoded['type'] : (frame.event ?? '')
        switch (eventType) {
          case 'message_start': {
            const message = decoded['message']
            if (isRecord(message)) assembler.mergeUsage(wireUsageOf(message['usage']))
            break
          }
          case 'content_block_start': {
            const index = blockIndexOf(decoded)
            const block = decoded['content_block']
            if (!isRecord(block)) break
            assembler.startBlock(index, block)
            if (block['type'] === 'tool_use') {
              yield { type: 'tool_call_start', toolCall: streamToolCallInfoOf(block, index) }
            } else if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
              yield { type: 'delta', delta: block['text'] }
            } else if (
              block['type'] === 'thinking' &&
              typeof block['thinking'] === 'string' &&
              block['thinking'] !== ''
            ) {
              yield { type: 'thinking_delta', delta: block['thinking'] }
            }
            break
          }
          case 'content_block_delta': {
            const index = blockIndexOf(decoded)
            const delta = decoded['delta']
            if (!isRecord(delta)) break
            if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string' && delta['text'] !== '') {
              assembler.textDelta(index, delta['text'])
              yield { type: 'delta', delta: delta['text'] }
            } else if (
              delta['type'] === 'thinking_delta' &&
              typeof delta['thinking'] === 'string' &&
              delta['thinking'] !== ''
            ) {
              assembler.thinkingDelta(index, delta['thinking'])
              yield { type: 'thinking_delta', delta: delta['thinking'] }
            } else if (delta['type'] === 'signature_delta' && typeof delta['signature'] === 'string') {
              assembler.signatureDelta(index, delta['signature'])
            } else if (delta['type'] === 'input_json_delta' && typeof delta['partial_json'] === 'string') {
              assembler.inputJsonDelta(index, delta['partial_json'])
            }
            break
          }
          case 'content_block_stop': {
            const info = assembler.toolCallInfo(blockIndexOf(decoded))
            if (info !== undefined) {
              yield { type: 'tool_call_done', toolCall: info }
            }
            break
          }
          case 'message_delta': {
            assembler.mergeUsage(wireUsageOf(decoded['usage']))
            const delta = decoded['delta']
            if (isRecord(delta) && typeof delta['stop_reason'] === 'string') {
              assembler.setFinishReason(delta['stop_reason'])
            }
            break
          }
          case 'message_stop': {
            let done: StreamEvent
            try {
              done = assembler.finalize()
            } catch (cause) {
              yield errorEvent(modelDecodeError(PROVIDER, this.endpoint, cause))
              return
            }
            yield done
            return
          }
          case 'error': {
            yield errorEvent(providerStreamError(diagnostics, decoded['error']))
            return
          }
          default:
            break
        }
      }
    } catch (cause) {
      if (options?.signal?.aborted === true || isAbortError(cause)) return
      yield errorEvent(modelErrorFromTransport(PROVIDER, this.endpoint, cause))
      return
    }
    yield errorEvent(modelDecodeError(PROVIDER, this.endpoint, new Error('stream ended before message_stop')))
  }

  private async send(body: string, stream: boolean, signal: AbortSignal | undefined): Promise<Response> {
    try {
      return await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: this.requestHeaders(stream),
        body,
        ...(signal !== undefined ? { signal } : {}),
      })
    } catch (cause) {
      throw modelErrorFromTransport(PROVIDER, this.endpoint, cause)
    }
  }

  private requestHeaders(stream: boolean): Record<string, string> {
    const headers: Record<string, string> = { ...this.defaultHeaders }
    headers['content-type'] = 'application/json'
    if (stream) headers['accept'] = 'text/event-stream'
    headers['anthropic-version'] = this.anthropicVersion
    if (this.apiKey !== '') headers['x-api-key'] = this.apiKey
    return headers
  }

  private requestPayload(request: ModelRequest, stream: boolean): Record<string, unknown> {
    const system = systemTextOf(request)
    const tools = anthropicToolsOf(request.tools)
    return {
      model: this.model,
      max_tokens: this.maxTokens,
      ...(system !== '' ? { system } : {}),
      messages: anthropicMessagesOf(request.messages),
      ...(tools !== undefined ? { tools } : {}),
      ...(this.thinking !== undefined ? { thinking: thinkingWireOf(this.thinking) } : {}),
      ...(stream ? { stream: true } : {}),
    }
  }

  private modelResponseOf(decoded: unknown): ModelResponse {
    if (!isRecord(decoded)) {
      throw modelDecodeError(PROVIDER, this.endpoint, new Error('response is not a JSON object'))
    }
    const rawContent = decoded['content'] ?? []
    if (!Array.isArray(rawContent)) {
      throw modelDecodeError(PROVIDER, this.endpoint, new Error('response content is not an array'))
    }
    const textParts: string[] = []
    const toolCalls: ToolCall[] = []
    const blocks: Array<Record<string, unknown>> = []
    for (const raw of rawContent) {
      if (!isRecord(raw)) {
        throw modelDecodeError(PROVIDER, this.endpoint, new Error('response content block is not an object'))
      }
      blocks.push(raw)
      if (raw['type'] === 'text') {
        if (typeof raw['text'] === 'string' && raw['text'] !== '') textParts.push(raw['text'])
      } else if (raw['type'] === 'tool_use') {
        toolCalls.push({
          id: stringField(raw['id']),
          name: stringField(raw['name']),
          arguments: isRecord(raw['input']) ? structuredClone(raw['input']) : {},
        })
      }
    }
    const usage = tokenUsageOf(wireUsageOf(decoded['usage']))
    const message: Message = {
      role: 'assistant',
      content: textParts.join(''),
      ...(toolCalls.length > 0 ? { toolCalls: structuredClone(toolCalls) } : {}),
      ...(blocks.length > 0
        ? { metadata: { [ANTHROPIC_MESSAGES_CONTENT_METADATA_KEY]: structuredClone(blocks) } }
        : {}),
    }
    return {
      message,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(usage !== undefined ? { usage } : {}),
    }
  }

  private async responseError(response: Response): Promise<AgentError> {
    const base = modelErrorFromResponse(PROVIDER, this.endpoint, response.status, response.headers)
    const safeFields = safeErrorFieldsOf(await readBodyPrefix(response))
    if (safeFields === undefined) return base
    return new AgentError(base.category, base.code, base.message, {
      cause: safeFields,
      ...(base.providerDiagnostics !== undefined ? { providerDiagnostics: base.providerDiagnostics } : {}),
      ...(base.modelErrorSubcategory !== undefined ? { modelErrorSubcategory: base.modelErrorSubcategory } : {}),
    })
  }
}

interface WireUsage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

/** Rebuilds the assistant message, tool calls, and raw content blocks from stream events. */
class AnthropicStreamAssembler {
  private readonly blocks = new Map<number, Record<string, unknown>>()
  private readonly toolInputs = new Map<number, string>()
  private readonly textParts: string[] = []
  private readonly usage: WireUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  private finishReason = ''

  startBlock(index: number, raw: Record<string, unknown>): void {
    const block = structuredClone(raw)
    if (Object.keys(block).length > 0) this.blocks.set(index, block)
    if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
      this.textParts.push(block['text'])
    }
  }

  textDelta(index: number, delta: string): void {
    this.textParts.push(delta)
    this.appendBlockString(index, 'text', 'text', delta)
  }

  thinkingDelta(index: number, delta: string): void {
    this.appendBlockString(index, 'thinking', 'thinking', delta)
  }

  signatureDelta(index: number, delta: string): void {
    this.appendBlockString(index, 'thinking', 'signature', delta)
  }

  inputJsonDelta(index: number, partial: string): void {
    if (partial === '') return
    this.toolInputs.set(index, (this.toolInputs.get(index) ?? '') + partial)
  }

  toolCallInfo(index: number): StreamToolCallInfo | undefined {
    const block = this.blocks.get(index)
    if (block === undefined || block['type'] !== 'tool_use') return undefined
    return streamToolCallInfoOf(block, index)
  }

  mergeUsage(update: WireUsage): void {
    if (update.inputTokens > 0) this.usage.inputTokens = update.inputTokens
    if (update.outputTokens > 0) this.usage.outputTokens = update.outputTokens
    if (update.totalTokens > 0) this.usage.totalTokens = update.totalTokens
  }

  setFinishReason(reason: string): void {
    if (reason !== '') this.finishReason = reason
  }

  /** Builds the terminal done event; throws on invalid streamed tool input JSON. */
  finalize(): StreamEvent {
    const indexes = [...this.blocks.keys()].sort((a, b) => a - b)
    const toolCalls: ToolCall[] = []
    for (const index of indexes) {
      const block = this.blocks.get(index)
      if (block === undefined || block['type'] !== 'tool_use') continue
      const input = this.toolInputOf(index, block)
      block['input'] = structuredClone(input)
      toolCalls.push({
        id: stringField(block['id']),
        name: stringField(block['name']),
        arguments: structuredClone(input),
      })
    }
    const metadataBlocks: Array<Record<string, unknown>> = []
    for (const index of indexes) {
      const block = this.blocks.get(index)
      if (block !== undefined) metadataBlocks.push(structuredClone(block))
    }
    const message: Message = {
      role: 'assistant',
      content: this.textParts.join(''),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(metadataBlocks.length > 0
        ? { metadata: { [ANTHROPIC_MESSAGES_CONTENT_METADATA_KEY]: metadataBlocks } }
        : {}),
    }
    const usage = tokenUsageOf(this.usage)
    return {
      type: 'done',
      message,
      ...(usage !== undefined ? { usage } : {}),
      ...(this.finishReason !== '' ? { finish: { reason: this.finishReason } } : {}),
    }
  }

  private appendBlockString(index: number, blockType: string, key: string, value: string): void {
    if (value === '') return
    const block = this.ensureBlock(index, blockType)
    const existing = typeof block[key] === 'string' ? (block[key] as string) : ''
    block[key] = existing + value
  }

  private ensureBlock(index: number, blockType: string): Record<string, unknown> {
    let block = this.blocks.get(index)
    if (block === undefined) {
      block = { type: blockType }
      this.blocks.set(index, block)
    }
    if (block['type'] === undefined || block['type'] === null) {
      block['type'] = blockType
    }
    return block
  }

  private toolInputOf(index: number, block: Record<string, unknown>): Record<string, unknown> {
    const partial = this.toolInputs.get(index)
    if (partial !== undefined && partial.trim() !== '') return parseToolInput(partial)
    const input = block['input']
    if (input === undefined || input === null) return {}
    if (isRecord(input)) return input
    throw new Error('streamed tool_use input must be a JSON object')
  }
}

function parseToolInput(raw: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    throw new Error('streamed tool_use input contains invalid JSON', { cause })
  }
  if (!isRecord(parsed)) {
    throw new Error('streamed tool_use input must be a JSON object')
  }
  return parsed
}

function anthropicMessagesEndpoint(baseUrl: string | undefined): string {
  const raw = (baseUrl ?? '').trim()
  const value = raw === '' ? DEFAULT_BASE_URL : raw
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch (cause) {
    throw new AgentError('config', 'config', 'anthropic messages base URL must be an absolute URL', { cause })
  }
  const path = parsed.pathname.replace(/\/+$/, '')
  if (path.endsWith(MESSAGES_PATH)) parsed.pathname = path
  else if (path.endsWith('/v1')) parsed.pathname = `${path}/messages`
  else if (path === '') parsed.pathname = MESSAGES_PATH
  else parsed.pathname = `${path}${MESSAGES_PATH}`
  return parsed.toString()
}

function systemTextOf(request: ModelRequest): string {
  const parts: string[] = []
  const prompt = request.systemPrompt.trim()
  if (prompt !== '') parts.push(prompt)
  for (const skill of request.activeSkills ?? []) {
    const instructions = skill.instructions.trim()
    if (instructions !== '') parts.push(instructions)
  }
  return parts.join('\n\n')
}

function anthropicMessagesOf(messages: Message[]): Array<{ role: string; content: unknown }> {
  const mapped: Array<{ role: string; content: unknown }> = []
  for (const message of messages) {
    switch (message.role) {
      case 'user':
        mapped.push({ role: 'user', content: message.content })
        break
      case 'assistant':
        mapped.push({ role: 'assistant', content: assistantContentOf(message) })
        break
      case 'tool': {
        const toolResult = {
          type: 'tool_result',
          tool_use_id: message.toolCallId ?? '',
          content: message.content,
        }
        const last = mapped[mapped.length - 1]
        if (last !== undefined && last.role === 'user' && Array.isArray(last.content)) {
          last.content.push(toolResult)
        } else {
          mapped.push({ role: 'user', content: [toolResult] })
        }
        break
      }
      case 'system':
        if (message.content.trim() !== '') {
          mapped.push({ role: 'user', content: message.content })
        }
        break
    }
  }
  return mapped
}

function assistantContentOf(message: Message): unknown {
  const raw = message.metadata?.[ANTHROPIC_MESSAGES_CONTENT_METADATA_KEY]
  if (raw !== undefined) return rawContentBlocksOf(raw)
  const toolCalls = message.toolCalls ?? []
  if (toolCalls.length === 0) return message.content
  const blocks: Array<Record<string, unknown>> = []
  if (message.content.trim() !== '') {
    blocks.push({ type: 'text', text: message.content })
  }
  for (const call of toolCalls) {
    blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments })
  }
  return blocks
}

function rawContentBlocksOf(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.some(block => !isRecord(block))) {
    throw new AgentError(
      'model',
      'model_error',
      `anthropic messages metadata ${ANTHROPIC_MESSAGES_CONTENT_METADATA_KEY} must be an array of content block objects`,
      { modelErrorSubcategory: 'bad_request' },
    )
  }
  return value as Array<Record<string, unknown>>
}

function anthropicToolsOf(tools: ToolDescriptor[] | undefined): Array<Record<string, unknown>> | undefined {
  if (tools === undefined || tools.length === 0) return undefined
  return tools.map(tool => ({
    name: tool.name,
    ...(tool.description.trim() !== '' ? { description: tool.description } : {}),
    input_schema: tool.parameters ?? { type: 'object', properties: {} },
  }))
}

function thinkingWireOf(thinking: AnthropicThinkingConfig): Record<string, unknown> {
  return {
    type: thinking.type,
    ...(thinking.budgetTokens !== undefined ? { budget_tokens: thinking.budgetTokens } : {}),
    ...(thinking.display !== undefined ? { display: thinking.display } : {}),
  }
}

function wireUsageOf(value: unknown): WireUsage {
  if (!isRecord(value)) return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  return {
    inputTokens: numberField(value['input_tokens']),
    outputTokens: numberField(value['output_tokens']),
    totalTokens: numberField(value['total_tokens']),
  }
}

function tokenUsageOf(wire: WireUsage): TokenUsage | undefined {
  const totalTokens = wire.totalTokens !== 0 ? wire.totalTokens : wire.inputTokens + wire.outputTokens
  const usage: TokenUsage = { inputTokens: wire.inputTokens, outputTokens: wire.outputTokens, totalTokens }
  return isZeroTokenUsage(usage) ? undefined : usage
}

function streamToolCallInfoOf(block: Record<string, unknown>, index: number): StreamToolCallInfo {
  const id = stringField(block['id'])
  const name = stringField(block['name'])
  return {
    ...(id !== '' ? { id } : {}),
    ...(name !== '' ? { name } : {}),
    index,
  }
}

function providerStreamError(diagnostics: ProviderDiagnostics, errorValue: unknown): AgentError {
  const errorType = isRecord(errorValue) && typeof errorValue['type'] === 'string' ? errorValue['type'] : ''
  const host = diagnostics.endpointHost
  return new AgentError(
    'model',
    'model_error',
    `anthropic-messages stream reported a provider error${host !== undefined ? ` (host ${host})` : ''}`,
    {
      ...(errorType !== '' ? { cause: { anthropicErrorType: errorType } } : {}),
      providerDiagnostics: diagnostics,
      modelErrorSubcategory: subcategoryFromErrorType(errorType),
    },
  )
}

function subcategoryFromErrorType(errorType: string): ModelErrorSubcategory {
  switch (errorType) {
    case 'authentication_error':
    case 'permission_error':
      return 'auth'
    case 'rate_limit_error':
      return 'rate_limited'
    case 'invalid_request_error':
    case 'not_found_error':
    case 'request_too_large':
      return 'bad_request'
    case 'api_error':
    case 'overloaded_error':
      return 'server_error'
    case 'timeout_error':
      return 'timeout'
    default:
      return 'unknown'
  }
}

/** Extracts only closed-vocabulary fields from the provider error envelope. */
function safeErrorFieldsOf(bodyText: string): { anthropicErrorType: string } | undefined {
  if (bodyText.trim() === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const error = parsed['error']
  if (!isRecord(error) || typeof error['type'] !== 'string' || error['type'] === '') return undefined
  return { anthropicErrorType: error['type'] }
}

/** Reads at most 16KB of an error response body; failures return an empty string. */
async function readBodyPrefix(response: Response): Promise<string> {
  const body = response.body
  if (body === null) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let byteCount = 0
  try {
    while (byteCount < MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      const remaining = MAX_ERROR_BODY_BYTES - byteCount
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value
      byteCount += chunk.byteLength
      text += decoder.decode(chunk, { stream: true })
    }
    text += decoder.decode()
  } catch {
    return ''
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return text
}

function errorEvent(error: AgentError): StreamEvent {
  return { type: 'error', error }
}

function blockIndexOf(event: Record<string, unknown>): number {
  const value = event['index']
  return typeof value === 'number' && Number.isInteger(value) ? value : 0
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function numberField(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
