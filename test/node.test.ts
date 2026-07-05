import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { AgentError, SessionPersistenceError } from '../src/errors.js'
import type { ToolExecutionContext } from '../src/tools/tool.js'
import type { MCPServerConfig, MCPTransport } from '../src/mcp/types.js'
import { createSessionRecord, createSessionSnapshot } from '../src/session.js'
import { createStdioTransport, startMCPClient, startMCPStdioClient } from '../src/node/mcp-stdio.js'
import { FileSessionStore } from '../src/node/file-session-store.js'
import { loadInstructionFiles, loadSkills } from '../src/node/loaders.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()!
    await cleanup().catch(() => undefined)
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function trackTransport(transport: MCPTransport): MCPTransport {
  cleanups.push(() => transport.close())
  return transport
}

/** Fake MCP stdio server: newline-delimited JSON-RPC over stdin/stdout. */
const HAPPY_SERVER = `
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress' }) + '\\n')
    reply(msg.id, { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fake-stdio', version: '9.9.9' } })
  } else if (msg.method === 'tools/list') {
    reply(msg.id, { tools: [{ name: 'echo', description: 'Echoes text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] })
  } else if (msg.method === 'tools/call') {
    reply(msg.id, { content: [{ type: 'text', text: 'echo:' + ((msg.params.arguments || {}).text || '') + ':' + (process.env.MCP_STDIO_TEST || '') }], isError: false })
  } else if (msg.method === 'ping') {
    reply(msg.id, {})
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } }) + '\\n')
  }
})
`

/** Completes the handshake, then exits without answering tools/list. */
const EXIT_ON_TOOLS_LIST_SERVER = `
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'quitter' } } }) + '\\n')
  } else if (msg.method === 'tools/list') {
    process.exit(0)
  }
})
`

/** Exits with a code after reading the first request, never responding. */
const EXIT_AFTER_FIRST_LINE_SERVER = `
process.stdin.once('data', () => process.exit(7))
`

/** Stays alive silently; exits when it reads a "quit" notification. */
const QUIT_ON_COMMAND_SERVER = `
process.stdin.on('data', chunk => { if (chunk.toString().includes('"quit"')) process.exit(3) })
setInterval(() => {}, 1000)
`

/** Answers the first request with a non-JSON stdout line. */
const GARBAGE_SERVER = `
process.stdin.once('data', () => process.stdout.write('this is not json\\n'))
setInterval(() => {}, 1000)
`

/** Ignores SIGTERM and stdin EOF so only SIGKILL can end it; answers requests. */
const STUBBORN_SERVER = `
process.on('SIGTERM', () => {})
process.stdin.on('data', chunk => {
  chunk.toString().split('\\n').filter(Boolean).forEach(line => {
    const msg = JSON.parse(line)
    if (msg.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n')
  })
})
process.stdin.on('end', () => {})
setInterval(() => {}, 1000)
`

function stdioConfig(script: string, overrides: Partial<MCPServerConfig> = {}): MCPServerConfig {
  return {
    name: 'fake',
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', script],
    ...overrides,
  }
}

function executionContext(callId: string, name: string, args: Record<string, unknown>): ToolExecutionContext {
  return {
    call: { id: callId, name, arguments: args },
    signal: new AbortController().signal,
    agentId: 'agent-1',
    runId: 'run-1',
  }
}

