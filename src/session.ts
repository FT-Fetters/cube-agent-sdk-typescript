/**
 * Session snapshots, durable records, and append-only event logs.
 *
 * Wire format stays compatible with the Go SDK: the JSON envelope uses
 * snake_case keys (`schema_version`, `messages`). Schema version 2 (current)
 * carries camelCase message keys; version 1 is the Go SDK's PascalCase
 * message shape (`Role`, `Content`, `ToolCallID`, ...). Readers accept both
 * and upgrade to version 2 in memory; writers always emit version 2.
 *
 * Persistence errors are {@link SessionPersistenceError} values with safe
 * context only — never message content, tool arguments, or metadata values.
 */

import type { Message, Role, ToolCall } from './types.js'
import { SessionPersistenceError } from './errors.js'

/** Schema version written by this SDK for snapshots, records, and events. */
export const CURRENT_SESSION_SCHEMA_VERSION = 2

/** Last schema version whose wire shape used Go-marshaled PascalCase message keys. */
const GO_WIRE_SCHEMA_VERSION = 1

const MIGRATION_HINT =
  'load this record with a newer SDK or migrate it to the current session schema before restoring'
const STALE_SAVE_HINT = 'reload the latest session record before saving a new version'

const SESSION_ROLES: ReadonlySet<string> = new Set(['system', 'user', 'assistant', 'tool'])

/** A persistable, point-in-time copy of an agent's conversation context. */
export interface SessionSnapshot {
  schemaVersion: number
  messages: Message[]
}

/**
 * The durable unit saved by a {@link SessionStore}. Contains conversation
 * state and safe application metadata, not credentials or runtime config.
 */
export interface SessionRecord {
  id: string
  schemaVersion: number
  /** Optimistic concurrency version; bumped by {@link SessionStore.saveSession}. */
  version: number
  snapshot: SessionSnapshot
  metadata?: Record<string, string>
  /** ISO 8601 timestamp. */
  createdAt?: string
  /** ISO 8601 timestamp. */
  updatedAt?: string
  migrationHint?: string
}

/** Durable session persistence without binding the SDK to a database. */
export interface SessionStore {
  /**
   * Persists a deep copy of `record`, bumping `version`. Saving a record
   * whose non-zero `version` differs from the stored version throws
   * {@link SessionPersistenceError} with code "session_version_mismatch".
   */
  saveSession(record: SessionRecord): Promise<SessionRecord>
  loadSession(id: string): Promise<SessionRecord>
  deleteSession(id: string): Promise<void>
  listSessions(): Promise<string[]>
}

/** Append-only lifecycle record types for a session event log. */
export type SessionEventType = 'run.started' | 'run.completed' | 'run.failed' | 'snapshot.saved'

/**
 * A safe append-only event log record. Metadata should contain only
 * caller-approved labels, IDs, hashes, and routing data.
 */
export interface SessionEvent {
  /** Assigned as `<sessionId>:<sequence>` when omitted. */
  id?: string
  sessionId: string
  type: SessionEventType
  runId?: string
  /** Monotonic per-session sequence; assigned on append when omitted or 0. */
  sequence?: number
  metadata?: Record<string, string>
  /** ISO 8601 timestamp; assigned on append when omitted. */
  timestamp?: string
}

/** An append-only event stream for session lifecycle records. */
export interface SessionEventLog {
  /**
   * Appends `event`, assigning `id`, `sequence`, and `timestamp` when
   * omitted. An explicit sequence that is not the next sequence throws
   * {@link SessionPersistenceError} with code "session_event_conflict".
   */
  appendSessionEvent(event: SessionEvent): Promise<SessionEvent>
  listSessionEvents(sessionId: string): Promise<SessionEvent[]>
}

/** Builds a snapshot of the current schema version from a deep copy of `messages`. */
export function createSessionSnapshot(messages: Message[]): SessionSnapshot {
  return { schemaVersion: CURRENT_SESSION_SCHEMA_VERSION, messages: structuredClone(messages) }
}

/**
 * Checks whether `value` is a restorable snapshot and returns a normalized
 * deep copy upgraded to the current schema version. Unknown roles throw
 * "session_invalid_record"; versions newer than the current schema throw
 * "session_version_mismatch" with a migration hint.
 */
