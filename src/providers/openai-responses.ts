/**
 * OpenAI Responses API adapter.
 *
 * Maps SDK conversations onto Responses `input` items, walks `output` items
 * back into assistant messages and tool calls, and preserves the raw output
 * item array at `metadata['openai_responses_output']` (wire-compatible with
 * the Go SDK) so reasoning items and call ids replay verbatim on later
 * rounds. Streaming consumes the semantic SSE event stream, including
 * reasoning deltas.
 */

import type {
  Message,
  ModelCallOptions,
  ModelRequest,
  ModelResponse,
  StreamEvent,
  StreamModel,
  StreamToolCallInfo,
  TokenUsage,
  ToolCall,
  ToolDescriptor,
} from '../types.js'
import { AgentError, isAbortError } from '../errors.js'
import type { ModelCapability, ModelCapabilityMetadata } from '../capabilities.js'
import { parseSSEStream } from './sse.js'
import {
  diagnosticsFromResponse,
  modelDecodeError,
  modelErrorFromResponse,
  modelErrorFromTransport,
} from './diagnostics.js'

const PROVIDER = 'openai-responses'
const DEFAULT_BASE_URL = 'https://api.openai.com'
const RESPONSES_PATH = '/responses'
const OUTPUT_METADATA_KEY = 'openai_responses_output'

/** Configuration for {@link OpenAIResponsesModel}. */
export interface OpenAIResponsesConfig {
  /** Root URL, `/v1` URL, or full `/v1/responses` URL. Default `https://api.openai.com`. */
  baseUrl?: string
  apiKey?: string
  model: string
  /** Sent as `max_output_tokens` when set. */
  maxTokens?: number
  /** Sent as `store` when set (including `false`). */
  store?: boolean
  fetch?: typeof fetch
  defaultHeaders?: Record<string, string>
}

type JSONObject = Record<string, unknown>

/** Adapts OpenAI's Responses API to the SDK {@link StreamModel} contract. */
export class OpenAIResponsesModel implements StreamModel {
  private readonly endpoint: string
  private readonly apiKey: string | undefined
  private readonly model: string
  private readonly maxTokens: number | undefined
  private readonly store: boolean | undefined
  private readonly fetchImpl: typeof fetch | undefined
  private readonly defaultHeaders: Record<string, string>

  constructor(config: OpenAIResponsesConfig) {
    this.endpoint = responsesEndpoint(config.baseUrl)
    const model = config.model.trim()
    if (model === '') {
      throw new AgentError('config', 'config', 'openai-responses model is required')
    }
    this.model = model
    this.apiKey = config.apiKey
    this.maxTokens = config.maxTokens
    this.store = config.store
    this.fetchImpl = config.fetch
    const defaults: Record<string, string> = {}
    for (const [key, value] of Object.entries(config.defaultHeaders ?? {})) {
      defaults[key.toLowerCase()] = value
    }
    this.defaultHeaders = defaults
  }

  /** Protocol-level capabilities declared by this adapter. */
  capabilities(): ModelCapability[] {
    return ['tools', 'streaming', 'reasoning_metadata', 'parallel_tool_calls', 'token_usage']
  }

  /** Diagnostic identification surfaced in capability mismatch errors. */
  capabilityMetadata(): ModelCapabilityMetadata {
    return { provider: PROVIDER, apiType: 'openai_responses', model: this.model }
  }

  /** Sends one Responses API request and maps the output items. */
  async generate(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse> {
    const response = await this.post(this.buildPayload(request, false), false, options?.signal)
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw modelErrorFromResponse(PROVIDER, this.endpoint, response.status, response.headers)
    }
    let decoded: unknown
    try {
      decoded = await response.json()
    } catch (cause) {
      throw modelDecodeError(PROVIDER, this.endpoint, cause)
    }
    const body = asObject(decoded)
    if (body === undefined) {
      throw this.decodeError('openai-responses response body is not a JSON object')
    }
    const mapped = this.mapResponsePayload(body)
    return {
      message: mapped.message,
      ...(mapped.toolCalls.length > 0 ? { toolCalls: mapped.toolCalls } : {}),
      ...(mapped.usage !== undefined ? { usage: mapped.usage } : {}),
    }
  }

  /** Streams semantic Responses SSE events as SDK stream events. */
  stream(request: ModelRequest, options?: ModelCallOptions): AsyncIterable<StreamEvent> {
    return this.streamEvents(request, options?.signal)
  }