describe('createStdioTransport', () => {
  it('requires a command', () => {
    let caught: unknown
    try {
      createStdioTransport({ name: 'x', transport: 'stdio' })
    } catch (error) {
      caught = error
    }
    expect(AgentError.is(caught, 'config')).toBe(true)
  })

  it('rejects non-stdio transports', () => {
    let caught: unknown
    try {
      createStdioTransport({ name: 'x', transport: 'http', url: 'https://example.com' })
    } catch (error) {
      caught = error
    }
    expect(AgentError.is(caught, 'config')).toBe(true)
  })

  it('resolves notifications with an empty object', async () => {
    const transport = trackTransport(createStdioTransport(stdioConfig(HAPPY_SERVER)))
    await expect(transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' })).resolves.toEqual({})
  })

  it('rejects every pending request with mcp_process_exited when the process exits', async () => {
    const transport = trackTransport(createStdioTransport(stdioConfig(QUIT_ON_COMMAND_SERVER)))
    const first = transport.send({ jsonrpc: '2.0', id: 1, method: 'wait' })
    const second = transport.send({ jsonrpc: '2.0', id: 2, method: 'wait' })
    const firstOutcome = first.then(
      () => undefined,
      (error: unknown) => error,
    )
    const secondOutcome = second.then(
      () => undefined,
      (error: unknown) => error,
    )
    await transport.send({ jsonrpc: '2.0', method: 'quit' })
    const [firstError, secondError] = await Promise.all([firstOutcome, secondOutcome])
    expect(AgentError.is(firstError, 'mcp_process_exited')).toBe(true)
    expect(AgentError.is(secondError, 'mcp_process_exited')).toBe(true)
  })

  it('fails a pending request when the server writes invalid JSON', async () => {
    const transport = trackTransport(createStdioTransport(stdioConfig(GARBAGE_SERVER)))
    let caught: unknown
    try {
      await transport.send({ jsonrpc: '2.0', id: 1, method: 'anything' })
    } catch (error) {
      caught = error
    }
    expect(AgentError.is(caught, 'mcp_transport')).toBe(true)
  })

  it('rejects sends after close', async () => {
    const transport = createStdioTransport(stdioConfig(HAPPY_SERVER))
    await transport.close()
    let caught: unknown
    try {
      await transport.send({ jsonrpc: '2.0', id: 9, method: 'ping' })
    } catch (error) {
      caught = error
    }
    expect(AgentError.is(caught, 'mcp_transport')).toBe(true)
  })

  it('escalates close from SIGTERM to SIGKILL after two seconds', async () => {
    const transport = createStdioTransport(stdioConfig(STUBBORN_SERVER))
    // Round-trip once so the server has installed its SIGTERM handler.
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' })
    const started = Date.now()
    await transport.close()
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(1800)
    expect(elapsed).toBeLessThan(10_000)
  })

  it('close is idempotent and fast for a well-behaved server', async () => {
    const transport = createStdioTransport(stdioConfig(HAPPY_SERVER))
    await transport.close()
    await expect(transport.close()).resolves.toBeUndefined()
  })
})

describe('startMCPStdioClient', () => {
  it('spawns the server, completes the handshake, and bridges tools', async () => {
    const client = await startMCPStdioClient(stdioConfig(HAPPY_SERVER, { env: { MCP_STDIO_TEST: 'env-ok' } }))
    cleanups.push(() => client.close())

    expect(client.serverInfo?.name).toBe('fake-stdio')
    expect(client.serverInfo?.version).toBe('9.9.9')

    const tools = await client.tools()
    expect(tools).toHaveLength(1)
    const echo = tools[0]!
    expect(echo.name).toBe('echo')
    expect(echo.description).toBe('Echoes text')
    expect(echo.parameters).toBeDefined()

    const result = await echo.execute({ text: 'hi' }, executionContext('call-1', 'echo', { text: 'hi' }))
    expect(typeof result).toBe('object')
    const toolResult = result as { callId: string; content: string; metadata?: Record<string, unknown> }
    expect(toolResult.callId).toBe('call-1')
    expect(toolResult.content).toBe('echo:hi:env-ok')
    expect(toolResult.metadata?.['mcpIsError']).toBe(false)

    await expect(client.health()).resolves.toBeUndefined()
    await client.close()
    await client.close()
  })

  it('passes config.env to the spawned process on top of process.env', async () => {
    const client = await startMCPStdioClient(stdioConfig(HAPPY_SERVER, { env: { MCP_STDIO_TEST: 'from-config' } }))
    cleanups.push(() => client.close())
    const result = await client.callTool('echo', { text: 'x' })
    expect(result.content).toBe('echo:x:from-config')
  })

  it('rejects an in-flight request with mcp_process_exited when the server dies', async () => {
    const client = await startMCPStdioClient(stdioConfig(EXIT_ON_TOOLS_LIST_SERVER))
    cleanups.push(() => client.close())
    let caught: unknown
    try {
      await client.tools()
    } catch (error) {
      caught = error
    }
    expect(AgentError.is(caught, 'mcp_process_exited')).toBe(true)
  })

  it('fails connect with mcp_process_exited when the server exits during the handshake', async () => {
    let caught: unknown
    try {
      await startMCPStdioClient(stdioConfig(EXIT_AFTER_FIRST_LINE_SERVER))
    } catch (error) {
      caught = error
    }
    expect(AgentError.is(caught, 'mcp_process_exited')).toBe(true)
  })
})

describe('node startMCPClient', () => {
  it('dispatches stdio configs to the stdio client', async () => {
    const client = await startMCPClient(stdioConfig(HAPPY_SERVER))
    cleanups.push(() => client.close())
    expect(client.serverInfo?.name).toBe('fake-stdio')
  })

  it('dispatches http configs to the fetch transport', async () => {
    let caught: unknown
    try {
      await startMCPClient({ name: 'h', transport: 'http' })
    } catch (error) {
      caught = error
    }
    expect(AgentError.is(caught, 'config')).toBe(true)
    expect((caught as AgentError).message).toContain('url is required')
  })
})

describe('FileSessionStore', () => {
  const sampleRecord = (id: string) =>
    createSessionRecord(
      id,
      createSessionSnapshot([
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'world', toolCalls: [{ id: 'c1', name: 'echo', arguments: { a: 1 } }] },
      ]),
    )

  it('saves one JSON file per session under the root using encodeURIComponent', async () => {
    const root = await makeTempDir('cube-file-store-')
    const store = new FileSessionStore(root)
    const id = 'user/one two'
    await store.saveSession(sampleRecord(id))

    const files = await readdir(root)
    expect(files).toContain(`${encodeURIComponent(id)}.json`)
    expect(files.filter(name => name.endsWith('.tmp'))).toEqual([])

    const parsed = JSON.parse(await readFile(join(root, `${encodeURIComponent(id)}.json`), 'utf8')) as {
      record?: unknown
      events?: unknown
    }
    expect(parsed.record).toBeDefined()
    expect(Array.isArray(parsed.events)).toBe(true)
  })

  it('round-trips records and enforces optimistic versioning', async () => {
    const root = await makeTempDir('cube-file-store-')
    const store = new FileSessionStore(root)
    const saved = await store.saveSession(sampleRecord('s1'))
    expect(saved.version).toBe(1)

    const loaded = await store.loadSession('s1')
    expect(loaded.snapshot.messages).toEqual(saved.snapshot.messages)
    expect(loaded.version).toBe(1)
    expect(loaded.createdAt).toBeDefined()
    expect(loaded.updatedAt).toBeDefined()

    const second = await store.saveSession(loaded)
    expect(second.version).toBe(2)
    expect(second.createdAt).toBe(loaded.createdAt)

    let caught: unknown
    try {
      await store.saveSession(loaded) // stale: still version 1
    } catch (error) {
      caught = error
    }
    expect(AgentError.is(caught, 'session_version_mismatch')).toBe(true)
    expect((caught as SessionPersistenceError).expectedVersion).toBe(2)

    const forced = await store.saveSession({ ...second, version: 0 })
    expect(forced.version).toBe(3)
  })

  it('persists across store instances', async () => {
    const root = await makeTempDir('cube-file-store-')
    await new FileSessionStore(root).saveSession(sampleRecord('persist-me'))
    const other = new FileSessionStore(root)
    expect(await other.listSessions()).toEqual(['persist-me'])
    const loaded = await other.loadSession('persist-me')
    expect(loaded.snapshot.messages[0]?.content).toBe('hello')
  })

  it('deletes sessions and reports missing ones', async () => {
    const root = await makeTempDir('cube-file-store-')
    const store = new FileSessionStore(root)
    await store.saveSession(sampleRecord('gone'))
    await store.deleteSession('gone')
    await expect(store.loadSession('gone')).rejects.toSatisfy((error: unknown) =>
      AgentError.is(error, 'session_not_found'),
    )
    await expect(store.deleteSession('gone')).rejects.toSatisfy((error: unknown) =>
      AgentError.is(error, 'session_not_found'),
    )
    await expect(store.loadSession('never-existed')).rejects.toSatisfy((error: unknown) =>
      AgentError.is(error, 'session_not_found'),
    )
  })

  it('lists no sessions for a missing root directory', async () => {
    const root = await makeTempDir('cube-file-store-')
    const store = new FileSessionStore(join(root, 'does-not-exist'))
    expect(await store.listSessions()).toEqual([])
  })

  it('rejects corrupt session files with session_invalid_record', async () => {
    const root = await makeTempDir('cube-file-store-')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, `${encodeURIComponent('bad')}.json`), '{oops', 'utf8')
    const store = new FileSessionStore(root)
    await expect(store.loadSession('bad')).rejects.toSatisfy((error: unknown) =>
      AgentError.is(error, 'session_invalid_record'),
    )
  })

  it('appends session events with assigned ids and monotonic sequences', async () => {
    const root = await makeTempDir('cube-file-store-')
    const store = new FileSessionStore(root)

    const first = await store.appendSessionEvent({ sessionId: 'sess', type: 'run.started', runId: 'r1' })
    expect(first.sequence).toBe(1)
    expect(first.id).toBe('sess:1')
    expect(typeof first.timestamp).toBe('string')

    const second = await store.appendSessionEvent({ sessionId: 'sess', type: 'run.completed' })
    expect(second.sequence).toBe(2)

    const third = await store.appendSessionEvent({ sessionId: 'sess', type: 'snapshot.saved', sequence: 3 })
    expect(third.sequence).toBe(3)

    await expect(
      store.appendSessionEvent({ sessionId: 'sess', type: 'run.failed', sequence: 9 }),
    ).rejects.toSatisfy((error: unknown) => AgentError.is(error, 'session_event_conflict'))

    await expect(
      store.appendSessionEvent({ sessionId: 'sess', type: 'run.failed', id: 'sess:1' }),
    ).rejects.toSatisfy((error: unknown) => AgentError.is(error, 'session_event_conflict'))

    const events = await store.listSessionEvents('sess')
    expect(events.map(event => event.sequence)).toEqual([1, 2, 3])
    expect(await store.listSessionEvents('other')).toEqual([])
  })

  it('keeps events and records together without cross-clobbering', async () => {
    const root = await makeTempDir('cube-file-store-')
    const store = new FileSessionStore(root)

    await store.appendSessionEvent({ sessionId: 'both', type: 'run.started' })
    // A session with only events is not listed and not loadable.
    expect(await store.listSessions()).toEqual([])
    await expect(store.loadSession('both')).rejects.toSatisfy((error: unknown) =>
      AgentError.is(error, 'session_not_found'),
    )

    await store.saveSession(sampleRecord('both'))
    expect(await store.listSessions()).toEqual(['both'])
    expect((await store.listSessionEvents('both')).length).toBe(1)

    await store.appendSessionEvent({ sessionId: 'both', type: 'snapshot.saved' })
    const loaded = await store.loadSession('both')
    expect(loaded.snapshot.messages.length).toBe(2)
    expect((await store.listSessionEvents('both')).length).toBe(2)
  })

  it('requires a session id', async () => {
    const root = await makeTempDir('cube-file-store-')
    const store = new FileSessionStore(root)
    await expect(store.loadSession('   ')).rejects.toSatisfy((error: unknown) =>
      AgentError.is(error, 'session_invalid_record'),
    )
  })
})