export function validateSessionSnapshot(value: unknown): SessionSnapshot {
  return normalizeSnapshot('validate', undefined, value)
}

/**
 * Serializes a snapshot to the wire format (omit-empty). Defaults to the
 * current version 2 (camelCase message keys); pass `target: 1` to emit the
 * Go SDK's version-1 shape (PascalCase message keys) so the snapshot can be
 * restored by the Go SDK, which only accepts schema version 1.
 */
export function snapshotToJSON(snapshot: SessionSnapshot, options: { target?: 1 | 2 } = {}): string {
  const validated = normalizeSnapshot('save', undefined, snapshot)
  const target = options.target ?? CURRENT_SESSION_SCHEMA_VERSION
  const envelope: Record<string, unknown> = { schema_version: target }
  if (validated.messages.length > 0) {
    envelope['messages'] = validated.messages.map(target === 1 ? messageToGoV1Wire : messageToWire)
  }
  return JSON.stringify(envelope)
}

/**
 * Parses a snapshot from wire JSON. Accepts version 2 (camelCase message
 * keys), version 1 (Go PascalCase message keys), and version 0/missing
 * (treated as version 1), upgrading the result to version 2 in memory.
 */
export function snapshotFromJSON(json: string): SessionSnapshot {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch (cause) {
    throw new SessionPersistenceError(
      'session_invalid_record',
      'session restore: snapshot JSON is malformed',
      {},
      { operation: 'restore', cause },
    )
  }
  if (!isPlainObject(parsed)) {
    throw invalidRecordError('restore', undefined, 'snapshot must be a JSON object')
  }
  const wireVersion = checkSchemaVersion('restore', undefined, parsed['schema_version'], GO_WIRE_SCHEMA_VERSION)
  const entries = messageEntries('restore', undefined, parsed['messages'])
  const messages = normalizeWireMessages('restore', undefined, wireVersion, entries)
  return { schemaVersion: CURRENT_SESSION_SCHEMA_VERSION, messages }
}

