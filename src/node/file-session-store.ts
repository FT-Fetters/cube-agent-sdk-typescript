/**
 * File-backed {@link SessionStore} and {@link SessionEventLog}: one JSON file
 * per session under a root directory, named `<root>/<encodeURIComponent(id)>.json`
 * and shaped `{record, events}`. Writes are atomic (temp file + rename) and
 * mutations are serialized per store, so a crash never leaves a torn file.
 *
 * Semantics match {@link MemorySessionStore}: `saveSession` bumps `version`
 * with optimistic concurrency, event appends assign ids and monotonic
 * sequences, and errors are {@link SessionPersistenceError} values carrying
 * safe context only.
 */

import { mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { AgentError, SessionPersistenceError } from '../errors.js'
import {
  validateSessionRecord,
  type SessionEvent,
  type SessionEventLog,
  type SessionEventType,
  type SessionRecord,
  type SessionStore,
} from '../session.js'

const STALE_SAVE_HINT = 'reload the latest session record before saving a new version'

/** On-disk shape of one session file. */
interface SessionFilePayload {
  record?: SessionRecord
  events: SessionEvent[]
}

/**
 * Durable session persistence on the local filesystem. The root directory is
 * created on first write; a missing root reads as an empty store.
 */
export class FileSessionStore implements SessionStore, SessionEventLog {
  private readonly root: string
  /** Serializes read-modify-write cycles so concurrent mutations cannot interleave. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(rootDir: string) {
    const trimmed = typeof rootDir === 'string' ? rootDir.trim() : ''
    if (trimmed === '') {
      throw new AgentError('config', 'config', 'session store root directory is required')
    }
    this.root = trimmed
  }

  async saveSession(record: SessionRecord): Promise<SessionRecord> {
    return this.withLock(async () => {
      const normalized = validateSessionRecord(record)
      const now = new Date().toISOString()
      const file = await this.readSessionFile('save', normalized.id)
      const existing = file?.record
      if (existing !== undefined) {
        if (normalized.version !== 0 && normalized.version !== existing.version) {
          throw new SessionPersistenceError(
            'session_version_mismatch',
            `session save session_id=${normalized.id}: version ${normalized.version} does not match stored version ${existing.version}`,
            { sessionId: normalized.id, expectedVersion: existing.version, migrationHint: STALE_SAVE_HINT },
            { operation: 'save' },
          )
        }
        normalized.version = existing.version + 1
        if (existing.createdAt !== undefined) normalized.createdAt = existing.createdAt
      } else if (normalized.version === 0) {
        normalized.version = 1
      }
      if (normalized.createdAt === undefined) normalized.createdAt = now
      normalized.updatedAt = now
      await this.writeSessionFile('save', normalized.id, {
        record: structuredClone(normalized),
        events: file?.events ?? [],
      })
      return normalized
    })
  }

  async loadSession(id: string): Promise<SessionRecord> {
    const key = requireSessionId('load', id)
    const file = await this.readSessionFile('load', key)
    if (file?.record === undefined) throw notFoundError('load', key)
    return file.record
  }

  async deleteSession(id: string): Promise<void> {
    const key = requireSessionId('delete', id)
    await this.withLock(async () => {
      const file = await this.readSessionFile('delete', key)
      if (file?.record === undefined) throw notFoundError('delete', key)
      try {
        await unlink(this.pathFor(key))
      } catch (error) {
        if (isErrnoCode(error, 'ENOENT')) throw notFoundError('delete', key)
        throw ioError('delete', key, error)
      }
    })
  }

  async listSessions(): Promise<string[]> {
    let entries
    try {
      entries = await readdir(this.root, { withFileTypes: true })
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return []
      throw ioError('list', undefined, error)
    }
    const ids: string[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      let id: string
      try {
        id = decodeURIComponent(entry.name.slice(0, -'.json'.length))
      } catch {
        continue // Not a session file this store wrote.
      }
      try {
        const file = await this.readSessionFile('list', id)
        if (file?.record !== undefined) ids.push(id)
      } catch {
        continue // Skip unreadable entries when listing; loads still report them.
      }
    }
    return ids
  }

  async appendSessionEvent(event: SessionEvent): Promise<SessionEvent> {
    return this.withLock(async () => {
      const normalized = normalizeEvent('append_event', event)
      const file = await this.readSessionFile('append_event', normalized.sessionId)
      const list = file?.events ?? []
      const nextSequence = list.length + 1
      if (normalized.sequence === undefined) {
        normalized.sequence = nextSequence
      } else if (normalized.sequence !== nextSequence) {
        throw new SessionPersistenceError(
          'session_event_conflict',
          `session append_event session_id=${normalized.sessionId}: sequence ${normalized.sequence} conflicts with expected sequence ${nextSequence}`,
          { sessionId: normalized.sessionId },
          { operation: 'append_event' },
        )
      }
      if (normalized.id === undefined) normalized.id = `${normalized.sessionId}:${normalized.sequence}`
      if (list.some(existing => existing.id === normalized.id)) {
        throw new SessionPersistenceError(
          'session_event_conflict',
          `session append_event session_id=${normalized.sessionId}: event ID already exists`,
          { sessionId: normalized.sessionId },
          { operation: 'append_event' },
        )
      }
      if (normalized.timestamp === undefined) normalized.timestamp = new Date().toISOString()
      await this.writeSessionFile('append_event', normalized.sessionId, {
        ...(file?.record !== undefined ? { record: file.record } : {}),
        events: [...list, structuredClone(normalized)],
      })
      return normalized
    })
  }

  async listSessionEvents(sessionId: string): Promise<SessionEvent[]> {
    const key = requireSessionId('list_events', sessionId)
    const file = await this.readSessionFile('list_events', key)
    return file?.events ?? []
  }

  private pathFor(id: string): string {
    return join(this.root, `${encodeURIComponent(id)}.json`)
  }

  private async withLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async readSessionFile(operation: string, id: string): Promise<SessionFilePayload | undefined> {
    let text: string
    try {
      text = await readFile(this.pathFor(id), 'utf8')
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return undefined
      throw ioError(operation, id, error)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (cause) {
      throw invalidFileError(operation, id, 'stored session file is malformed', cause)
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw invalidFileError(operation, id, 'stored session file must be a JSON object')
    }
    const shape = parsed as { record?: unknown; events?: unknown }
    const record =
      shape.record === undefined || shape.record === null ? undefined : validateSessionRecord(shape.record)
    const events = Array.isArray(shape.events) ? (structuredClone(shape.events) as SessionEvent[]) : []
    return { ...(record !== undefined ? { record } : {}), events }
  }

  private async writeSessionFile(operation: string, id: string, payload: SessionFilePayload): Promise<void> {
    const target = this.pathFor(id)
    const tmp = `${target}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`
    try {
      await mkdir(this.root, { recursive: true })
      await writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8')
      await rename(tmp, target)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw ioError(operation, id, error)
    }
  }
}

function requireSessionId(operation: string, id: string): string {
  const trimmed = typeof id === 'string' ? id.trim() : ''
  if (trimmed === '') {
    throw new SessionPersistenceError(
      'session_invalid_record',
      `session ${operation}: session ID is required`,
      {},
      { operation },
    )
  }
  return trimmed
}

function notFoundError(operation: string, id: string): SessionPersistenceError {
  return new SessionPersistenceError(
    'session_not_found',
    `session ${operation} session_id=${id}: session not found`,
    { sessionId: id },
    { operation },
  )
}

function invalidFileError(operation: string, id: string, reason: string, cause?: unknown): SessionPersistenceError {
  return new SessionPersistenceError(
    'session_invalid_record',
    `session ${operation} session_id=${id}: ${reason}`,
    { sessionId: id },
    { operation, ...(cause !== undefined ? { cause } : {}) },
  )
}

/** Filesystem failures beyond not-found; message carries the session id only, not paths. */
function ioError(operation: string, id: string | undefined, cause: unknown): AgentError {
  const label = id !== undefined ? ` session_id=${id}` : ''
  return new AgentError('session', 'unknown', `session ${operation}${label}: file operation failed`, {
    operation,
    cause,
  })
}

function isErrnoCode(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    codes.includes(String((error as { code?: unknown }).code))
  )
}

/** Mirrors MemorySessionStore's event normalization (session.ts keeps it private). */
function normalizeEvent(operation: string, event: SessionEvent): SessionEvent {
  if (typeof event !== 'object' || event === null) {
    throw new SessionPersistenceError('session_invalid_record', `session ${operation}: event must be an object`, {}, { operation })
  }
  const raw = event as unknown as Record<string, unknown>
  const sessionId = typeof raw['sessionId'] === 'string' ? (raw['sessionId'] as string).trim() : ''
  if (sessionId === '') {
    throw new SessionPersistenceError('session_invalid_record', `session ${operation}: session ID is required`, {}, { operation })
  }
  const type = typeof raw['type'] === 'string' ? (raw['type'] as string).trim() : ''
  if (type === '') throw invalidFileError(operation, sessionId, 'event type is required')
  const normalized: SessionEvent = { sessionId, type: type as SessionEventType }
  const id = optionalString(operation, sessionId, raw['id'], 'event ID')
  if (id !== undefined && id.trim() !== '') normalized.id = id.trim()
  const runId = optionalString(operation, sessionId, raw['runId'], 'run ID')
  if (runId !== undefined) normalized.runId = runId
  const sequence = raw['sequence']
  if (sequence !== undefined && sequence !== null) {
    if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 0) {
      throw invalidFileError(operation, sessionId, 'event sequence must be a non-negative integer')
    }
    if (sequence !== 0) normalized.sequence = sequence
  }
  const metadata = raw['metadata']
  if (metadata !== undefined && metadata !== null) {
    if (typeof metadata !== 'object' || Array.isArray(metadata)) {
      throw invalidFileError(operation, sessionId, 'metadata must be an object of string values')
    }
    const cloned: Record<string, string> = {}
    for (const [key, value] of Object.entries(metadata)) {
      if (typeof value !== 'string') {
        throw invalidFileError(operation, sessionId, 'metadata values must be strings')
      }
      cloned[key] = value
    }
    normalized.metadata = cloned
  }
  const timestamp = optionalString(operation, sessionId, raw['timestamp'], 'timestamp')
  if (timestamp !== undefined) normalized.timestamp = timestamp
  return normalized
}

function optionalString(
  operation: string,
  sessionId: string,
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw invalidFileError(operation, sessionId, `${field} must be a string`)
  return value
}
