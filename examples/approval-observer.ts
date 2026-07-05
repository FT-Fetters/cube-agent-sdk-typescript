/**
 * Approval policy + sanitized observer, driven by a scripted model.
 *
 * No API key required — a scripted model plays two turns:
 *   1. an approved read-only tool call (`lookup_account`)
 *   2. a denied destructive tool call (`close_account`), which rejects the
 *      run with the terminal `approval_denied` error
 *
 * An observer prints the sanitized approval telemetry the SDK emits: tool
 * names, risks, decisions, durations, and scope/business-reason *hashes* —
 * never tool arguments, raw scope values, or the raw business reason.
 *
 * Run with: node --experimental-strip-types examples/approval-observer.ts
 */

import {
  Agent,
  AgentError,
  EvalRecorder,
  allowToolsApproval,
  assertApprovalDenied,
  assertToolCalled,
  createScriptedModel,
  defineTool,
  multiObserver,
  requireAllApprovals,
} from '@cubence/cube-agent-sdk'
import type { ApprovalPolicy, Observation } from '@cubence/cube-agent-sdk'

// --------------------------------------------------------------------- tools

const lookupAccount = defineTool<{ account_id: string }>({
  name: 'lookup_account',
  description: 'Read account status',
  risk: 'read',
  parameters: {
    type: 'object',
    required: ['account_id'],
    properties: {
      account_id: { type: 'string', description: 'Application account identifier' },
    },
  },
  safety: { timeoutMs: 2_000, maxResultBytes: 4_096 },
  execute: async args => `account ${args.account_id} is active`,
})

const closeAccount = defineTool<{ account_id: string }>({
  name: 'close_account',
  description: 'Permanently close an account',
  risk: 'destructive',
  parameters: {
    type: 'object',
    required: ['account_id'],
    properties: {
      account_id: { type: 'string', description: 'Application account identifier' },
    },
  },
  safety: {
    timeoutMs: 2_000,
    // Policies see these raw values; telemetry sees only counts and hashes.
    scopes: [{ kind: 'tenant', value: 'tenant-42' }],
    businessReason: 'TICKET-1234',
  },
  execute: async args => `account ${args.account_id} closed`,
})

// -------------------------------------------------------------------- policy

// Custom policy: destructive calls are never approved inline.
const noDestructivePolicy: ApprovalPolicy = request => {
  if (request.risk === 'destructive') {
    return { approved: false, reason: 'destructive tools require a human workflow' }
  }
  return { approved: true, reason: 'risk policy approved' }
}

// AND-composition: the tool must be on the allowlist AND pass the risk check.
const policy = requireAllApprovals(
  allowToolsApproval('lookup_account', 'close_account'),
  noDestructivePolicy,
)

// ------------------------------------------------------------------ observer

// Observers receive sanitized Observations — no arguments, no raw scopes.
const printApprovalTelemetry = (observation: Observation): void => {
  if (observation.type !== 'before_approval' && observation.type !== 'after_approval') return
  const parts = [observation.type.padEnd(15), `tool=${observation.toolName}`, `risk=${observation.toolRisk}`]
  if (observation.approved !== undefined) parts.push(`approved=${observation.approved}`)
  if (observation.approvalReason !== undefined) parts.push(`reason="${observation.approvalReason}"`)
  const safety = observation.toolSafety
  if (safety !== undefined) {
    parts.push(`scopeCount=${safety.scopeCount}`)
    if (safety.scopeHash !== '') parts.push(`scopeHash=${safety.scopeHash.slice(0, 12)}…`)
    if (safety.businessReasonHash !== '') parts.push(`businessReasonHash=${safety.businessReasonHash.slice(0, 12)}…`)
  }
  console.log(`  ${parts.join(' ')}`)
}

// ------------------------------------------------------------ scripted model

// One generate result per model round, consumed in order across both runs.
const model = createScriptedModel([
  // Run 1, round 1: the model requests the read tool.
  { response: { toolCalls: [{ id: 'call-1', name: 'lookup_account', arguments: { account_id: 'a-1' } }] } },
  // Run 1, round 2: the model produces the final answer.
  { response: { message: { content: 'Account a-1 is active.' } } },
  // Run 2, round 1: the model requests the destructive tool (will be denied).
  { response: { toolCalls: [{ id: 'call-2', name: 'close_account', arguments: { account_id: 'a-1' } }] } },
])

// --------------------------------------------------------------------- agent

const recorder = new EvalRecorder()
const agent = new Agent({
  model: recorder.wrapModel(model),
  tools: [lookupAccount, closeAccount],
  approvalPolicy: policy,
  observer: multiObserver(recorder.observer, printApprovalTelemetry),
  hooks: [recorder.hook],
})

// Run 1: the read tool passes both policies and executes.
console.log('run 1: approved read call')
const reply = await agent.run('Is account a-1 active?')
console.log(`  final message: ${reply.content}`)

// Run 2: the destructive tool is denied — the run rejects with a structured,
// terminal error. The model gets no chance to retry a denied call.
console.log('run 2: denied destructive call')
try {
  await agent.run('Close account a-1.')
  console.error('expected the destructive call to be denied')
  process.exit(1)
} catch (err) {
  if (!AgentError.is(err, 'approval_denied')) throw err
  const info = AgentError.from(err)
  console.log(`  rejected: category=${info?.category} code=${info?.code} tool=${info?.toolName}`)
  console.log(`  message:  ${info?.message}`)
  recorder.recordOutcome({ error: err })
}

// The eval transcript records approval outcomes without exposing arguments.
const transcript = recorder.transcript()
assertToolCalled(transcript, 'lookup_account', 1)
assertApprovalDenied(transcript, 'close_account')
console.log('transcript: assertions passed')
for (const call of transcript.toolCalls) {
  console.log(`  recorded tool call: ${call.name} approved=${call.approved}${call.approvalReason !== undefined ? ` reason="${call.approvalReason}"` : ''}`)
}
