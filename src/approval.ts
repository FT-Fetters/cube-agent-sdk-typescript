/**
 * Tool approval policies.
 *
 * Every tool call passes through an {@link ApprovalPolicy}. The default is
 * {@link allowAllApproval} for compatibility; production agents should
 * install an explicit policy. Policies may be async — ideal for Electron
 * apps that route approval to the renderer for a human decision.
 *
 * Do not log raw ApprovalRequest values: `call` contains model arguments,
 * and `safety.scopes` / `safety.businessReason` can contain sensitive
 * application identifiers.
 */

import type { ToolCall } from './types.js'
import type { ToolRisk, ToolSafety } from './tools/tool.js'

export interface ApprovalRequest {
  agentId: string
  runId: string
  call: ToolCall
  risk: ToolRisk
  /** Declared safety metadata, including raw scopes and business reason. */
  safety: ToolSafety
  /** Aborted when the run is canceled. */
  signal: AbortSignal
}

export interface ApprovalDecision {
  approved: boolean
  reason?: string
}

export type ApprovalPolicy = (request: ApprovalRequest) => ApprovalDecision | Promise<ApprovalDecision>

/** Approves every tool call. The compatibility default. */
export const allowAllApproval: ApprovalPolicy = () => ({ approved: true })

/** Rejects every tool call. */
export const denyAllApproval: ApprovalPolicy = () => ({
  approved: false,
  reason: 'all tool calls denied by policy',
})

/** Approves only the named tools. */
export function allowToolsApproval(...names: string[]): ApprovalPolicy {
  const allowed = new Set(names)
  return request =>
    allowed.has(request.call.name)
      ? { approved: true }
      : { approved: false, reason: `tool ${request.call.name} is not in the allowed list` }
}

/** Blocks the named tools and approves the rest. */
export function denyToolsApproval(...names: string[]): ApprovalPolicy {
  const denied = new Set(names)
  return request =>
    denied.has(request.call.name)
      ? { approved: false, reason: `tool ${request.call.name} is denied by policy` }
      : { approved: true }
}

/** Approves only the selected risk classes. */
export function allowRisksApproval(...risks: ToolRisk[]): ApprovalPolicy {
  const allowed = new Set(risks)
  return request =>
    allowed.has(request.risk)
      ? { approved: true }
      : { approved: false, reason: `tool risk ${request.risk} is not allowed by policy` }
}

/**
 * Composes policies with AND semantics: every policy must approve. The first
 * denial (or thrown error) wins; policies run sequentially in order.
 */
export function requireAllApprovals(...policies: ApprovalPolicy[]): ApprovalPolicy {
  return async request => {
    for (const policy of policies) {
      const decision = await policy(request)
      if (!decision.approved) return decision
    }
    return { approved: true }
  }
}