/** Wraps a snapshot with durable storage metadata at record version 1. */
export function createSessionRecord(id: string, snapshot: SessionSnapshot): SessionRecord {
  const now = new Date().toISOString()
  return {
    id: id.trim(),
    schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
    version: 1,
    snapshot: {
      schemaVersion: snapshot.schemaVersion || CURRENT_SESSION_SCHEMA_VERSION,
      messages: structuredClone(snapshot.messages),
    },
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Checks schema metadata, IDs, and the nested snapshot, returning a
 * normalized deep copy upgraded to the current schema version. Accepts both
 * the camelCase in-memory shape and a parsed Go-marshaled record (snake_case
 * record keys with a version-1 PascalCase-message snapshot).
 */
export function validateSessionRecord(value: unknown): SessionRecord {
  return normalizeRecord('validate', value)
}

/**
 * Concurrency-safe in-memory {@link SessionStore} and {@link SessionEventLog}.
 * Intended for tests, examples, and as a reference for database-backed
 * adapters. Deep-copies every record and event on the way in and out.
 */
export class MemorySessionStore implements SessionStore, SessionEventLog {
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly events = new Map<string, SessionEvent[]>()

  async saveSession(record: SessionRecord): Promise<SessionRecord> {
    const normalized = normalizeRecord('save', record)
    const now = new Date().toISOString()
    const existing = this.sessions.get(normalized.id)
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
    this.sessions.set(normalized.id, structuredClone(normalized))
    return normalized
  }

  async loadSession(id: string): Promise<SessionRecord> {
    const key = requireSessionId('load', id)
    const record = this.sessions.get(key)
    if (record === undefined) {
      throw new SessionPersistenceError(
        'session_not_found',
        `session load session_id=${key}: session not found`,
        { sessionId: key },
        { operation: 'load' },
      )
    }
    return structuredClone(record)
  }

  async deleteSession(id: string): Promise<void> {
    const key = requireSessionId('delete', id)
    if (!this.sessions.delete(key)) {
      throw new SessionPersistenceError(
        'session_not_found',
        `session delete session_id=${key}: session not found`,
        { sessionId: key },
        { operation: 'delete' },
      )
    }
    this.events.delete(key)
  }

  async listSessions(): Promise<string[]> {
    return [...this.sessions.keys()]
  }

  async appendSessionEvent(event: SessionEvent): Promise<SessionEvent> {
    const normalized = normalizeEvent('append_event', event)
    const list = this.events.get(normalized.sessionId) ?? []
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
    list.push(structuredClone(normalized))
    this.events.set(normalized.sessionId, list)
    return normalized
  }

  async listSessionEvents(sessionId: string): Promise<SessionEvent[]> {
    const key = requireSessionId('list_events', sessionId)
    const list = this.events.get(key)
    return list === undefined ? [] : structuredClone(list)
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireSessionId(operation: string, id: string): string {
  const trimmed = typeof id === 'string' ? id.trim() : ''
  if (trimmed === '') throw invalidRecordError(operation, undefined, 'session ID is required')
  return trimmed
}

function invalidRecordError(
  operation: string,
  sessionId: string | undefined,
  reason: string,
): SessionPersistenceError {
  const label = sessionId !== undefined && sessionId !== '' ? ` session_id=${sessionId}` : ''
  return new SessionPersistenceError(
    'session_invalid_record',
    `session ${operation}${label}: ${reason}`,
    { ...(sessionId !== undefined && sessionId !== '' ? { sessionId } : {}) },
    { operation },
  )
}

/**
 * Validates a schema version. Missing/zero versions normalize to
 * `zeroDefault`; versions newer than the current schema throw
 * "session_version_mismatch" with a migration hint.
 */
function checkSchemaVersion(
  operation: string,
  sessionId: string | undefined,
  raw: unknown,
  zeroDefault: number,
): number {
  if (raw === undefined || raw === null) return zeroDefault
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw invalidRecordError(operation, sessionId, 'schema version must be a non-negative integer')
  }
  if (raw === 0) return zeroDefault
  if (raw > CURRENT_SESSION_SCHEMA_VERSION) {
    const label = sessionId !== undefined && sessionId !== '' ? ` session_id=${sessionId}` : ''
    throw new SessionPersistenceError(
      'session_version_mismatch',
      `session ${operation}${label}: schema version ${raw} is newer than supported version ${CURRENT_SESSION_SCHEMA_VERSION}`,
      {
        schemaVersion: raw,
        migrationHint: MIGRATION_HINT,
        ...(sessionId !== undefined && sessionId !== '' ? { sessionId } : {}),
      },
      { operation },
    )
  }
  return raw
}

function messageEntries(operation: string, sessionId: string | undefined, raw: unknown): unknown[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw invalidRecordError(operation, sessionId, 'messages must be an array')
  return raw
}

function normalizeSnapshot(operation: string, sessionId: string | undefined, value: unknown): SessionSnapshot {
  if (!isPlainObject(value)) throw invalidRecordError(operation, sessionId, 'snapshot must be an object')
  // In-memory snapshots carry the camelCase `schemaVersion` key; snapshots
  // parsed from wire JSON (for example a record saved by the Go SDK) carry
  // the snake_case `schema_version` envelope key instead, where version 1
  // (and 0, per v1 semantics) means Go-marshaled PascalCase message keys.
  const camelVersion = value['schemaVersion']
  let wireVersion = CURRENT_SESSION_SCHEMA_VERSION
  if (camelVersion === undefined || camelVersion === null) {
    const snakeVersion = value['schema_version']
    if (snakeVersion !== undefined && snakeVersion !== null) {
      wireVersion = checkSchemaVersion(operation, sessionId, snakeVersion, GO_WIRE_SCHEMA_VERSION)
    }
  } else {
    checkSchemaVersion(operation, sessionId, camelVersion, CURRENT_SESSION_SCHEMA_VERSION)
  }
  const entries = messageEntries(operation, sessionId, value['messages'])
  const messages = normalizeWireMessages(operation, sessionId, wireVersion, entries)
  return { schemaVersion: CURRENT_SESSION_SCHEMA_VERSION, messages }
}

/** Normalizes wire message entries, mapping Go v1 PascalCase keys when needed. */
function normalizeWireMessages(
  operation: string,
  sessionId: string | undefined,
  wireVersion: number,
  entries: unknown[],
): Message[] {
  const source = wireVersion === GO_WIRE_SCHEMA_VERSION ? entries.map(messageFromGoWire) : entries
  return source.map((entry, index) => normalizeMessage(operation, sessionId, entry, index))
}

function normalizeMessage(
  operation: string,
  sessionId: string | undefined,
  value: unknown,
  index: number,
): Message {
  if (!isPlainObject(value)) throw invalidRecordError(operation, sessionId, `message ${index} is not an object`)
  const role = value['role']
  if (typeof role !== 'string' || !SESSION_ROLES.has(role)) {
    throw invalidRecordError(operation, sessionId, `message ${index} has invalid role`)
  }
  const content = value['content'] ?? ''
  if (typeof content !== 'string') {
    throw invalidRecordError(operation, sessionId, `message ${index} content must be a string`)
  }
  const message: Message = { role: role as Role, content }
  const name = optionalString(operation, sessionId, value['name'], `message ${index} name`)
  if (name !== undefined) message.name = name
  const toolCallId = optionalString(operation, sessionId, value['toolCallId'], `message ${index} toolCallId`)
  if (toolCallId !== undefined) message.toolCallId = toolCallId
  const toolCalls = value['toolCalls']
  if (toolCalls !== undefined && toolCalls !== null) {
    if (!Array.isArray(toolCalls)) {
      throw invalidRecordError(operation, sessionId, `message ${index} toolCalls must be an array`)
    }
    if (toolCalls.length > 0) {
      message.toolCalls = toolCalls.map((entry, callIndex) =>
        normalizeToolCall(operation, sessionId, entry, index, callIndex),
      )
    }
  }
  const metadata = value['metadata']
  if (metadata !== undefined && metadata !== null) {
    if (!isPlainObject(metadata)) {
      throw invalidRecordError(operation, sessionId, `message ${index} metadata must be an object`)
    }
    if (Object.keys(metadata).length > 0) message.metadata = structuredClone(metadata)
  }
  return message
}

function normalizeToolCall(
  operation: string,
  sessionId: string | undefined,
  value: unknown,
  messageIndex: number,
  callIndex: number,
): ToolCall {
  const path = `message ${messageIndex} tool call ${callIndex}`
  if (!isPlainObject(value)) throw invalidRecordError(operation, sessionId, `${path} is not an object`)
  const id = value['id']
  const name = value['name']
  if (typeof id !== 'string' || typeof name !== 'string') {
    throw invalidRecordError(operation, sessionId, `${path} must have string id and name`)
  }
  const args = value['arguments']
  if (args !== undefined && args !== null && !isPlainObject(args)) {
    throw invalidRecordError(operation, sessionId, `${path} arguments must be an object`)
  }
  return { id, name, arguments: args === undefined || args === null ? {} : structuredClone(args) }
}

function optionalString(
  operation: string,
  sessionId: string | undefined,
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw invalidRecordError(operation, sessionId, `${field} must be a string`)
  return value
}

/** Maps one Go-marshaled (v1) wire message onto the camelCase key shape. */
function messageFromGoWire(value: unknown): unknown {
  if (!isPlainObject(value)) return value
  const mapped: Record<string, unknown> = {
    role: value['Role'],
    content: value['Content'],
    name: value['Name'],
    toolCallId: value['ToolCallID'],
    metadata: value['Metadata'],
  }
  const toolCalls = value['ToolCalls']
  mapped['toolCalls'] = Array.isArray(toolCalls)
    ? toolCalls.map(entry =>
        isPlainObject(entry)
          ? { id: entry['ID'], name: entry['Name'], arguments: entry['Arguments'] }
          : entry,
      )
    : toolCalls
  return mapped
}

function messageToWire(message: Message): Record<string, unknown> {
  const wire: Record<string, unknown> = { role: message.role }
  if (message.content !== '') wire['content'] = message.content
  if (message.name !== undefined && message.name !== '') wire['name'] = message.name
  if (message.toolCallId !== undefined && message.toolCallId !== '') wire['toolCallId'] = message.toolCallId
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    wire['toolCalls'] = message.toolCalls.map(call => ({
      id: call.id,
      name: call.name,
      arguments: call.arguments,
    }))
  }
  if (message.metadata !== undefined && Object.keys(message.metadata).length > 0) {
    wire['metadata'] = message.metadata
  }
  return wire
}

function messageToGoV1Wire(message: Message): Record<string, unknown> {
  const wire: Record<string, unknown> = { Role: message.role, Content: message.content }
  if (message.name !== undefined && message.name !== '') wire['Name'] = message.name
  if (message.toolCallId !== undefined && message.toolCallId !== '') wire['ToolCallID'] = message.toolCallId
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    wire['ToolCalls'] = message.toolCalls.map(call => ({
      ID: call.id,
      Name: call.name,
      Arguments: call.arguments,
    }))
  }
  if (message.metadata !== undefined && Object.keys(message.metadata).length > 0) {
    wire['Metadata'] = message.metadata
  }
  return wire
}

function normalizeRecord(operation: string, value: unknown): SessionRecord {
  if (!isPlainObject(value)) throw invalidRecordError(operation, undefined, 'record must be an object')
  const rawId = value['id']
  const id = typeof rawId === 'string' ? rawId.trim() : ''
  if (id === '') throw invalidRecordError(operation, undefined, 'session ID is required')
  // Records written by the Go SDK use snake_case keys (`schema_version`,
  // `created_at`, ...); the camelCase key wins when both are present.
  checkSchemaVersion(operation, id, value['schemaVersion'] ?? value['schema_version'], CURRENT_SESSION_SCHEMA_VERSION)
  const rawVersion = value['version']
  let version = 0
  if (rawVersion !== undefined && rawVersion !== null) {
    if (typeof rawVersion !== 'number' || !Number.isInteger(rawVersion) || rawVersion < 0) {
      throw invalidRecordError(operation, id, 'record version must be a non-negative integer')
    }
    version = rawVersion
  }
  const snapshot = normalizeSnapshot(operation, id, value['snapshot'] ?? {})
  const metadata = normalizeStringMap(operation, id, value['metadata'], 'metadata')
  const createdAt = optionalString(operation, id, value['createdAt'] ?? value['created_at'], 'createdAt')
  const updatedAt = optionalString(operation, id, value['updatedAt'] ?? value['updated_at'], 'updatedAt')
  const migrationHint = optionalString(
    operation,
    id,
    value['migrationHint'] ?? value['migration_hint'],
    'migrationHint',
  )
  return {
    id,
    schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
    version,
    snapshot,
    ...(metadata !== undefined ? { metadata } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(migrationHint !== undefined ? { migrationHint } : {}),
  }
}

function normalizeStringMap(
  operation: string,
  sessionId: string | undefined,
  value: unknown,
  field: string,
): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined
  if (!isPlainObject(value)) {
    throw invalidRecordError(operation, sessionId, `${field} must be an object of string values`)
  }
  const cloned: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      throw invalidRecordError(operation, sessionId, `${field} values must be strings`)
    }
    cloned[key] = entry
  }
  return cloned
}