describe('loadInstructionFiles', () => {
  it('reads files once in order and trims their content', async () => {
    const dir = await makeTempDir('cube-instructions-')
    await writeFile(join(dir, 'a.md'), '  Be terse.\n', 'utf8')
    await writeFile(join(dir, 'b.md'), '\nAlways cite sources.\n\n', 'utf8')
    const texts = await loadInstructionFiles([join(dir, 'a.md'), join(dir, 'b.md')])
    expect(texts).toEqual(['Be terse.', 'Always cite sources.'])
  })

  it('returns an empty list for no paths', async () => {
    expect(await loadInstructionFiles([])).toEqual([])
  })

  it('fails with a config error for unreadable files', async () => {
    const dir = await makeTempDir('cube-instructions-')
    await expect(loadInstructionFiles([join(dir, 'missing.md')])).rejects.toSatisfy((error: unknown) =>
      AgentError.is(error, 'config'),
    )
  })
})

describe('loadSkills', () => {
  it('loads <dir>/*/SKILL.md via parseSkillMarkdown with the directory as fallback name', async () => {
    const dir = await makeTempDir('cube-skills-')
    await mkdir(join(dir, 'alpha'), { recursive: true })
    await writeFile(
      join(dir, 'alpha', 'SKILL.md'),
      ['---', 'name: renamed-alpha', 'description: Deploy helper', 'triggers: deploy, release', '---', '', 'Deploy carefully.'].join('\n'),
      'utf8',
    )
    await mkdir(join(dir, 'beta'), { recursive: true })
    await writeFile(join(dir, 'beta', 'SKILL.md'), 'Just the body.\n', 'utf8')
    await mkdir(join(dir, 'empty-dir'), { recursive: true })
    await writeFile(join(dir, 'notes.txt'), 'not a skill', 'utf8')

    const skills = await loadSkills(dir)
    expect(skills.map(skill => skill.name)).toEqual(['beta', 'renamed-alpha'])

    const beta = skills[0]!
    expect(beta.instructions).toBe('Just the body.')
    expect(beta.description).toBeUndefined()

    const alpha = skills[1]!
    expect(alpha.description).toBe('Deploy helper')
    expect(alpha.triggerPhrases).toEqual(['deploy', 'release'])
    expect(alpha.instructions).toBe('Deploy carefully.')
  })

  it('fails with a config error for a missing directory', async () => {
    const dir = await makeTempDir('cube-skills-')
    await expect(loadSkills(join(dir, 'nope'))).rejects.toSatisfy((error: unknown) =>
      AgentError.is(error, 'config'),
    )
  })
})
