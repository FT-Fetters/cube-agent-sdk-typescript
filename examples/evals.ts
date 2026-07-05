/**
 * Deterministic agent testing with scripted models and EvalRecorder.
 *
 * No API key required — scripted models replace the provider entirely, so
 * this example always runs offline.
 *
 * It walks through:
 *   1. recording a tool-using run driven by createScriptedModel
 *   2. asserting on the sanitized transcript with the assert* helpers
 *   3. recording an approval denial as a terminal outcome
 *   4. proving byte-identical determinism with stableJson (golden files)
 *   5. recording a streaming run driven by createScriptedStreamModel
 *
 * Run with: node --experimental-strip-types examples/evals.ts
 */

import {
  Agent,
  AgentError,
  EvalRecorder,
  assertApprovalDenied,
  assertEventOrder,
  assertFinalMessage,
  assertObservation,
  assertToolCalled,
  createScriptedModel,
  createScriptedStreamModel,
  defineTool,
  denyToolsApproval,
  stableJson,
} from '@cubence/cube-agent-sdk'
import type { RunTranscript, ScriptedModel } from '@cubence/cube-agent-sdk'

// --------------------------------------------------------------------- tools

const searchOrders = defineTool<{ customer_id: string }>({
  name: 'search_orders',
  description: 'Find open orders for a customer',
  risk: 'read',
  parameters: {
    type: 'object',
    required: ['customer_id'],
    properties: {
      customer_id: { type: 'string', description: 'Customer identifier' },
    },
  },
  execute: async args => `2 open orders for ${args.customer_id}`,
})

const deleteOrder = defineTool<{ order_id: string }>({
  name: 'delete_order',
  description: 'Permanently delete an order',
  risk: 'destructive',
  execute: async () => 'deleted', // never runs in this example — approval denies it
})

// ----------------------------------------------- 1. record a tool-using run

// A fresh model, recorder, and agent per recorded run. Fixed agent id +
// fresh instance means run/request correlation IDs restart at 1, which is
// what makes transcripts byte-identical across runs (see step 4).
async function recordSupportRun(): Promise<{ transcript: RunTranscript; model: ScriptedModel }> {
  const model = createScriptedModel([
    // Round 1: the model requests the tool. Arguments are used by the tool
    // but never appear in the transcript.
    { response: { toolCalls: [{ id: 'call-1', name: 'search_orders', arguments: { customer_id: 'c-42' } }] } },
    // Round 2: the model produces the final answer, with token usage.
    {
      response: {
        message: { content: 'Customer c-42 has 2 open orders.' },
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
      },
    },
  ])
  const recorder = new EvalRecorder()
  const agent = new Agent({
    id: 'support-eval',
    model: recorder.wrapModel(model),
    systemPrompt: 'You are a terse support agent.',
    tools: [searchOrders],
    observer: recorder.observer,
    hooks: [recorder.hook],
  })
  const message = await agent.run('How many open orders does customer c-42 have?')
  recorder.recordOutcome({ message })
  return { transcript: recorder.transcript(), model }
}

const { transcript, model } = await recordSupportRun()

// The scripted model kept deep copies of every request the agent sent.
console.log('1. tool-using run')
console.log(`   model received ${model.requests.length} requests`)
const secondRound = model.requests[1]
if (secondRound !== undefined) {
  const toolNames = (secondRound.tools ?? []).map(tool => tool.name).join(', ')
  console.log(`   round 2 context: ${secondRound.messages.length} messages, tools offered: [${toolNames}]`)
}

// Transcript assertions: each helper throws a descriptive Error on mismatch.
assertToolCalled(transcript, 'search_orders')                          // at least once
assertToolCalled(transcript, 'search_orders', 1)                       // exactly once
assertFinalMessage(transcript, 'Customer c-42 has 2 open orders.')     // exact string
assertFinalMessage(transcript, /open orders/)                          // regex
assertFinalMessage(transcript, content => content.startsWith('Customer')) // predicate
assertObservation(transcript, 'after_tool')                            // by event type
assertObservation(transcript, o => o.type === 'after_model' && o.tokenUsage?.totalTokens === 20)
assertEventOrder(transcript, [
  'before_model', 'after_model',                                       // round 1
  'before_approval', 'after_approval', 'before_tool', 'after_tool',    // the tool call
  'before_model', 'after_model',                                       // round 2
])
console.log('   transcript assertions passed')

