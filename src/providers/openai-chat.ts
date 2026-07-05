/**
 * OpenAI-compatible chat completions adapter.
 *
 * Works against any endpoint that follows OpenAI's `/chat/completions`
 * request and response shape (OpenAI, Azure-compatible gateways, local
 * inference servers). Implements {@link StreamModel} with SSE streaming,
 * including streamed tool-call fragment accumulation and the final usage
 * chunk requested via `stream_options.include_usage`.
 */

import type {
  ActiveSkill,
  Message,
  ModelCallOptions,
  ModelRequest,
  ModelResponse,
  Role,
  StreamEvent,
  StreamModel,
  TokenUsage,
  ToolCall,
  ToolDescriptor,
  ToolParametersSchema,
} from '../types.js'
import { AgentError, isAbortError } from '../errors.js'
import type { ModelCapabilitiesProvider, ModelCapability, ModelCapabilityMetadata } from '../capabilities.js'
import { parseSSEStream } from './sse.js'
import {
  diagnosticsFromResponse,
  modelDecodeError,
  modelErrorFromResponse,
  modelErrorFromTransport,
} from './diagnostics.js'

const PROVIDER = 'openai-compatible'
const DEFAULT_BASE_URL = 'https://api.openai.com/v1'
const CHAT_COMPLETIONS_PATH = '/chat/completions'

/** Configuration for {@link OpenAICompatibleModel}. */
export interface OpenAICompatibleConfig {
  /** Provider root (default `https://api.openai.com/v1`) or a full `/chat/completions` URL. */
  baseUrl?: string
  /** Sent as `Authorization: Bearer <key>` when set; omit for keyless local servers. */
  apiKey?: string
  /** Model name sent in the request body. */
  model: string
  /** Sent as `max_tokens` when set. */
  maxTokens?: number
  /** Sent as `temperature` when set. */
  temperature?: number
  /** Custom fetch implementation (tests, proxies, Electron nets). */
  fetch?: typeof fetch
  /** Extra headers on every request; adapter-managed headers take precedence. */
  defaultHeaders?: Record<string, string>
}

/** Creates an {@link OpenAICompatibleModel}. */
export function createOpenAICompatibleModel(config: OpenAICompatibleConfig): OpenAICompatibleModel {
  return new OpenAICompatibleModel(config)
}

/**
 * OpenAI-compatible chat completions {@link StreamModel}.
 *
 * Error messages never contain request or response bodies; raw causes stay
 * on the error `cause` chain with sanitized {@link AgentError} wrappers.
 */
export class OpenAICompatibleModel implements StreamModel, ModelCapabilitiesProvider {
  readonly #endpoint: string
  readonly #apiKey: string
  readonly #model: string
  readonly #maxTokens: number | undefined
  readonly #temperature: number | undefined
  readonly #fetch: typeof fetch
  readonly #defaultHeaders: Record<string, string>

  constructor(config: OpenAICompatibleConfig) {
    const modelName = (config.model ?? '').trim()
    if (modelName === '') {
      throw new AgentError('config', 'config', 'openai-compatible model name is required')
    }
    this.#endpoint = chatCompletionsEndpoint(config.baseUrl)
    this.#model = modelName
    this.#apiKey = config.apiKey?.trim() ?? ''
    this.#maxTokens = config.maxTokens
    this.#temperature = config.temperature
    this.#fetch = config.fetch ?? ((input, init) => globalThis.fetch(input, init))
    const defaults: Record<string, string> = {}
    for (const [key, value] of Object.entries(config.defaultHeaders ?? {})) {
      defaults[key.toLowerCase()] = value
    }
    this.#defaultHeaders = defaults
  }

  /** Protocol-level capabilities of the chat completions API. */
  capabilities(): ModelCapability[] {
    return ['tools', 'streaming', 'parallel_tool_calls', 'token_usage']
  }

