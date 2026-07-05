/**
 * Streaming walkthrough: consuming every StreamEvent variant, a tool round
 * inside the stream, finalMessage(), and streamObservations telemetry.
 *
 * Runs against the real Anthropic API when ANTHROPIC_API_KEY is set, and
 * falls back to a deterministic scripted stream model otherwise — so it
 * always runs and always exits 0:
 *
 *   node --experimental-strip-types examples/streaming.ts
 */

import {
  Agent,
  createModel,
  createScriptedStreamModel,
  defineTool,
} from '@cubence/cube-agent-sdk'
import type { Model, Observation } from '@cubence/cube-agent-sdk'

// --- a small tool the model can call mid-stream ---------------------------

const localTime = defineTool<{ city: string }>({
  name: 'local_time',
  description: 'Returns the current local time for a city',
  risk: 'read',
  parameters: {
    type: 'object',
    required: ['city'],
    properties: {
      city: { type: 'string', description: 'City name' },
    },
  },
  safety: { timeoutMs: 1_000, maxResultBytes: 1_024 },
  execute: async args => `The current time in ${args.city} is 14:05.`,
})

// --- pick a model: real provider when a key exists, scripted otherwise ----

function pickModel(): { model: Model; mode: 'anthropic' | 'scripted' } {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (apiKey !== undefined && apiKey !== '') {
    return {
      mode: 'anthropic',
      model: createModel({
        apiType: 'anthropic_messages',
        apiKey,
        model: 'claude-sonnet-4-5',
      }),
    }
  }
  // No key: script the same shape a provider stream would produce —
  // round 1 requests a tool call, round 2 streams the final answer.
  return {
    mode: 'scripted',
    model: createScriptedStreamModel([
      {
        events: [
          { type: 'tool_call_start', toolCall: { id: 'call-1', name: 'local_time', index: 0 } },
          { type: 'tool_call_done', toolCall: { id: 'call-1', name: 'local_time', index: 0 } },
          {
            type: 'done',
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 'call-1', name: 'local_time', arguments: { city: 'Lisbon' } }],
            },
          },
        ],
      },
      {
        events: [
          { type: 'thinking_delta', delta: '(reading the tool result...)' },
          { type: 'delta', delta: 'It is currently ' },
          { type: 'delta', delta: '14:05 in Lisbon.' },
          {
            type: 'done',
            message: { role: 'assistant', content: 'It is currently 14:05 in Lisbon.' },
            usage: { inputTokens: 42, outputTokens: 12, totalTokens: 54 },
            finish: { reason: 'end_turn' },
          },
        ],
      },
      // A second run drives finalMessage() below.
      {
        events: [
          { type: 'delta', delta: 'Lisbon is in the WET/WEST time zone.' },
          {
            type: 'done',
            message: { role: 'assistant', content: 'Lisbon is in the WET/WEST time zone.' },
          },
        ],
      },
    ]),
  }
}

const { model, mode } = pickModel()
if (mode === 'scripted') {
  console.log('ANTHROPIC_API_KEY is not set - using a scripted stream model.')
  console.log('Set the variable to stream from the real Anthropic API.\n')
}

// --- observer-only stream lifecycle telemetry ------------------------------

const observer = (observation: Observation): void => {
  if (!observation.type.startsWith('stream_')) return
  const telemetry = observation.streamTelemetry
  console.log(
    `  [observer] ${observation.type} round=${observation.round}` +
      (telemetry !== undefined ? ` deltas=${telemetry.deltaCount} bytes=${telemetry.byteCount}` : ''),
  )
}

const agent = new Agent({
  model,
  systemPrompt: 'You answer time questions. Use the local_time tool for current times.',
  tools: [localTime],
  observer,
})

// --- run 1: consume every event variant ------------------------------------

console.log('--- run 1: for await over every event ---')
const stream = agent.runStream('What time is it in Lisbon right now?', {
  streamObservations: true, // emit observer-only stream_* observations
})

for await (const event of stream) {
  switch (event.type) {
    case 'delta':
      process.stdout.write(event.delta)
      break
    case 'thinking_delta':
      // Caller-visible reasoning text; never committed to history.
      console.log(`  [thinking] ${event.delta}`)
      break
    case 'tool_call_start':
      // Safe boundary metadata only: id/name/index, never arguments.
      console.log(`  [tool_call_start] ${event.toolCall.name ?? '?'} (${event.toolCall.id ?? '?'})`)
      break
    case 'tool_call_done':
      console.log(`  [tool_call_done]  ${event.toolCall.name ?? '?'}`)
      break
    case 'done':
      // Exactly one done per stream, even across tool rounds.
      console.log(`\n  [done] finish=${event.finish?.reason ?? '(none)'} usage=${JSON.stringify(event.usage ?? null)}`)
      break
    case 'error':
      // Exactly one terminal event: done or error, never both.
      throw event.error
    default:
      // Unknown event types are forwarded untouched; ignore for forward compat.
      break
  }
}

// The final message was committed only after the done event was delivered.
console.log(`history now: ${agent.messages().map(message => message.role).join(' -> ')}`)

// --- run 2: finalMessage() drains the stream internally ---------------------

console.log('\n--- run 2: finalMessage() only ---')
const final = await agent.runStream('Which time zone is that?').finalMessage()
console.log(`final message: ${final.content}`)

console.log('\ndone.')
