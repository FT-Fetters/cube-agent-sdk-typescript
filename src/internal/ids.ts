/**
 * Run and request correlation ID generation shared by the agent core.
 *
 * Default formats match the Go SDK: agents are `agent-<n>` (process-wide
 * counter), runs are `<agent-id>-run-<sequence>`, and requests are
 * `<agent-id>-request-<sequence>` with a per-agent sequence.
 */

import type { RequestIDContext, RequestIDGenerator } from '../observability/events.js'

let agentIdSequence = 0

/** Returns the next auto-assigned agent ID (`agent-<n>`, process-wide). */
export function nextDefaultAgentId(): string {
  agentIdSequence += 1
  return `agent-${agentIdSequence}`
}

/** Default run correlation ID: `<agent-id>-run-<sequence>`. */
export function defaultRunId(agentId: string, sequence: number): string {
  return `${agentId}-run-${sequence}`
}

/** Default request correlation ID: `<agent-id>-request-<sequence>`. */
export function defaultRequestId(agentId: string, sequence: number): string {
  return `${agentId}-request-${sequence}`
}

/**
 * Builds a request ID with the custom generator when one is installed.
 * Falls back to `fallbackId` when the generator throws or returns an
 * empty/whitespace ID. Generated IDs are not de-duplicated.
 */
export function generateRequestId(
  generator: RequestIDGenerator | undefined,
  context: RequestIDContext,
  fallbackId: string,
): string {
  if (generator === undefined) return fallbackId
  let id: string
  try {
    id = generator(context).trim()
  } catch {
    return fallbackId
  }
  return id === '' ? fallbackId : id
}