  /** Diagnostic identification surfaced in capability mismatch errors. */
  capabilityMetadata(): ModelCapabilityMetadata {
    return { provider: PROVIDER, apiType: 'openai_compatible', model: this.#model }
  }

  /** Sends one chat completion request and maps the first returned choice. */
  async generate(request: ModelRequest, options: ModelCallOptions = {}): Promise<ModelResponse> {
    const response = await this.#post(this.#payload(request), options.signal, false)
    if (!response.ok) throw await this.#responseError(response)
    let decoded: unknown
    try {
      decoded = await response.json()
    } catch (cause) {
      throw modelDecodeError(PROVIDER, this.#endpoint, cause)
    }
    return this.#modelResponse(decoded)
  }

  /**
   * Streams a chat completion. Text deltas are forwarded as they arrive;
   * tool-call fragments accumulate by index with `tool_call_start` on the
   * first named fragment and `tool_call_done` when a later fragment starts a
   * new index or the stream finishes. The `[DONE]` sentinel yields one
   * terminal `done` event with the assembled message, the usage reported by
   * the final usage chunk, and the finish reason. HTTP errors at connect
   * time throw; mid-stream failures yield one terminal `error` event; a
   * caller abort ends the stream silently.
   */
  async *stream(request: ModelRequest, options: ModelCallOptions = {}): AsyncGenerator<StreamEvent, void, undefined> {
    const payload: ChatCompletionsRequest = {
      ...this.#payload(request),
      stream: true,
      stream_options: { include_usage: true },
    }
    const response = await this.#post(payload, options.signal, true)
    if (!response.ok) throw await this.#responseError(response)
    if (response.body === null) {
      throw modelDecodeError(PROVIDER, this.#endpoint, new Error('stream response has no body'))
    }
    yield* this.#streamEvents(response.body, options.signal)
  }

  async *#streamEvents(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<StreamEvent, void, undefined> {
    const accumulator = new StreamToolCallAccumulator()
    let content = ''
    let usage: TokenUsage | undefined
    let finishReason = ''
    try {
      for await (const frame of parseSSEStream(body, signal)) {
        const data = frame.data.trim()
        if (data === '') continue
        if (data === '[DONE]') {
          let toolCalls: ToolCall[]
          try {
            toolCalls = accumulator.toolCalls(this.#endpoint)
          } catch (cause) {
            yield { type: 'error', error: cause }
            return
          }
          yield* accumulator.finishOpenCalls()
          const message: Message = {
            role: 'assistant',
            content,
            ...(toolCalls.length > 0 ? { toolCalls } : {}),
          }
          yield {
            type: 'done',
            message,
            ...(usage !== undefined ? { usage } : {}),
            ...(finishReason !== '' ? { finish: { reason: finishReason } } : {}),
          }
          return
        }
        let decoded: unknown
        try {
          decoded = JSON.parse(data)
        } catch (cause) {
          yield { type: 'error', error: modelDecodeError(PROVIDER, this.#endpoint, cause) }
          return
        }
        if (typeof decoded !== 'object' || decoded === null) {
          const cause = new Error('stream chunk is not a JSON object')
          yield { type: 'error', error: modelDecodeError(PROVIDER, this.#endpoint, cause) }
          return
        }
        const chunk = decoded as WireStreamChunk
        if (chunk.error !== undefined && chunk.error !== null) {
          yield { type: 'error', error: this.#providerStreamError() }
          return
        }
        const chunkUsage = tokenUsageFromWire(chunk.usage)
        if (chunkUsage !== undefined) usage = chunkUsage
        const choices = Array.isArray(chunk.choices) ? chunk.choices : []
        for (const choice of choices) {
          if (choice === null || choice === undefined) continue
          const fragments = choice.delta?.tool_calls
          if (Array.isArray(fragments) && fragments.length > 0) {
            yield* accumulator.add(fragments)
          }
          const reason = choice.finish_reason
          if (typeof reason === 'string' && reason !== '') {
            finishReason = reason
            yield* accumulator.finishOpenCalls()
          }
          const text = choice.delta?.content
          if (text !== undefined && text !== null && typeof text !== 'string') {
            const cause = new Error('stream delta content is not a string')
            yield { type: 'error', error: modelDecodeError(PROVIDER, this.#endpoint, cause) }
            return
          }
          if (typeof text === 'string' && text !== '') {
            content += text
            yield { type: 'delta', delta: text }
          }
        }
      }
      const cause = new Error('stream ended before the [DONE] marker')
      yield { type: 'error', error: modelDecodeError(PROVIDER, this.#endpoint, cause) }
    } catch (cause) {
      if (signal?.aborted === true || isAbortError(cause)) return
      yield { type: 'error', error: modelErrorFromTransport(PROVIDER, this.#endpoint, cause) }
    }
  }

  async #post(payload: ChatCompletionsRequest, signal: AbortSignal | undefined, stream: boolean): Promise<Response> {
    const headers: Record<string, string> = {
      ...this.#defaultHeaders,
      'content-type': 'application/json',
      ...(stream ? { accept: 'text/event-stream' } : {}),
      ...(this.#apiKey !== '' ? { authorization: `Bearer ${this.#apiKey}` } : {}),
    }
    try {
      return await this.#fetch(this.#endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        ...(signal !== undefined ? { signal } : {}),
      })
    } catch (cause) {
      throw modelErrorFromTransport(PROVIDER, this.#endpoint, cause)
    }
  }

  async #responseError(response: Response): Promise<AgentError> {
    await response.body?.cancel().catch(() => {})
    return modelErrorFromResponse(PROVIDER, this.#endpoint, response.status, response.headers)
  }

  #payload(request: ModelRequest): ChatCompletionsRequest {
    const tools = chatTools(request.tools)
    return {
      model: this.#model,
      messages: chatMessages(request),
      ...(tools !== undefined ? { tools } : {}),
      ...(this.#maxTokens !== undefined ? { max_tokens: this.#maxTokens } : {}),
      ...(this.#temperature !== undefined ? { temperature: this.#temperature } : {}),
    }
  }

  #modelResponse(decoded: unknown): ModelResponse {
    if (typeof decoded !== 'object' || decoded === null) {
      throw modelDecodeError(PROVIDER, this.#endpoint, new Error('response is not a JSON object'))
    }
    const body = decoded as WireChatResponse
    const first = Array.isArray(body.choices) ? body.choices[0] : undefined
    const wireMessage = first?.message
    if (wireMessage === undefined || wireMessage === null) {
      throw modelDecodeError(PROVIDER, this.#endpoint, new Error('response has no choices'))
    }
    const rawContent = wireMessage.content
    if (rawContent !== undefined && rawContent !== null && typeof rawContent !== 'string') {
      throw modelDecodeError(PROVIDER, this.#endpoint, new Error('response message content is not a string'))
    }
    const content = rawContent ?? ''
    const wireCalls = Array.isArray(wireMessage.tool_calls) ? wireMessage.tool_calls : []
    const toolCalls = wireCalls.map(call => this.#toolCall(call))
    const usage = tokenUsageFromWire(body.usage)
    const message: Message = {
      role: roleFromWire(wireMessage.role),
      content,
      ...(toolCalls.length > 0 ? { toolCalls: structuredClone(toolCalls) } : {}),
    }
    return {
      message,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(usage !== undefined ? { usage } : {}),
    }
  }

  #toolCall(call: WireToolCall): ToolCall {
    const id = call.id ?? ''
    const name = call.function?.name ?? ''
    return {
      id,
      name,
      arguments: parseToolCallArguments(call.function?.arguments ?? '', name, id, this.#endpoint),
    }
  }

  #providerStreamError(): AgentError {
    const diagnostics = diagnosticsFromResponse(PROVIDER, this.#endpoint, { status: 0, headers: new Headers() })
    const host = diagnostics.endpointHost
    return new AgentError(
      'model',
      'model_error',
      `${PROVIDER} stream returned a provider error${host !== undefined ? ` (host ${host})` : ''}`,
      { providerDiagnostics: diagnostics, modelErrorSubcategory: 'unknown' },
    )
  }
}

interface ChatCompletionsRequest {
  model: string
  messages: WireChatMessage[]
  tools?: WireChatTool[]
  max_tokens?: number
  temperature?: number
  stream?: boolean
  stream_options?: { include_usage: boolean }
}

interface WireChatMessage {
  role: string
  content: string
  name?: string
  tool_call_id?: string
  tool_calls?: WireRequestToolCall[]
}

interface WireChatTool {
  type: 'function'
  function: { name: string; description?: string; parameters: ToolParametersSchema }
}

interface WireRequestToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface WireChatResponse {
  choices?: Array<{ message?: WireResponseMessage | null } | null> | null
  usage?: WireUsage | null
}

interface WireResponseMessage {
  role?: string
  content?: unknown
  tool_calls?: WireToolCall[] | null
}

interface WireToolCall {
  index?: number
  id?: string
  type?: string
  function?: { name?: string; arguments?: string } | null
}

interface WireUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

interface WireStreamChunk {
  choices?: Array<WireStreamChoice | null> | null
  usage?: WireUsage | null
  error?: unknown
}

interface WireStreamChoice {
  delta?: { role?: string; content?: unknown; tool_calls?: WireToolCall[] | null } | null
  finish_reason?: string | null
}

interface StreamingToolCall {
  index: number
  id: string
  name: string
  argumentsText: string
  started: boolean
  done: boolean
}

/**
 * Reconstructs streamed tool calls from per-index fragments. Some
 * OpenAI-compatible providers stream ids and names before argument fragments;
 * values merge prefix-aware so repeated or extending fragments never
 * duplicate.
 */
class StreamToolCallAccumulator {
  readonly #calls = new Map<number, StreamingToolCall>()
  readonly #order: number[] = [];

  *add(fragments: WireToolCall[]): Generator<StreamEvent, void, undefined> {
    for (const fragment of fragments) {
      const index = typeof fragment.index === 'number' ? fragment.index : 0
      let call = this.#calls.get(index)
      if (call === undefined) {
        yield* this.finishOpenCalls()
        call = { index, id: '', name: '', argumentsText: '', started: false, done: false }
        this.#calls.set(index, call)
        this.#order.push(index)
      }
      call.id = mergeStreamValue(call.id, fragment.id ?? '')
      call.name = mergeStreamValue(call.name, fragment.function?.name ?? '')
      call.argumentsText += fragment.function?.arguments ?? ''
      if (!call.started && call.name !== '') {
        call.started = true
        yield toolCallBoundary('tool_call_start', call)
      }
    }
  }

  /** Emits start (when still pending) and done boundaries for open calls. */
  *finishOpenCalls(): Generator<StreamEvent, void, undefined> {
    for (const index of this.#order) {
      const call = this.#calls.get(index)
      if (call === undefined || call.done) continue
      if (!call.started) {
        call.started = true
        yield toolCallBoundary('tool_call_start', call)
      }
      call.done = true
      yield toolCallBoundary('tool_call_done', call)
    }
  }

  /** Parses accumulated argument text; throws a decode AgentError on failure. */
  toolCalls(endpoint: string): ToolCall[] {
    const calls: ToolCall[] = []
    for (const index of this.#order) {
      const call = this.#calls.get(index)
      if (call === undefined) continue
      calls.push({
        id: call.id,
        name: call.name,
        arguments: parseToolCallArguments(call.argumentsText, call.name, call.id, endpoint),
      })
    }
    return calls
  }
}

function toolCallBoundary(type: 'tool_call_start' | 'tool_call_done', call: StreamingToolCall): StreamEvent {
  return {
    type,
    toolCall: {
      ...(call.id !== '' ? { id: call.id } : {}),
      ...(call.name !== '' ? { name: call.name } : {}),
      index: call.index,
    },
  }
}

function mergeStreamValue(existing: string, fragment: string): string {
  if (fragment === '') return existing
  if (existing === '' || existing === fragment) return fragment
  if (fragment.startsWith(existing)) return fragment
  if (existing.startsWith(fragment)) return existing
  return existing + fragment
}

function chatMessages(request: ModelRequest): WireChatMessage[] {
  const messages: WireChatMessage[] = []
  const system = systemContent(request)
  if (system !== '') messages.push({ role: 'system', content: system })
  for (const message of request.messages) {
    const toolCalls = message.toolCalls
    messages.push({
      role: message.role,
      content: message.content,
      ...(message.name !== undefined && message.name !== '' ? { name: message.name } : {}),
      ...(message.toolCallId !== undefined && message.toolCallId !== ''
        ? { tool_call_id: message.toolCallId }
        : {}),
      ...(toolCalls !== undefined && toolCalls.length > 0
        ? { tool_calls: toolCalls.map(requestToolCall) }
        : {}),
    })
  }
  return messages
}

function systemContent(request: ModelRequest): string {
  const sections: string[] = []
  if (request.systemPrompt.trim() !== '') sections.push(request.systemPrompt)
  const skills = request.activeSkills ?? []
  if (skills.length > 0) sections.push(skillsSection(skills))
  return sections.join('\n\n')
}

function skillsSection(skills: ActiveSkill[]): string {
  const parts = ['Active skills:']
  for (const skill of skills) {
    const lines = [`## ${skill.name}`]
    if (skill.description !== undefined && skill.description !== '') lines.push(skill.description)
    lines.push(skill.instructions)
    parts.push(lines.join('\n'))
  }
  return parts.join('\n\n')
}

function chatTools(tools: ToolDescriptor[] | undefined): WireChatTool[] | undefined {
  if (tools === undefined || tools.length === 0) return undefined
  return tools.map(tool => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      ...(tool.description !== '' ? { description: tool.description } : {}),
      parameters: tool.parameters ?? { type: 'object' as const, properties: {} },
    },
  }))
}

function requestToolCall(call: ToolCall): WireRequestToolCall {
  return {
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: encodeToolCallArguments(call.arguments) },
  }
}

function encodeToolCallArguments(args: Record<string, unknown> | undefined): string {
  if (args === undefined) return '{}'
  return JSON.stringify(args)
}

function parseToolCallArguments(raw: string, name: string, id: string, endpoint: string): Record<string, unknown> {
  const text = raw.trim()
  if (text === '') {
    throw modelDecodeError(
      PROVIDER,
      endpoint,
      new Error(`tool call arguments for ${toolCallLabel(name, id)} are empty`),
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw modelDecodeError(
      PROVIDER,
      endpoint,
      new Error(`tool call arguments for ${toolCallLabel(name, id)} contain invalid JSON`, { cause }),
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw modelDecodeError(
      PROVIDER,
      endpoint,
      new Error(`tool call arguments for ${toolCallLabel(name, id)} must be a JSON object`),
    )
  }
  return parsed as Record<string, unknown>
}

function toolCallLabel(name: string, id: string): string {
  if (name !== '' && id !== '') return `${name} (${id})`
  if (name !== '') return name
  if (id !== '') return id
  return 'unknown'
}

function tokenUsageFromWire(usage: WireUsage | null | undefined): TokenUsage | undefined {
  if (usage === undefined || usage === null || typeof usage !== 'object') return undefined
  const inputTokens = finiteOrZero(usage.prompt_tokens)
  const outputTokens = finiteOrZero(usage.completion_tokens)
  const totalTokens =
    typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)
      ? usage.total_tokens
      : inputTokens + outputTokens
  return { inputTokens, outputTokens, totalTokens }
}

function finiteOrZero(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function roleFromWire(role: string | undefined): Role {
  return role === 'system' || role === 'user' || role === 'assistant' || role === 'tool' ? role : 'assistant'
}

function chatCompletionsEndpoint(rawBaseUrl: string | undefined): string {
  const raw = (rawBaseUrl ?? '').trim() === '' ? DEFAULT_BASE_URL : (rawBaseUrl ?? '').trim()
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch (cause) {
    throw new AgentError('config', 'config', 'openai-compatible base URL must be an absolute URL', { cause })
  }
  const path = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = path.endsWith(CHAT_COMPLETIONS_PATH) ? path : path + CHAT_COMPLETIONS_PATH
  return parsed.toString()
}
