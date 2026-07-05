/**
 * Quickstart for @cubence/cube-agent-sdk.
 *
 * Part 1 runs an Agent against a hand-written Model object — no API key, no
 * network. Part 2 runs the same Agent code against the Anthropic Messages
 * API via createModel; it is skipped (exit 0) when ANTHROPIC_API_KEY is not
 * set, so this file always runs cleanly.
 *
 * Run with: node --experimental-strip-types examples/quickstart.ts
 */

import { Agent, createModel } from '@cubence/cube-agent-sdk'
import type { Model, ModelRequest, ModelResponse } from '@cubence/cube-agent-sdk'

// --- Part 1: any object with a `generate` method is a Model ---------------

const echoModel: Model = {
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const lastUser = [...request.messages].reverse().find(message => message.role === 'user')
    return {
      message: {
        role: 'assistant',
        content: `(echo model) system prompt: "${request.systemPrompt}" — you said: "${lastUser?.content ?? ''}"`,
      },
    }
  },
}

const localAgent = new Agent({
  model: echoModel,
  systemPrompt: 'You are a focused support agent.',
})

const localReply = await localAgent.run('Say hello.')
console.log('custom model reply:', localReply.content)

// --- Part 2: the same Agent code against a real provider ------------------

const apiKey = process.env.ANTHROPIC_API_KEY
if (apiKey === undefined || apiKey === '') {
  console.log('\nANTHROPIC_API_KEY is not set — skipping the live provider call.')
  console.log("Export it (or switch the config to 'openai_compatible' with OPENAI_API_KEY) to run part 2.")
  process.exit(0)
}

const model = createModel({
  apiType: 'anthropic_messages', // or 'openai_compatible' | 'openai_responses'
  apiKey,
  model: 'claude-sonnet-4-5',
  maxTokens: 512,
})

const agent = new Agent({
  model,
  systemPrompt: 'You are a focused support agent. Answer in one short sentence.',
})

const reply = await agent.run('Say hello.')
console.log('provider reply:', reply.content)