  private async *streamEvents(request: ModelRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent, void, undefined> {
    const response = await this.post(this.buildPayload(request, true), true, signal)
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw modelErrorFromResponse(PROVIDER, this.endpoint, response.status, response.headers)
    }
    if (response.body === null) {
      yield { type: 'error', error: this.decodeError('openai-responses stream response has no body') }
      return
    }
    const diagnostics = diagnosticsFromResponse(PROVIDER, this.endpoint, response)

    let content = ''
    let finalText = ''
    const assembler = new ResponsesStreamToolCalls()

    try {
      for await (const frame of parseSSEStream(response.body, signal)) {
        const data = frame.data.trim()
        if (data === '' || data === '[DONE]') continue
        let decoded: unknown
        try {
          decoded = JSON.parse(data)
        } catch (cause) {
          yield { type: 'error', error: modelDecodeError(PROVIDER, this.endpoint, cause) }
          return
        }
        const event = asObject(decoded)
        if (event === undefined) {
          yield { type: 'error', error: this.decodeError('openai-responses stream event is not a JSON object') }
          return
        }
        const type = asString(event['type']) ?? frame.event ?? ''
        const outputIndex = asNumber(event['output_index']) ?? 0
        const itemId = asString(event['item_id']) ?? ''

        switch (type) {
          case 'response.output_text.delta': {
            const delta = asString(event['delta']) ?? ''
            if (delta !== '') {
              content += delta
              yield { type: 'delta', delta }
            }
            break
          }
          case 'response.reasoning_summary_text.delta':
          case 'response.reasoning_text.delta': {
            const delta = asString(event['delta']) ?? ''
            if (delta !== '') yield { type: 'thinking_delta', delta }
            break
          }
          case 'response.output_text.done': {
            finalText = asString(event['text']) ?? ''
            break
          }
          case 'response.output_item.added': {
            yield* assembler.addItem(outputIndex, itemId, asObject(event['item']))
            break
          }
          case 'response.output_item.done': {
            yield* assembler.completeItem(outputIndex, itemId, asObject(event['item']))
            break
          }
          case 'response.function_call_arguments.delta': {
            assembler.appendArguments(outputIndex, itemId, asString(event['delta']) ?? '')
            break
          }
          case 'response.function_call_arguments.done': {
            assembler.setArguments(outputIndex, itemId, asString(event['arguments']) ?? '')
            break
          }
          case 'response.completed': {
            yield* assembler.flushBoundaryEvents()
            yield* this.completedEvents(asObject(event['response']), content, finalText, assembler)
            return
          }
          case 'error':
          case 'response.failed':
          case 'response.incomplete': {
            yield {
              type: 'error',
              error: new AgentError('model', 'model_error', `${PROVIDER} stream reported a provider error`, {
                providerDiagnostics: diagnostics,
                modelErrorSubcategory: 'unknown',
              }),
            }
            return
          }
          default:
            break
        }
      }
    } catch (cause) {
      if (signal?.aborted === true || isAbortError(cause)) return
      yield { type: 'error', error: modelErrorFromTransport(PROVIDER, this.endpoint, cause) }
      return
    }
    yield {
      type: 'error',
      error: this.decodeError('openai-responses stream ended before response.completed'),
    }
  }

  /** Builds the terminal `done` (or `error`) events for `response.completed`. */
  private *completedEvents(
    payload: JSONObject | undefined,
    content: string,
    finalText: string,
    assembler: ResponsesStreamToolCalls,
  ): Generator<StreamEvent, void, undefined> {
    let streamCalls: ToolCall[] | undefined
    let streamCallsError: unknown
    try {
      streamCalls = assembler.toolCalls(call => this.parseToolArguments(call.args, call.name, call.callId))
    } catch (cause) {
      streamCallsError = cause
    }

    let mapped: MappedResponse | undefined
    if (payload !== undefined) {
      try {
        mapped = this.mapResponsePayload(payload)
      } catch {
        mapped = undefined
      }
    }

    if (streamCallsError !== undefined && (mapped === undefined || mapped.toolCalls.length === 0)) {
      yield { type: 'error', error: modelDecodeError(PROVIDER, this.endpoint, streamCallsError) }
      return
    }

    const finish = { reason: (asString(payload?.['status']) ?? '').trim() || 'completed' }
    let message: Message
    let usage: TokenUsage | undefined

    if (mapped !== undefined) {
      message = mapped.message
      usage = mapped.usage
      if (mapped.toolCalls.length === 0 && streamCalls !== undefined && streamCalls.length > 0) {
        message = { ...message, toolCalls: cloneToolCalls(streamCalls) }
      }
      if (message.content === '') {
        message = { ...message, content }
      }
    } else {
      const text = finalText !== '' ? finalText : content
      const calls = streamCalls ?? []
      if (text === '' && calls.length === 0) {
        yield {
          type: 'error',
          error: this.decodeError('openai-responses completed event carried no output'),
        }
        return
      }
      message = {
        role: 'assistant',
        content: text,
        ...(calls.length > 0 ? { toolCalls: cloneToolCalls(calls) } : {}),
      }
      usage = usageFrom(payload?.['usage'])
    }

    yield { type: 'done', message, ...(usage !== undefined ? { usage } : {}), finish }
  }

