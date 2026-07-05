/**
 * Core message, model, and streaming contracts shared by every SDK module.
 *
 * Environment-agnostic: no Node.js APIs. Safe for Electron renderer bundles.
 */

export type Role = 'system' | 'user' | 'assistant' | 'tool'

/** A model request to execute a tool. */
export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

/** The output of a tool call. */
export interface ToolResult {
  callId: string
  name: string
  content: string
  metadata?: Record<string, unknown>
}

/** One item in the conversation context managed by an Agent. */
export interface Message {
  role: Role
  content: string
  /** Optional participant name (provider-specific). */
  name?: string
  /** For role "tool": the tool call this message answers. */
  toolCallId?: string
  /** For role "assistant": tool calls requested by the model. */
  toolCalls?: ToolCall[]
  /**
   * Provider-preserved metadata (e.g. Anthropic thinking blocks, OpenAI
   * Responses output items) required to replay context on later rounds.
   * Never sent to observers.
   */
  metadata?: Record<string, unknown>
}

/** Model token counts when a provider or custom model reports them. */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

export function emptyTokenUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
}

export function isZeroTokenUsage(usage: TokenUsage | undefined): boolean {
  return !usage || (usage.inputTokens === 0 && usage.outputTokens === 0 && usage.totalTokens === 0)
}

/**
 * Safe provider metadata for model failures. Intentionally excludes
 * request/response bodies, full URLs, credentials, and raw provider error text.
 */
export interface ProviderDiagnostics {
  provider?: string
  httpStatus?: number
  endpointHost?: string
  requestId?: string
  retryAfter?: string
  rateLimitLimit?: string
  rateLimitRemaining?: string
  rateLimitReset?: string
}

/** JSON Schema subset used to describe tool parameters. */
export interface ToolParametersSchema {
  type: SchemaType
  description?: string
  properties?: Record<string, ToolParametersSchema>
  required?: string[]
  items?: ToolParametersSchema
  enum?: Array<string | number | boolean>
  default?: unknown
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
  pattern?: string
  additionalProperties?: boolean
}

export type SchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array'

/** Expected side-effect profile of a tool ('unspecified' when undeclared). */
export type ToolRisk = 'read' | 'write' | 'destructive' | 'unspecified'

/** Description of a tool as sent to the model. */
export interface ToolDescriptor {
  name: string
  description: string
  parameters?: ToolParametersSchema
  /**
   * Effective risk class, always populated by the SDK ('unspecified' when the
   * tool declares none). Visible to custom Model implementations via
   * `ModelRequest.tools`; built-in provider adapters never serialize it to
   * the provider wire.
   */
  risk?: ToolRisk
}

/** MCP server metadata forwarded to models that handle MCP themselves. */
export interface MCPServerMetadata {
  name: string
  transport: 'stdio' | 'sse' | 'http'
  url?: string
  command?: string
}

/** A skill active for a model request. */
export interface ActiveSkill {
  name: string
  description?: string
  instructions: string
}

/** The fully assembled prompt and capability set for one model call. */
export interface ModelRequest {
  agentId: string
  systemPrompt: string
  messages: Message[]
  tools?: ToolDescriptor[]
  mcpServers?: MCPServerMetadata[]
  activeSkills?: ActiveSkill[]
}

/** Model output: a final assistant message or tool calls to execute. */
export interface ModelResponse {
  message: Message
  toolCalls?: ToolCall[]
  /** Optional; omit when the provider did not report usage. */
  usage?: TokenUsage
}

/** Safe streamed tool-call boundary metadata. Never includes arguments. */
export interface StreamToolCallInfo {
  id?: string
  name?: string
  /** Provider stream index when available. */
  index?: number
}

/** Safe final stream completion metadata. */
export interface StreamFinishMetadata {
  /** Provider finish or stop reason when reported. */
  reason?: string
}

/**
 * One event from a streaming run.
 *
 * Consumers should ignore unknown event types to stay forward compatible.
 */
export type StreamEvent =
  | { type: 'delta'; delta: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'tool_call_start'; toolCall: StreamToolCallInfo }
  | { type: 'tool_call_done'; toolCall: StreamToolCallInfo }
  | { type: 'done'; message: Message; usage?: TokenUsage; finish?: StreamFinishMetadata }
  | { type: 'error'; error: unknown }

export type StreamEventType = StreamEvent['type']

/** Per-call options accepted by Model implementations. */
export interface ModelCallOptions {
  signal?: AbortSignal
}

/**
 * The LLM adapter used by an Agent.
 *
 * Implementations with incremental output also implement {@link StreamModel};
 * the agent detects streaming support by the presence of `stream`.
 */
export interface Model {
  generate(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse>
}

/** Optional Model extension for adapters that can emit text incrementally. */
export interface StreamModel extends Model {
  stream(request: ModelRequest, options?: ModelCallOptions): AsyncIterable<StreamEvent>
}

export function isStreamModel(model: Model): model is StreamModel {
  return typeof (model as StreamModel).stream === 'function'
}

/** Estimates token usage for compaction threshold checks. */
export type TokenCounter = (message: Message) => number

/**
 * Dependency-free token estimator suitable for threshold triggers:
 * max(words, ceil(chars / 4)) of trimmed content.
 */
export const approxTokenCounter: TokenCounter = message => {
  const content = message.content.trim()
  if (content === '') return 0
  const words = content.split(/\s+/).length
  const chars = Math.ceil(content.length / 4)
  return Math.max(words, chars)
}