function normalizeEvent(operation: string, event: SessionEvent): SessionEvent {
  if (!isPlainObject(event)) throw invalidRecordError(operation, undefined, 'event must be an object')
  const raw = event as Record<string, unknown>
  const rawSessionId = raw['sessionId']
  const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : ''
  if (sessionId === '') throw invalidRecordError(operation, undefined, 'session ID is required')
  const rawType = raw['type']
  const type = typeof rawType === 'string' ? rawType.trim() : ''
  if (type === '') throw invalidRecordError(operation, sessionId, 'event type is required')
  const normalized: SessionEvent = { sessionId, type: type as SessionEventType }
  const id = optionalString(operation, sessionId, raw['id'], 'event ID')
  if (id !== undefined && id.trim() !== '') normalized.id = id.trim()
  const runId = optionalString(operation, sessionId, raw['runId'], 'run ID')
  if (runId !== undefined) normalized.runId = runId
  const sequence = raw['sequence']
  if (sequence !== undefined && sequence !== null) {
    if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 0) {
      throw invalidRecordError(operation, sessionId, 'event sequence must be a non-negative integer')
    }
    if (sequence !== 0) normalized.sequence = sequence
  }
  const metadata = normalizeStringMap(operation, sessionId, raw['metadata'], 'metadata')
  if (metadata !== undefined) normalized.metadata = metadata
  const timestamp = optionalString(operation, sessionId, raw['timestamp'], 'timestamp')
  if (timestamp !== undefined) normalized.timestamp = timestamp
  return normalized
}