// The transcript is sanitized: tool arguments never appear in it — only
// names, call IDs, approval outcomes, and result byte counts.
if (JSON.stringify(transcript).includes('"arguments"')) {
  console.error('expected the transcript to omit tool arguments')
  process.exit(1)
}
for (const call of transcript.toolCalls) {
  console.log(
    `   recorded tool call: ${call.name} (${call.callId}) approved=${call.approved} resultBytes=${call.resultContentBytes}`,
  )
}

// ------------------------------------------ 2. record an approval denial run

console.log('2. approval denial run')
{
  const recorder = new EvalRecorder()
  const denialModel = createScriptedModel([
    { response: { toolCalls: [{ id: 'call-9', name: 'delete_order', arguments: { order_id: 'o-1' } }] } },
  ])
  const agent = new Agent({
    id: 'denial-eval',
    model: recorder.wrapModel(denialModel),
    tools: [deleteOrder],
    approvalPolicy: denyToolsApproval('delete_order'),
    observer: recorder.observer,
    hooks: [recorder.hook],
  })
  try {
    await agent.run('Delete order o-1.')
    console.error('expected the run to be rejected')
    process.exit(1)
  } catch (error) {
    if (!AgentError.is(error, 'approval_denied')) throw error
    recorder.recordOutcome({ error }) // stored as a string in the transcript
  }
  const denied = recorder.transcript()
  assertApprovalDenied(denied)                  // some tool call was denied
  assertApprovalDenied(denied, 'delete_order')  // that specific tool was denied
  assertObservation(denied, o => o.type === 'after_approval' && o.approved === false)
  console.log(`   outcome.error: ${denied.outcome.error}`)
  console.log(`   tool call errorCategory: ${denied.toolCalls[0]?.errorCategory}`)
}

// ------------------------------------------------ 3. golden-file determinism

console.log('3. determinism / golden files')
const secondRun = await recordSupportRun()
const golden = stableJson(transcript)
if (stableJson(secondRun.transcript) !== golden) {
  console.error('expected two identical runs to produce byte-identical transcripts')
  process.exit(1)
}
console.log('   two identical runs produced byte-identical stableJson output')
console.log('   golden excerpt (transcript.toolCalls):')
for (const line of stableJson(transcript.toolCalls).trimEnd().split('\n')) {
  console.log(`     ${line}`)
}

// ------------------------------------------------------ 4. a streaming run

console.log('4. streaming run')
{
  const recorder = new EvalRecorder()
  const streaming = createScriptedStreamModel([
    {
      events: [
        { type: 'delta', delta: 'All ' },
        { type: 'delta', delta: 'clear.' },
        {
          type: 'done',
          message: { role: 'assistant', content: 'All clear.' },
          usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
        },
      ],
    },
  ])
  const agent = new Agent({
    id: 'stream-eval',
    model: recorder.wrapModel(streaming),
    observer: recorder.observer,
    hooks: [recorder.hook],
  })

  const stream = agent.runStream('Status?')
  let printed = ''
  for await (const event of stream) {
    if (event.type === 'delta') printed += event.delta
  }
  recorder.recordOutcome({ message: await stream.finalMessage() })

  const streamed = recorder.transcript()
  assertFinalMessage(streamed, 'All clear.')
  const exchange = streamed.modelExchanges[0]
  console.log(`   deltas seen by the consumer: ${JSON.stringify(printed)}`)
  console.log(`   recorded exchange usage: ${JSON.stringify(exchange?.response?.usage)}`)
}

console.log('done: all eval assertions passed')