  private async post(payload: JSONObject, stream: boolean, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {
      ...this.defaultHeaders,
      'content-type': 'application/json',
      ...(stream ? { accept: 'text/event-stream' } : {}),
      ...(this.apiKey !== undefined && this.apiKey !== '' ? { authorization: `Bearer ${this.apiKey}` } : {}),
    }
    const fetchImpl = this.fetchImpl ?? globalThis.fetch.bind(globalThis)
    try {
      return await fetchImpl(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        ...(signal !== undefined ? { signal } : {}),
      })
    } catch (cause) {
      throw modelErrorFromTransport(PROVIDER, this.endpoint, cause)
    }
  }

  private buildPayload(request: ModelRequest, stream: boolean): JSONObject {
    const instructions = instructionsFrom(request)
    const tools = responsesTools(request.tools)
    return {
      model: this.model,
      ...(instructions !== '' ? { instructions } : {}),
      input: this.buildInput(request.messages),
      ...(tools !== undefined ? { tools } : {}),
      ...(this.maxTokens !== undefined && this.maxTokens > 0 ? { max_output_tokens: this.maxTokens } : {}),
      ...(this.store !== undefined ? { store: this.store } : {}),
      ...(stream ? { stream: true } : {}),
    }
  }

  private buildInput(messages: Message[]): JSONObject[] {
    const input: JSONObject[] = []
    for (const message of messages) {
      if (message.role === 'assistant') {
        const rawItems = rawOutputItemsFrom(message.metadata)
        if (rawItems !== undefined) {
          input.push(...rawItems)
          continue
        }
        if (message.content !== '') {
          input.push(inputMessage('assistant', 'output_text', message.content))
        }
        for (const call of message.toolCalls ?? []) {
          input.push({
            type: 'function_call',
            call_id: call.id,
            name: call.name,
            arguments: this.encodeToolArguments(call),
          })
        }
        continue
      }
      if (message.role === 'tool') {
        input.push({
          type: 'function_call_output',
          call_id: message.toolCallId ?? '',
          output: message.content,
        })
        continue
      }
      input.push(inputMessage(message.role || 'user', 'input_text', message.content))
    }
    return input
  }

  private encodeToolArguments(call: ToolCall): string {
    try {
      return JSON.stringify(call.arguments ?? {}) ?? '{}'
    } catch (cause) {
      throw new AgentError(
        'config',
        'config',
        `openai-responses could not encode tool call arguments for ${toolCallLabel(call.name, call.id)}`,
        { cause, toolName: call.name },
      )
    }
  }

  /** Maps a full Responses payload (generate body or `response.completed`). */
  private mapResponsePayload(payload: JSONObject): MappedResponse {
    const output = asArray(payload['output']) ?? []
    const outputText = asString(payload['output_text']) ?? ''
    if (output.length === 0 && outputText.trim() === '') {
      throw this.decodeError('openai-responses response has no output')
    }

    const textParts: string[] = []
    const toolCalls: ToolCall[] = []
    const rawOutput: JSONObject[] = []
    for (const raw of output) {
      const item = asObject(raw)
      if (item === undefined) {
        throw this.decodeError('openai-responses output item is not a JSON object')
      }
      rawOutput.push(item)
      const type = asString(item['type'])
      if (type === 'message') {
        for (const block of asArray(item['content']) ?? []) {
          const mappedBlock = asObject(block)
          if (mappedBlock === undefined || asString(mappedBlock['type']) !== 'output_text') continue
          const text = asString(mappedBlock['text']) ?? ''
          if (text !== '') textParts.push(text)
        }
      } else if (type === 'function_call') {
        const callId = asString(item['call_id']) ?? ''
        const name = asString(item['name']) ?? ''
        toolCalls.push({
          id: callId,
          name,
          arguments: this.parseToolArguments(asString(item['arguments']) ?? '', name, callId),
        })
      }
    }
    if (textParts.length === 0 && outputText !== '') textParts.push(outputText)

    const message: Message = {
      role: 'assistant',
      content: textParts.join(''),
      ...(toolCalls.length > 0 ? { toolCalls: cloneToolCalls(toolCalls) } : {}),
      ...(rawOutput.length > 0 ? { metadata: { [OUTPUT_METADATA_KEY]: rawOutput } } : {}),
    }
    return { message, toolCalls, usage: usageFrom(payload['usage']) }
  }

  private parseToolArguments(raw: string, name: string, id: string): Record<string, unknown> {
    const label = toolCallLabel(name, id)
    if (raw.trim() === '') {
      throw this.decodeError(`openai-responses tool call arguments for ${label} are empty`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (cause) {
      throw modelDecodeError(PROVIDER, this.endpoint, cause)
    }
    const argumentsObject = asObject(parsed)
    if (argumentsObject === undefined) {
      throw this.decodeError(`openai-responses tool call arguments for ${label} must be a JSON object`)
    }
    return argumentsObject
  }

  private decodeError(reason: string): AgentError {
    return modelDecodeError(PROVIDER, this.endpoint, new Error(reason))
  }
}

/** Creates an {@link OpenAIResponsesModel}. */
export function createOpenAIResponsesModel(config: OpenAIResponsesConfig): OpenAIResponsesModel {
  return new OpenAIResponsesModel(config)
}

interface MappedResponse {
  message: Message
  toolCalls: ToolCall[]
  usage: TokenUsage | undefined
}

interface StreamToolCallState {
  index: number
  itemId: string
  callId: string
  name: string
  args: string
  started: boolean
  done: boolean
}

/**
 * Reconstructs Responses function-call items from semantic stream events so
 * boundaries emit in real time and calls survive a `response.completed`
 * payload that omits its `output` array.
 */
class ResponsesStreamToolCalls {
  private readonly calls = new Map<string, StreamToolCallState>()
  private readonly order: string[] = []
  private readonly indexKeys = new Map<number, string>()

  addItem(index: number, eventItemId: string, item: JSONObject | undefined): StreamEvent[] {
    const call = this.upsert(index, eventItemId, item)
    if (call === undefined) return []
    return this.startEvents(call)
  }

  completeItem(index: number, eventItemId: string, item: JSONObject | undefined): StreamEvent[] {
    const call = this.upsert(index, eventItemId, item)
    if (call === undefined) return []
    return [...this.startEvents(call), ...this.doneEvents(call)]
  }

  appendArguments(index: number, itemId: string, delta: string): void {
    if (delta === '') return
    this.ensure(index, itemId).args += delta
  }

  setArguments(index: number, itemId: string, args: string): void {
    this.ensure(index, itemId).args = args
  }

  /** Start/done events for any call not yet closed, in first-seen order. */
  flushBoundaryEvents(): StreamEvent[] {
    const events: StreamEvent[] = []
    for (const key of this.order) {
      const call = this.calls.get(key)
      if (call === undefined) continue
      events.push(...this.startEvents(call), ...this.doneEvents(call))
    }
    return events
  }

  toolCalls(parse: (call: StreamToolCallState) => Record<string, unknown>): ToolCall[] {
    const calls: ToolCall[] = []
    for (const key of this.order) {
      const call = this.calls.get(key)
      if (call === undefined) continue
      calls.push({ id: call.callId, name: call.name, arguments: parse(call) })
    }
    return calls
  }

  private upsert(index: number, eventItemId: string, item: JSONObject | undefined): StreamToolCallState | undefined {
    if (item === undefined || asString(item['type']) !== 'function_call') return undefined
    const itemId = eventItemId !== '' ? eventItemId : asString(item['id']) ?? ''
    const call = this.ensure(index, itemId)
    call.itemId = mergeStreamValue(call.itemId, asString(item['id']) ?? '')
    call.callId = mergeStreamValue(call.callId, asString(item['call_id']) ?? '')
    call.name = mergeStreamValue(call.name, asString(item['name']) ?? '')
    const args = asString(item['arguments']) ?? ''
    if (args !== '') call.args = args
    return call
  }

  private ensure(index: number, itemId: string): StreamToolCallState {
    const key = itemId !== '' ? itemId : this.indexKeys.get(index) ?? `index:${index}`
    if (itemId !== '') {
      const oldKey = this.indexKeys.get(index)
      if (oldKey !== undefined && oldKey !== key) {
        const existing = this.calls.get(oldKey)
        if (existing !== undefined) {
          this.calls.delete(oldKey)
          this.calls.set(key, existing)
          const at = this.order.indexOf(oldKey)
          if (at !== -1) this.order[at] = key
        }
      }
      this.indexKeys.set(index, key)
    }
    let call = this.calls.get(key)
    if (call === undefined) {
      call = { index, itemId, callId: '', name: '', args: '', started: false, done: false }
      this.calls.set(key, call)
      this.order.push(key)
    }
    if (itemId !== '') call.itemId = mergeStreamValue(call.itemId, itemId)
    return call
  }

  private startEvents(call: StreamToolCallState): StreamEvent[] {
    if (call.started) return []
    call.started = true
    return [{ type: 'tool_call_start', toolCall: boundaryInfo(call) }]
  }

  private doneEvents(call: StreamToolCallState): StreamEvent[] {
    if (call.done) return []
    call.done = true
    return [{ type: 'tool_call_done', toolCall: boundaryInfo(call) }]
  }
}

function boundaryInfo(call: StreamToolCallState): StreamToolCallInfo {
  return {
    ...(call.callId !== '' ? { id: call.callId } : {}),
    ...(call.name !== '' ? { name: call.name } : {}),
    index: call.index,
  }
}

/** Merges duplicated/fragmented stream values the way the Go SDK does. */
function mergeStreamValue(existing: string, fragment: string): string {
  if (fragment === '') return existing
  if (existing === '' || existing === fragment) return fragment
  if (fragment.startsWith(existing)) return fragment
  if (existing.startsWith(fragment)) return existing
  return existing + fragment
}

function instructionsFrom(request: ModelRequest): string {
  const parts: string[] = []
  const system = request.systemPrompt.trim()
  if (system !== '') parts.push(system)
  for (const skill of request.activeSkills ?? []) {
    const instructions = skill.instructions.trim()
    if (instructions !== '') parts.push(instructions)
  }
  return parts.join('\n\n')
}

function inputMessage(role: string, contentType: string, text: string): JSONObject {
  return { type: 'message', role, content: [{ type: contentType, text }] }
}

function responsesTools(tools: ToolDescriptor[] | undefined): JSONObject[] | undefined {
  if (tools === undefined || tools.length === 0) return undefined
  return tools.map(tool => ({
    type: 'function',
    name: tool.name,
    ...(tool.description !== '' ? { description: tool.description } : {}),
    parameters: tool.parameters !== undefined ? (tool.parameters as unknown as JSONObject) : { type: 'object', properties: {} },
  }))
}

function rawOutputItemsFrom(metadata: Record<string, unknown> | undefined): JSONObject[] | undefined {
  if (metadata === undefined || !(OUTPUT_METADATA_KEY in metadata)) return undefined
  let normalized: unknown
  try {
    normalized = JSON.parse(JSON.stringify(metadata[OUTPUT_METADATA_KEY]))
  } catch (cause) {
    throw new AgentError('config', 'config', 'openai-responses preserved output metadata could not be encoded', { cause })
  }
  const items = asArray(normalized)
  if (items === undefined || items.some(item => asObject(item) === undefined)) {
    throw new AgentError(
      'config',
      'config',
      'openai-responses preserved output metadata must be an array of output items',
    )
  }
  return items as JSONObject[]
}

function usageFrom(value: unknown): TokenUsage | undefined {
  const usage = asObject(value)
  if (usage === undefined) return undefined
  const inputTokens = asNumber(usage['input_tokens']) ?? asNumber(usage['prompt_tokens']) ?? 0
  const outputTokens = asNumber(usage['output_tokens']) ?? asNumber(usage['completion_tokens']) ?? 0
  const totalTokens = asNumber(usage['total_tokens']) ?? inputTokens + outputTokens
  return { inputTokens, outputTokens, totalTokens }
}

function toolCallLabel(name: string, id: string): string {
  if (name !== '' && id !== '') return `${name} (${id})`
  return name || id || 'unknown'
}

function cloneToolCalls(calls: ToolCall[]): ToolCall[] {
  return structuredClone(calls)
}

function responsesEndpoint(rawBaseUrl: string | undefined): string {
  const raw = (rawBaseUrl ?? '').trim() || DEFAULT_BASE_URL
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch (cause) {
    throw new AgentError('config', 'config', 'openai-responses base URL must be an absolute URL', { cause })
  }
  const path = parsed.pathname.replace(/\/+$/, '')
  if (path.endsWith(RESPONSES_PATH)) parsed.pathname = path
  else if (path.endsWith('/v1')) parsed.pathname = path + RESPONSES_PATH
  else if (path === '') parsed.pathname = '/v1' + RESPONSES_PATH
  else parsed.pathname = path + RESPONSES_PATH
  return parsed.toString()
}

function asObject(value: unknown): JSONObject | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as JSONObject
}

function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
