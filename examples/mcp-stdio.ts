/**
 * MCP stdio bridge walkthrough — runs with NO external binaries and NO API key.
 *
 * A tiny inline Node script (spawned via `process.execPath -e`) acts as a fake
 * MCP server speaking newline-delimited JSON-RPC over stdin/stdout. The example
 * bridges its tools into SDK tools, wraps them with production safety limits,
 * drives a full agent run using a scripted model, then exercises the client
 * API directly: callTool, isError metadata, health, and typed error handling.
 *
 * Run: node --experimental-strip-types examples/mcp-stdio.ts
 */

import {
  Agent,
  AgentError,
  allowRisksApproval,
  createScriptedModel,
  withToolSafety,
} from '@cubence/cube-agent-sdk'
import { startMCPClient } from '@cubence/cube-agent-sdk/node'

// A minimal MCP stdio server: initialize handshake, tools/list, tools/call
// (one happy tool, one that reports isError), and ping. Everything else gets
// a JSON-RPC "method not found" error.
const FAKE_SERVER = `
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
const TOOLS = [
  {
    name: 'echo',
    description: 'Echoes text back; uppercases it when MCP_ECHO_MODE=loud.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'always_fails',
    description: 'Always returns an MCP isError result.',
    inputSchema: { type: 'object', properties: {} },
  },
]
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.id === undefined) return // notifications (e.g. notifications/initialized) get no response
  if (msg.method === 'initialize') {
    reply(msg.id, { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'inline-demo', version: '1.0.0' } })
  } else if (msg.method === 'tools/list') {
    reply(msg.id, { tools: TOOLS })
  } else if (msg.method === 'tools/call' && msg.params.name === 'echo') {
    const text = String((msg.params.arguments || {}).text || '')
    const out = process.env.MCP_ECHO_MODE === 'loud' ? text.toUpperCase() : text
    reply(msg.id, { content: [{ type: 'text', text: 'echo: ' + out }], isError: false, structuredContent: { echoed: out } })
  } else if (msg.method === 'tools/call' && msg.params.name === 'always_fails') {
    reply(msg.id, { content: [{ type: 'text', text: 'downstream service returned 503' }], isError: true })
  } else if (msg.method === 'ping') {
    reply(msg.id, {})
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } }) + '\\n')
  }
})
`

async function main(): Promise<void> {
  // startMCPClient (node entry) spawns the subprocess and resolves after the
  // initialize handshake. config.env is merged over process.env for the child.
  const client = await startMCPClient({
    name: 'inline-demo',
    transport: 'stdio',
    command: process.execPath, // the current Node binary
    args: ['-e', FAKE_SERVER],
    env: { MCP_ECHO_MODE: 'loud' },
  })

  try {
    console.log('connected:', client.name, '->', client.serverInfo)

    // --- Discover and bridge tools -----------------------------------------
    const bridged = await client.tools() // fetched once, cached; refreshTools() re-fetches
    console.log('server tools:', bridged.map(tool => tool.name).join(', '))

    // Bridged tools keep the raw MCP JSON Schema verbatim.
    console.log('echo schema:', JSON.stringify(bridged[0]?.parameters))

    // Bridged tools have no risk/safety of their own — wrap before registering.
    const tools = bridged.map(tool =>
      withToolSafety(tool, {
        risk: 'read',
        timeoutMs: 2_000,
        maxResultBytes: 8_192,
        scopes: [{ kind: 'mcp_server', value: client.name }],
      }),
    )

    // --- Run a full agent loop over the bridged tool (no API key needed) ---
    const model = createScriptedModel([
      { response: { toolCalls: [{ id: 'call-1', name: 'echo', arguments: { text: 'hello over mcp' } }] } },
      { response: { message: { content: 'The MCP echo tool answered.' } } },
    ])
    const agent = new Agent({ model, tools, approvalPolicy: allowRisksApproval('read') })
    const reply = await agent.run('Please echo something.')
    console.log('agent reply:', reply.content)

    // --- Direct client calls ------------------------------------------------
    const direct = await client.callTool('echo', { text: 'direct call' })
    console.log('direct content:', direct.content)
    console.log('direct metadata:', direct.metadata) // mcpServer, mcpTool, mcpIsError, mcpStructuredContent

    // An MCP result with isError: true does NOT throw; check the metadata.
    const failed = await client.callTool('always_fails', {})
    console.log('isError result:', failed.metadata?.['mcpIsError'], '-', failed.content)

    // Unknown tool names fail fast from the cached list — no server round-trip.
    try {
      await client.callTool('no_such_tool', {})
    } catch (err) {
      console.log('unknown tool ->', AgentError.is(err, 'mcp_tool_not_found') ? 'mcp_tool_not_found' : err)
    }

    // Liveness probe (MCP ping). Retried on transient failures; tools/call never is.
    await client.health()
    console.log('health: ok')
  } finally {
    // Ends stdin + SIGTERM, escalating to SIGKILL after 2s. Idempotent.
    await client.close()
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
