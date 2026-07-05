/**
 * Node entry point (`@cubence/cube-agent-sdk/node`): everything from the core
 * SDK plus the Node-only pieces — the stdio MCP transport and client starter,
 * the file-backed session store, and filesystem loaders for instruction files
 * and SKILL.md skill directories.
 */

export * from '../index.js'

// Explicit named exports take precedence over the star export above, so this
// node-aware startMCPClient (which adds stdio support) shadows the core
// http/sse-only starter re-exported from '../index.js'.
export { createStdioTransport, startMCPStdioClient, startMCPClient } from './mcp-stdio.js'
export { FileSessionStore } from './file-session-store.js'
export { loadInstructionFiles, loadSkills } from './loaders.js'
