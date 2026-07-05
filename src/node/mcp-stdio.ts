/**
 * Node-only stdio MCP transport: spawns an MCP server subprocess and speaks
 * newline-delimited JSON-RPC 2.0 over its stdin/stdout, mirroring the Go
 * SDK's stdio client behavior (pending-request map by id, process-exit
 * failure propagation, SIGTERM-then-SIGKILL shutdown).
 *
 * Error messages never include MCP env values or tool arguments; only the
 * server label (config name or command) and exit codes/signals appear.
 */

import { spawn } from 'node:child_process'

import { AgentError } from '../errors.js'
import { MCPClient } from '../mcp/client.js'
import { startMCPClient as startFetchMCPClient } from '../mcp/http.js'
import type { MCPServerConfig, MCPTransport } from '../mcp/types.js'

/** Grace period between SIGTERM and SIGKILL during {@link MCPTransport.close}. */
const SIGKILL_DELAY_MS = 2000

interface PendingRequest {
  resolve: (response: object) => void
  reject: (error: unknown) => void
}

/**
 * Spawns `config.command` with `config.args` and `{...process.env, ...config.env}`
 * and returns a transport that writes one JSON-RPC payload per line to stdin
 * and matches newline-delimited stdout responses to requests by id. Process
 * exit rejects every pending request with code `mcp_process_exited`;
 * `close()` sends SIGTERM and escalates to SIGKILL after two seconds.
 */
export function createStdioTransport(config: MCPServerConfig): MCPTransport {
  if (config.transport !== 'stdio') {
    throw new AgentError(
      'config',
      'config',
      `mcp server ${config.name} uses transport ${config.transport}; the stdio transport requires transport "stdio"`,
    )
  }
  const command = config.command?.trim() ?? ''
  if (command === '') {
    throw new AgentError('config', 'config', 'mcp stdio command is required')
  }
  const trimmedName = config.name.trim()
  const label = trimmedName !== '' ? trimmedName : command

  const child = spawn(command, config.args ?? [], {
    env: { ...process.env, ...config.env },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const stdin = child.stdin
  const stdout = child.stdout
  if (stdin === null || stdout === null) {
    child.kill('SIGKILL')
    throw new AgentError('mcp', 'mcp_transport', `mcp server ${label} did not expose stdio pipes`)
  }

  const pending = new Map<string, PendingRequest>()
  let fatal: AgentError | undefined
  let exited = false
  let closed = false
  let closing: Promise<void> | undefined
  let buffer = ''

  const exitPromise = new Promise<void>(resolve => {
    child.once('close', () => resolve())
    child.once('error', () => resolve())
  })

  const fail = (error: AgentError): void => {
    if (fatal === undefined) fatal = error
    const waiters = [...pending.values()]
    pending.clear()
    for (const waiter of waiters) waiter.reject(error)
  }

  const processExitedError = (detail?: string): AgentError =>
    new AgentError('mcp', 'mcp_process_exited', `mcp server ${label} process exited${detail !== undefined ? ` ${detail}` : ''}`)

  const handleLine = (rawLine: string): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.trim() === '') return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      fail(new AgentError('mcp', 'mcp_transport', `mcp server ${label} wrote a line that is not valid JSON`, { cause: error }))
      return
    }
    if (typeof parsed !== 'object' || parsed === null) return
    const id = (parsed as { id?: unknown }).id
    // Lines without an id are server-initiated notifications; ignore them.
    if (typeof id !== 'number' && typeof id !== 'string') return
    const waiter = pending.get(String(id))
    if (waiter !== undefined) {
      pending.delete(String(id))
      waiter.resolve(parsed)
    }
  }

  stdout.setEncoding('utf8')
  stdout.on('data', (chunk: string) => {
    if (fatal !== undefined) return
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      handleLine(line)
      if (fatal !== undefined) return
      newline = buffer.indexOf('\n')
    }
  })

  stdin.on('error', () => {
    // Write failures surface through the write callback; this handler only
    // keeps a stray EPIPE from crashing the host process.
  })

  child.once('error', (error: Error) => {
    exited = true
    fail(new AgentError('mcp', 'mcp_process_exited', `mcp server ${label} failed to start or crashed`, { cause: error }))
  })

  child.once('close', (code, signal) => {
    exited = true
    // Flush a final response line the server may have written without a
    // trailing newline before failing whatever is still pending.
    if (fatal === undefined && buffer.trim() !== '') handleLine(buffer)
    buffer = ''
    const detail = signal !== null ? `after signal ${signal}` : code !== null ? `with code ${code}` : undefined
    fail(processExitedError(detail))
  })

  const write = (line: string): Promise<void> =>
    new Promise((resolve, reject) => {
      stdin.write(line, error => {
        if (error === undefined || error === null) {
          resolve()
          return
        }
        reject(
          fatal ??
            (exited
              ? processExitedError()
              : new AgentError('mcp', 'mcp_transport', `mcp write to server ${label} failed`, { cause: error })),
        )
      })
    })

  const waitForExit = (timeoutMs: number): Promise<boolean> => {
    if (exited) return Promise.resolve(true)
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), timeoutMs)
      void exitPromise.then(() => {
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  return {
    async send(payload: object): Promise<object> {
      if (closed) {
        throw new AgentError('mcp', 'mcp_transport', `mcp stdio transport for ${label} is closed`)
      }
      if (fatal !== undefined) throw fatal
      const id = (payload as { id?: unknown }).id
      const line = `${JSON.stringify(payload)}\n`
      if (typeof id !== 'number' && typeof id !== 'string') {
        await write(line)
        return {}
      }
      const key = String(id)
      return new Promise<object>((resolve, reject) => {
        pending.set(key, { resolve, reject })
        void write(line).catch((error: unknown) => {
          if (pending.delete(key)) reject(error)
        })
      })
    },

    async close(): Promise<void> {
      if (closing !== undefined) return closing
      closing = (async () => {
        closed = true
        if (exited) return
        try {
          stdin.end()
        } catch {
          // The pipe may already be gone; SIGTERM below still applies.
        }
        child.kill('SIGTERM')
        const exitedInTime = await waitForExit(SIGKILL_DELAY_MS)
        if (!exitedInTime) {
          child.kill('SIGKILL')
          await exitPromise
        }
      })()
      return closing
    },
  }
}

/** Launches a stdio MCP server subprocess and completes the initialize handshake. */
export async function startMCPStdioClient(config: MCPServerConfig): Promise<MCPClient> {
  return MCPClient.connect(config, createStdioTransport(config))
}

/**
 * Node-aware MCP client starter supporting all three transports. The core
 * (`@cubence/cube-agent-sdk`) `startMCPClient` handles http/sse only; this
 * one additionally dispatches stdio configs to {@link startMCPStdioClient}.
 */
export async function startMCPClient(config: MCPServerConfig): Promise<MCPClient> {
  if (config.transport === 'stdio') return startMCPStdioClient(config)
  return startFetchMCPClient(config)
}
