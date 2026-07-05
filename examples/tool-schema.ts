/**
 * Tool schemas, validation semantics, and safety guardrails.
 *
 * Runs fully offline — a scripted model stands in for a real provider, so no
 * API key is required.
 *
 *   node --experimental-strip-types examples/tool-schema.ts
 *
 * Covers:
 *   1. What the JSON-Schema subset enforces (paths, code points, unanchored
 *      patterns, integer-valued floats, ignored keywords, defaults).
 *   2. The tool-failure feedback loop: validation errors, timeouts, and
 *      oversized results become corrective tool messages the model can react
 *      to; the run itself keeps going.
 *   3. withToolSafety: adding limits and a risk label to a third-party tool.
 */

import {
  Agent,
  ToolValidationError,
  createScriptedModel,
  defineTool,
  toolRiskOf,
  validateToolArguments,
  withToolSafety,
} from '@cubence/cube-agent-sdk'
import type { Tool, ToolParametersSchema } from '@cubence/cube-agent-sdk'

// --------------------------------------------------------------------------
// 1. Validation semantics, demonstrated directly against the validator.
// --------------------------------------------------------------------------

function check(label: string, schema: ToolParametersSchema, args: Record<string, unknown>): void {
  try {
    validateToolArguments('demo', schema, args)
    console.log(`  ${label}: valid`)
  } catch (err) {
    if (!(err instanceof ToolValidationError)) throw err
    // path names the exact parameter ($, .property, [index]); the rejected
    // value itself never appears in the error.
    console.log(`  ${label}: ${err.path} -> ${err.reason}`)
  }
}

const orderSchema: ToolParametersSchema = {
  type: 'object',
  required: ['account_id'],
  additionalProperties: false,
  properties: {
    account_id: { type: 'string', minLength: 3 },
    count: { type: 'integer', minimum: 1 },
    priority: { type: 'string', enum: ['low', 'high'] },
    items: {
      type: 'array',
      maxItems: 3,
      items: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
    },
  },
}

console.log('validation semantics:')
check('missing required parameter', orderSchema, {})
check('nested paths use [index].property', orderSchema, {
  account_id: 'acc-1',
  items: [{ name: 'a' }, { name: 7 }],
})
check('integer accepts 5.0', orderSchema, { account_id: 'acc-1', count: 5.0 })
check('integer rejects 5.5', orderSchema, { account_id: 'acc-1', count: 5.5 })
// '𝒳' is one code point but two UTF-16 units; minLength counts code points.
check('lengths count code points', orderSchema, { account_id: '\u{1D4B3}\u{1D4B3}\u{1D4B3}' })
check('enum membership', orderSchema, { account_id: 'acc-1', priority: 'urgent' })
check('additionalProperties: false', orderSchema, { account_id: 'acc-1', extra: 1 })

const patternSchema: ToolParametersSchema = {
  type: 'object',
  properties: { id: { type: 'string', pattern: 'b+' } },
}
check('pattern is unanchored (substring match)', patternSchema, { id: 'aaabbbccc' })
check('pattern must occur somewhere', patternSchema, { id: 'ccc' })

// Unrecognized keywords from raw MCP JSON Schemas are ignored (format, anyOf,
// $schema, ...); only the documented subset is enforced.
const mcpish = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string', format: 'uuid', examples: ['ignored'] },
    meta: { anyOf: [{ type: 'string' }, { type: 'number' }] },
  },
} as unknown as ToolParametersSchema
check('unknown keywords are ignored', mcpish, { id: 'abc', meta: [1, 2] })

// `default` is descriptor-only: it is sent to the provider but never
// injected into the arguments your tool receives.
const defaulted: ToolParametersSchema = {
  type: 'object',
  properties: { region: { type: 'string', default: 'us-east-1' } },
}
const untouched: Record<string, unknown> = {}
validateToolArguments('demo', defaulted, untouched)
console.log(`  defaults are never injected: args stay ${JSON.stringify(untouched)}`)

// --------------------------------------------------------------------------
// 2. Tools under safety limits, driven through an agent.
// --------------------------------------------------------------------------

const payInvoice = defineTool<{ account_id: string; amount: number }>({
  name: 'pay_invoice',
  description: 'Pay an open invoice from an account',
  risk: 'write',
  parameters: {
    type: 'object',
    required: ['account_id', 'amount'],
    properties: {
      account_id: { type: 'string', minLength: 3 },
      amount: { type: 'number', minimum: 0.5, maximum: 1000 },
    },
  },
  safety: { timeoutMs: 1_000, maxConcurrency: 4, maxResultBytes: 4_096 },
  execute: async args => `paid ${args.amount} from ${args.account_id}`,
})

const slowLookup = defineTool({
  name: 'slow_lookup',
  description: 'Simulates a hung dependency; the SDK enforces the timeout',
  risk: 'read',
  safety: { timeoutMs: 50 },
  execute: (_args, context) =>
    new Promise<string>(resolve => {
      const timer = setTimeout(() => resolve('too late'), 30_000)
      // Cooperative cancellation: the tool-facing signal aborts on timeout
      // (and on run cancellation). Settling promptly also releases the
      // tool's concurrency slot.
      context.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          resolve('aborted')
        },
        { once: true },
      )
    }),
})

// A "third-party" tool (imagine it came from an MCP client): no schema, no
// risk, no limits. Wrap it instead of rewriting it.
const thirdParty: Tool = {
  name: 'fetch_doc',
  description: 'Fetch a document from an external source',
  execute: async () => 'x'.repeat(64),
}
const guardedFetch = withToolSafety(thirdParty, {
  risk: 'read',
  timeoutMs: 2_000,
  maxResultBytes: 16, // deliberately smaller than the 64-byte result
  scopes: [{ kind: 'source', value: 'docs-readonly' }],
})

console.log('\nrisk labels:')
console.log(`  fetch_doc unwrapped: ${toolRiskOf(thirdParty)}`) // unspecified
console.log(`  fetch_doc wrapped:   ${toolRiskOf(guardedFetch)}`) // read

// The scripted model plays four rounds: bad arguments, two guardrail
// failures, corrected arguments, then a final answer.
const model = createScriptedModel([
  // Round 1: amount exceeds the schema maximum -> tool_validation feedback.
  {
    response: {
      toolCalls: [{ id: 'c1', name: 'pay_invoice', arguments: { account_id: 'acc-1', amount: 9_999 } }],
    },
  },
  // Round 2: a hung tool -> tool_timeout feedback; an oversized result ->
  // tool_result_too_large feedback. Neither aborts the run.
  {
    response: {
      toolCalls: [
        { id: 'c2', name: 'slow_lookup', arguments: {} },
        { id: 'c3', name: 'fetch_doc', arguments: {} },
      ],
    },
  },
  // Round 3: corrected arguments -> the tool actually executes.
  {
    response: {
      toolCalls: [{ id: 'c4', name: 'pay_invoice', arguments: { account_id: 'acc-1', amount: 250 } }],
    },
  },
  // Round 4: final assistant message, no tool calls.
  { response: { message: { content: 'Paid 250 from acc-1.' } } },
])

const agent = new Agent({
  model,
  tools: [payInvoice, slowLookup, guardedFetch],
  maxToolRounds: 5,
})

const reply = await agent.run('Pay my invoice.')

console.log('\ntool messages the model saw (feedback loop):')
for (const message of agent.messages()) {
  if (message.role === 'tool') console.log(`  [${message.name}] ${message.content}`)
}
console.log(`\nfinal reply: ${reply.content}`)

// Only approval denials and hook rejections are terminal; every failure
// above was converted into feedback and the run still succeeded.
