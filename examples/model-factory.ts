/**
 * Model factory walkthrough: createModel for all three adapter protocols,
 * base-URL normalization, custom fetch injection, capability negotiation,
 * and a custom Model implementation with usage reporting.
 *
 * Entirely network-free — every adapter gets an injected fetch that records
 * the request URL and returns a canned provider response, so no API key is
 * needed and the example always exits 0:
 *
 *   node --experimental-strip-types examples/model-factory.ts
 */

import {
  Agent,
  AgentError,
  CapabilityMismatchError,
  assertModelCapabilities,
  capabilitiesOf,
  createModel,
  modelSatisfiesCapabilities,
  selectModelByCapabilities,
} from '@cubence/cube-agent-sdk'
import type {
  Model,
  ModelCapability,
  ModelRequest,
  ModelResponse,
} from '@cubence/cube-agent-sdk'

// --- a recording fetch: no network, canned provider responses --------------

function cannedFetch(payload: unknown, urls: string[]): typeof fetch {
  return async input => {
    urls.push(input instanceof Request ? input.url : String(input))
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
}

// Minimal wire responses in each provider's shape.
const anthropicPayload = {
  content: [{ type: 'text', text: 'hello from anthropic_messages' }],
  usage: { input_tokens: 12, output_tokens: 5 }, // total derived by the adapter
}
const chatCompletionsPayload = {
  choices: [{ message: { role: 'assistant', content: 'hello from openai_compatible' } }],
  usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
}
const responsesPayload = {
  status: 'completed',
  output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello from openai_responses' }] },
  ],
  usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 },
}

const request: ModelRequest = {
  agentId: 'factory-demo',
  systemPrompt: 'You are terse.',
  messages: [{ role: 'user', content: 'Say hello.' }],
}

// --- one config shape, three adapters ---------------------------------------

console.log('--- createModel: three protocols, endpoint normalization ---')

const cases = [
  { apiType: 'anthropic_messages', baseUrl: 'https://proxy.example.com/gateway', payload: anthropicPayload },
  { apiType: 'openai_compatible', baseUrl: 'https://llm.example.com/v1', payload: chatCompletionsPayload },
  { apiType: 'openai_responses', baseUrl: 'https://example.com', payload: responsesPayload },
] as const

for (const { apiType, baseUrl, payload } of cases) {
  const urls: string[] = []
  const model = createModel({
    apiType,
    baseUrl,
    apiKey: 'demo-key',
    model: 'demo-model',
    maxTokens: 256,
    fetch: cannedFetch(payload, urls), // custom fetch injection
  })
  const response = await model.generate(request)
  console.log(`${apiType}:`)
  console.log(`  baseUrl ${baseUrl}`)
  console.log(`  -> endpoint ${urls[0]}`)
  console.log(`  reply "${response.message.content}" usage=${JSON.stringify(response.usage)}`)
}

// Unknown apiType fails with a stable error code.
try {
  createModel({ apiType: 'grpc' as never, model: 'x' })
} catch (error) {
  console.log(`unknown apiType -> code=${AgentError.from(error)?.code}`)
}

// --- capability negotiation --------------------------------------------------

console.log('\n--- capabilities ---')

const anthropic = createModel({ apiType: 'anthropic_messages', model: 'demo', fetch: cannedFetch(anthropicPayload, []) })
const chat = createModel({ apiType: 'openai_compatible', model: 'demo', fetch: cannedFetch(chatCompletionsPayload, []) })

console.log('anthropic_messages declares:', [...(capabilitiesOf(anthropic) ?? [])].join(', '))
console.log('openai_compatible declares: ', [...(capabilitiesOf(chat) ?? [])].join(', '))

const needsReasoning: ModelCapability[] = ['tools', 'streaming', 'reasoning_metadata']
console.log('chat satisfies reasoning_metadata?', modelSatisfiesCapabilities(chat, needsReasoning))
const picked = selectModelByCapabilities([chat, anthropic], needsReasoning)
console.log('selectModelByCapabilities picked:', picked === anthropic ? 'anthropic_messages' : 'openai_compatible')

try {
  assertModelCapabilities(chat, needsReasoning, 'demo')
} catch (error) {
  if (error instanceof CapabilityMismatchError) {
    console.log(`assertModelCapabilities -> code=${error.code} missing=[${error.missing.join(', ')}]`)
  }
}

// --- a custom Model: any object with generate() ------------------------------

console.log('\n--- custom model ---')

const customModel: Model & { capabilities(): ModelCapability[] } = {
  // Optional: declaring capabilities opts into the agent's prechecks.
  capabilities: () => ['tools', 'token_usage'],
  async generate(modelRequest: ModelRequest): Promise<ModelResponse> {
    const lastUser = [...modelRequest.messages].reverse().find(message => message.role === 'user')
    const text = `echo: ${lastUser?.content ?? ''}`
    return {
      message: { role: 'assistant', content: text },
      // Report usage only when you actually know it; omit otherwise.
      usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
    }
  },
}

const agent = new Agent({ model: customModel, systemPrompt: 'irrelevant for the echo model' })
const reply = await agent.run('models are just objects')
console.log(`agent reply: "${reply.content}"`)

console.log('\ndone.')
