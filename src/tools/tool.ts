/**
 * Tool contract and definition helpers.
 *
 * Tools are local functions a model can request. The SDK describes tools to
 * the model, validates arguments when a schema is provided, runs approval,
 * enforces declared safety limits, and executes the function.
 */

import type { ToolCall, ToolDescriptor, ToolParametersSchema, ToolResult, ToolRisk } from '../types.js'

export type { ToolRisk } from '../types.js'

/** Application-defined security boundary attached to a tool. */
export interface ToolScope {
  kind: string
  value: string
}

/**
 * SDK-enforced guardrails and approval context declared per tool.
 *
 * Scope values and business reasons are passed to approval policies but
 * appear in telemetry only as counts and hashes.
 */
export interface ToolSafety {
  risk?: ToolRisk
  /** Maximum wall-clock milliseconds for one call; exceeding fails with code "tool_timeout". */
  timeoutMs?: number
  /** Maximum concurrent executions per agent; excess calls fail with code "tool_concurrency_limit_exceeded". */
  maxConcurrency?: number
  /** Maximum result content byte length; oversized results fail with code "tool_result_too_large". */
  maxResultBytes?: number
  scopes?: ToolScope[]
  /** Application reason or ticket ID for approving side effects. Telemetry sees only a hash. */
  businessReason?: string
}

/** Context passed to a tool implementation for one call. */
export interface ToolExecutionContext {
  /** The raw tool call, including id and unvalidated-by-type arguments. */
  call: ToolCall
  /** Aborted on run cancellation or tool timeout. */
  signal: AbortSignal
  agentId: string
  runId: string
}

/**
 * A callable agent tool.
 *
 * `execute` may return a plain string (becomes `ToolResult.content`) or a
 * full {@link ToolResult}; the SDK fills `callId`/`name` when omitted.
 */
export interface Tool {
  name: string
  description: string
  parameters?: ToolParametersSchema
  risk?: ToolRisk
  safety?: ToolSafety
  execute(args: Record<string, unknown>, context: ToolExecutionContext): Promise<string | ToolResult> | string | ToolResult
}

/** Typed convenience for defining a tool; `TArgs` types the handler input. */
export function defineTool<TArgs extends Record<string, unknown> = Record<string, unknown>>(tool: {
  name: string
  description: string
  parameters?: ToolParametersSchema
  risk?: ToolRisk
  safety?: ToolSafety
  execute(args: TArgs, context: ToolExecutionContext): Promise<string | ToolResult> | string | ToolResult
}): Tool {
  return tool as unknown as Tool
}

/**
 * Wraps an existing tool (e.g. from an MCP client) with declared safety
 * limits without rewriting it. Provided fields replace the wrapped tool's.
 */
export function withToolSafety(tool: Tool, safety: ToolSafety): Tool {
  const merged: ToolSafety = { ...tool.safety, ...safety }
  return {
    ...tool,
    ...(merged.risk !== undefined ? { risk: merged.risk } : tool.risk !== undefined ? { risk: tool.risk } : {}),
    safety: merged,
    execute: (args, context) => tool.execute(args, context),
  }
}

/** Effective risk for a tool: safety.risk, then explicit risk, then "unspecified" (Go precedence). */
export function toolRiskOf(tool: Tool): ToolRisk {
  return tool.safety?.risk ?? tool.risk ?? 'unspecified'
}

/** The descriptor sent to models for a tool, including its effective risk. */
export function toolDescriptorOf(tool: Tool): ToolDescriptor {
  return {
    name: tool.name,
    description: tool.description,
    risk: toolRiskOf(tool),
    ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
  }
}
