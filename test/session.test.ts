import { describe, expect, it } from 'vitest'
import {
  CURRENT_SESSION_SCHEMA_VERSION,
  MemorySessionStore,
  createSessionRecord,
  createSessionSnapshot,
  snapshotFromJSON,
  snapshotToJSON,
  validateSessionRecord,
  validateSessionSnapshot,
} from '../src/session.js'
import type { SessionRecord, SessionSnapshot } from '../src/session.js'
import { AgentError, SessionPersistenceError } from '../src/errors.js'
import type { Message } from '../src/types.js'

function trap(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('expected function to throw')
}

const sampleMessages: Message[] = [
  { role: 'system', content: 'You are helpful.' },
  { role: 'user', content: 'add 2 and 3' },
  {
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'call-1', name: 'add', arguments: { a: 2, b: 3 } }],
    metadata: { anthropic_messages_content: [{ type: 'tool_use', id: 'call-1' }] },
  },
  { role: 'tool', content: '5', toolCallId: 'call-1' },
]

/** Shape captured from the Go SDK: json.Marshal(NewSessionSnapshot(...)). */
const goV1Payload = JSON.stringify({
  schema_version: 1,
  agent_id: 'agent-1',
  created_at: '2026-07-03T10:15:00Z',
  messages: [
    { Role: 'system', Content: 'You are helpful.', Name: '', ToolCallID: '', ToolCalls: null, Metadata: null },
    { Role: 'user', Content: 'add 2 and 3', Name: '', ToolCallID: '', ToolCalls: null, Metadata: null },
    {
      Role: 'assistant',
      Content: '',
      Name: '',
      ToolCallID: '',
      ToolCalls: [{ ID: 'call-1', Name: 'add', Arguments: { a: 2, b: 3 } }],
      Metadata: { anthropic_messages_content: [{ type: 'tool_use', id: 'call-1' }] },
    },
    { Role: 'tool', Content: '5', Name: '', ToolCallID: 'call-1', ToolCalls: null, Metadata: null },
  ],
})

/** Shape captured from the Go SDK: json.Marshal of a saved SessionRecord. */
const goV1RecordJSON = JSON.stringify({
  id: 'sess-go-1',
  schema_version: 1,
  version: 3,
  snapshot: JSON.parse(goV1Payload),
  metadata: { channel: 'support' },
  created_at: '2026-07-03T10:15:00Z',
  updated_at: '2026-07-03T10:16:40Z',
})

describe('createSessionSnapshot', () => {
  it('stamps the current schema version', () => {
    expect(CURRENT_SESSION_SCHEMA_VERSION).toBe(2)
    const snapshot = createSessionSnapshot(sampleMessages)
    expect(snapshot.schemaVersion).toBe(2)
    expect(snapshot.messages).toEqual(sampleMessages)
  })

  it('deep-copies the input messages', () => {
    const source: Message[] = [{ role: 'user', content: 'original', metadata: { key: 'value' } }]
    const snapshot = createSessionSnapshot(source)
    source[0]!.content = 'mutated'
    ;(source[0]!.metadata as Record<string, unknown>)['key'] = 'mutated'
    expect(snapshot.messages[0]!.content).toBe('original')
    expect(snapshot.messages[0]!.metadata).toEqual({ key: 'value' })
  })
})

describe('validateSessionSnapshot', () => {
  it('accepts a valid snapshot and returns an isolated copy', () => {
    const snapshot = createSessionSnapshot(sampleMessages)
    const validated = validateSessionSnapshot(snapshot)
    expect(validated.schemaVersion).toBe(2)
    expect(validated.messages).toEqual(sampleMessages)
    validated.messages[0]!.content = 'mutated'
    expect(snapshot.messages[0]!.content).toBe('You are helpful.')
  })

  it('accepts version 1 and missing/zero versions, upgrading in memory', () => {
    expect(validateSessionSnapshot({ schemaVersion: 1, messages: [] }).schemaVersion).toBe(2)
    expect(validateSessionSnapshot({ schemaVersion: 0, messages: [] }).schemaVersion).toBe(2)
    expect(validateSessionSnapshot({ messages: [] }).schemaVersion).toBe(2)
  })

  it('normalizes missing messages to an empty array', () => {
    expect(validateSessionSnapshot({ schemaVersion: 2 }).messages).toEqual([])
  })

  it('rejects unknown roles with the failing message index', () => {
    const error = trap(() =>
      validateSessionSnapshot({
        schemaVersion: 2,
        messages: [
          { role: 'user', content: 'fine' },
          { role: 'wizard', content: 'not fine' },
        ],
      }),
    )
    expect(error).toBeInstanceOf(SessionPersistenceError)
    expect(AgentError.is(error, 'session_invalid_record')).toBe(true)
    expect((error as Error).message).toContain('message 1')
    expect((error as Error).message).not.toContain('wizard')
    expect((error as Error).message).not.toContain('not fine')
  })

  it('rejects versions newer than the current schema with a migration hint', () => {
    const error = trap(() => validateSessionSnapshot({ schemaVersion: 3, messages: [] }))
    expect(AgentError.is(error, 'session_version_mismatch')).toBe(true)
    expect((error as SessionPersistenceError).schemaVersion).toBe(3)
    expect((error as SessionPersistenceError).migrationHint).toBeTruthy()
  })

  it('rejects negative and non-integer versions', () => {
    expect(AgentError.is(trap(() => validateSessionSnapshot({ schemaVersion: -1, messages: [] })), 'session_invalid_record')).toBe(true)
    expect(AgentError.is(trap(() => validateSessionSnapshot({ schemaVersion: 1.5, messages: [] })), 'session_invalid_record')).toBe(true)
  })

  it('rejects non-object values and non-array messages', () => {
    expect(AgentError.is(trap(() => validateSessionSnapshot(null)), 'session_invalid_record')).toBe(true)
    expect(AgentError.is(trap(() => validateSessionSnapshot('nope')), 'session_invalid_record')).toBe(true)
    expect(AgentError.is(trap(() => validateSessionSnapshot({ messages: 'nope' })), 'session_invalid_record')).toBe(true)
  })
})

describe('snapshotToJSON', () => {
  it('emits the v2 wire shape with a snake_case envelope and camelCase message keys', () => {
    const wire = JSON.parse(snapshotToJSON(createSessionSnapshot(sampleMessages))) as Record<string, unknown>
    expect(wire['schema_version']).toBe(2)
    const messages = wire['messages'] as Array<Record<string, unknown>>
    expect(messages).toHaveLength(4)
    expect(messages[0]).toStrictEqual({ role: 'system', content: 'You are helpful.' })
    expect(messages[2]).toStrictEqual({
      role: 'assistant',
      toolCalls: [{ id: 'call-1', name: 'add', arguments: { a: 2, b: 3 } }],
      metadata: { anthropic_messages_content: [{ type: 'tool_use', id: 'call-1' }] },
    })
    expect(messages[3]).toStrictEqual({ role: 'tool', content: '5', toolCallId: 'call-1' })
  })

  it('omits empty fields including an empty messages array', () => {
    expect(JSON.parse(snapshotToJSON(createSessionSnapshot([])))).toStrictEqual({ schema_version: 2 })
    const wire = JSON.parse(
      snapshotToJSON(createSessionSnapshot([{ role: 'user', content: 'hi', metadata: {} }])),
    ) as Record<string, unknown>
    expect((wire['messages'] as unknown[])[0]).toStrictEqual({ role: 'user', content: 'hi' })
  })

  it('validates before writing', () => {
    const invalid = { schemaVersion: 2, messages: [{ role: 'bogus', content: '' }] } as unknown as SessionSnapshot
    expect(AgentError.is(trap(() => snapshotToJSON(invalid)), 'session_invalid_record')).toBe(true)
  })
})

describe('snapshotFromJSON', () => {
  it('reads a Go v1 payload and upgrades it to v2 in memory', () => {
    const snapshot = snapshotFromJSON(goV1Payload)
    expect(snapshot.schemaVersion).toBe(2)
    expect(snapshot.messages).toHaveLength(4)
    expect(snapshot.messages[0]).toStrictEqual({ role: 'system', content: 'You are helpful.' })
    expect(snapshot.messages[1]).toStrictEqual({ role: 'user', content: 'add 2 and 3' })
    expect(snapshot.messages[2]).toStrictEqual({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call-1', name: 'add', arguments: { a: 2, b: 3 } }],
      metadata: { anthropic_messages_content: [{ type: 'tool_use', id: 'call-1' }] },
    })
    expect(snapshot.messages[3]).toStrictEqual({ role: 'tool', content: '5', toolCallId: 'call-1' })
  })

  it('treats a missing or zero schema_version as v1', () => {
    const noVersion = snapshotFromJSON(JSON.stringify({ messages: [{ Role: 'user', Content: 'hi' }] }))
    expect(noVersion.schemaVersion).toBe(2)
    expect(noVersion.messages[0]).toStrictEqual({ role: 'user', content: 'hi' })
    const zeroVersion = snapshotFromJSON(
      JSON.stringify({ schema_version: 0, messages: [{ Role: 'user', Content: 'hi' }] }),
    )
    expect(zeroVersion.messages[0]).toStrictEqual({ role: 'user', content: 'hi' })
  })

  it('round-trips a Go v1 payload through the v2 writer', () => {
    const upgraded = snapshotFromJSON(goV1Payload)
    const roundTripped = snapshotFromJSON(snapshotToJSON(upgraded))
    expect(roundTripped).toEqual(upgraded)
  })

  it('round-trips a v2 payload', () => {
    const snapshot = createSessionSnapshot(sampleMessages)
    expect(snapshotFromJSON(snapshotToJSON(snapshot)).messages).toEqual(snapshot.messages)
  })

  it('rejects payloads newer than the current schema with a migration hint', () => {
    const error = trap(() => snapshotFromJSON(JSON.stringify({ schema_version: 3, messages: [] })))
    expect(AgentError.is(error, 'session_version_mismatch')).toBe(true)
    expect((error as SessionPersistenceError).migrationHint).toBeTruthy()
  })

  it('rejects malformed JSON, non-object payloads, and invalid roles', () => {
    expect(AgentError.is(trap(() => snapshotFromJSON('{nope')), 'session_invalid_record')).toBe(true)
    expect(AgentError.is(trap(() => snapshotFromJSON('[1,2]')), 'session_invalid_record')).toBe(true)
    const badRole = JSON.stringify({ schema_version: 2, messages: [{ role: 'wizard', content: 'x' }] })
    const error = trap(() => snapshotFromJSON(badRole))
    expect(AgentError.is(error, 'session_invalid_record')).toBe(true)
    expect((error as Error).message).toContain('message 0')
  })
})

describe('createSessionRecord / validateSessionRecord', () => {
  it('wraps a snapshot with version 1 and timestamps', () => {
    const record = createSessionRecord('  session-1  ', createSessionSnapshot(sampleMessages))
    expect(record.id).toBe('session-1')
    expect(record.schemaVersion).toBe(2)
    expect(record.version).toBe(1)
    expect(record.snapshot.messages).toEqual(sampleMessages)
    expect(record.createdAt).toBeTruthy()
    expect(record.updatedAt).toBe(record.createdAt)
  })

  it('deep-copies the snapshot into the record', () => {
    const snapshot = createSessionSnapshot([{ role: 'user', content: 'original' }])
    const record = createSessionRecord('session-1', snapshot)
    snapshot.messages[0]!.content = 'mutated'
    expect(record.snapshot.messages[0]!.content).toBe('original')
  })

  it('validates ids, versions, metadata, and the nested snapshot', () => {
    expect(AgentError.is(trap(() => validateSessionRecord({})), 'session_invalid_record')).toBe(true)
    expect(AgentError.is(trap(() => validateSessionRecord({ id: '   ' })), 'session_invalid_record')).toBe(true)
    expect(
      AgentError.is(
        trap(() => validateSessionRecord({ id: 's1', schemaVersion: 3, snapshot: { messages: [] } })),
        'session_version_mismatch',
      ),
    ).toBe(true)
    expect(
      AgentError.is(
        trap(() => validateSessionRecord({ id: 's1', version: -2, snapshot: { messages: [] } })),
        'session_invalid_record',
      ),
    ).toBe(true)
    expect(
      AgentError.is(
        trap(() => validateSessionRecord({ id: 's1', snapshot: { messages: [] }, metadata: { n: 7 } })),
        'session_invalid_record',
      ),
    ).toBe(true)
    expect(
      AgentError.is(
        trap(() => validateSessionRecord({ id: 's1', snapshot: { messages: [{ role: 'bad', content: '' }] } })),
        'session_invalid_record',
      ),
    ).toBe(true)
  })

  it('upgrades a v1 record schema version in memory', () => {
    const validated = validateSessionRecord({
      id: 's1',
      schemaVersion: 1,
      version: 3,
      snapshot: { schemaVersion: 1, messages: [{ role: 'user', content: 'hi' }] },
      metadata: { channel: 'support' },
    })
    expect(validated.schemaVersion).toBe(2)
    expect(validated.snapshot.schemaVersion).toBe(2)
    expect(validated.version).toBe(3)
    expect(validated.metadata).toEqual({ channel: 'support' })
  })

  it('reads a verbatim Go-marshaled record and upgrades it in memory', () => {
    const validated = validateSessionRecord(JSON.parse(goV1RecordJSON))
    expect(validated.id).toBe('sess-go-1')
    expect(validated.schemaVersion).toBe(2)
    expect(validated.version).toBe(3)
    expect(validated.snapshot.schemaVersion).toBe(2)
    expect(validated.snapshot.messages).toEqual(sampleMessages)
    expect(validated.metadata).toEqual({ channel: 'support' })
    expect(validated.createdAt).toBe('2026-07-03T10:15:00Z')
    expect(validated.updatedAt).toBe('2026-07-03T10:16:40Z')
  })

  it('reads a Go record migration_hint', () => {
    const goRecord = JSON.parse(goV1RecordJSON) as Record<string, unknown>
    goRecord['migration_hint'] = 'reload with a newer SDK'
    expect(validateSessionRecord(goRecord).migrationHint).toBe('reload with a newer SDK')
  })

  it('round-trips a Go record through the TS write shape', () => {
    const upgraded = validateSessionRecord(JSON.parse(goV1RecordJSON))
    const reread = validateSessionRecord(JSON.parse(JSON.stringify(upgraded)))
    expect(reread).toEqual(upgraded)
  })

  it('rejects Go-wire snapshots with invalid roles without leaking content', () => {
    const goRecord = {
      id: 'sess-go-2',
      schema_version: 1,
      version: 1,
      snapshot: { schema_version: 1, messages: [{ Role: 'wizard', Content: 'secret spell' }] },
    }
    const error = trap(() => validateSessionRecord(goRecord))
    expect(AgentError.is(error, 'session_invalid_record')).toBe(true)
    expect((error as Error).message).toContain('message 0')
    expect((error as Error).message).not.toContain('wizard')
    expect((error as Error).message).not.toContain('secret spell')
  })

  it('rejects Go records whose schema version is newer than supported', () => {
    const error = trap(() =>
      validateSessionRecord({ id: 's1', schema_version: 3, version: 1, snapshot: { messages: [] } }),
    )
    expect(AgentError.is(error, 'session_version_mismatch')).toBe(true)
  })
})

describe('validateSessionSnapshot Go wire shape', () => {
  it('accepts a parsed Go v1 snapshot object', () => {
    const validated = validateSessionSnapshot(JSON.parse(goV1Payload))
    expect(validated.schemaVersion).toBe(2)
    expect(validated.messages).toEqual(sampleMessages)
  })

  it('treats a zero snake_case schema_version as the Go wire shape', () => {
    const validated = validateSessionSnapshot({
      schema_version: 0,
      messages: [{ Role: 'user', Content: 'hi' }],
    })
    expect(validated.messages).toEqual([{ role: 'user', content: 'hi' }])
  })

  it('reads camelCase messages when a snake_case envelope declares version 2', () => {
    const validated = validateSessionSnapshot({
      schema_version: 2,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(validated.messages).toEqual([{ role: 'user', content: 'hi' }])
  })
})

describe('MemorySessionStore sessions', () => {
  it('saves, loads, lists, and deletes records', async () => {
    const store = new MemorySessionStore()
    const saved = await store.saveSession(createSessionRecord('s1', createSessionSnapshot(sampleMessages)))
    expect(saved.version).toBe(1)
    await store.saveSession(createSessionRecord('s2', createSessionSnapshot([])))
    expect(await store.listSessions()).toEqual(['s1', 's2'])
    const loaded = await store.loadSession('s1')
    expect(loaded.snapshot.messages).toEqual(sampleMessages)
    await store.deleteSession('s1')
    expect(await store.listSessions()).toEqual(['s2'])
    await expect(store.loadSession('s1')).rejects.toMatchObject({ code: 'session_not_found' })
  })

  it('bumps version optimistically and rejects stale saves', async () => {
    const store = new MemorySessionStore()
    const first = await store.saveSession(createSessionRecord('s1', createSessionSnapshot([])))
    expect(first.version).toBe(1)
    const second = await store.saveSession(first)
    expect(second.version).toBe(2)
    await expect(store.saveSession(first)).rejects.toMatchObject({
      code: 'session_version_mismatch',
      expectedVersion: 2,
    })
    const forced = await store.saveSession({ ...second, version: 0 })
    expect(forced.version).toBe(3)
  })

  it('preserves createdAt across updates and refreshes updatedAt', async () => {
    const store = new MemorySessionStore()
    const first = await store.saveSession(createSessionRecord('s1', createSessionSnapshot([])))
    const second = await store.saveSession(first)
    expect(second.createdAt).toBe(first.createdAt)
    expect(second.updatedAt).toBeTruthy()
  })

  it('deep-copies on save and load', async () => {
    const store = new MemorySessionStore()
    const record = createSessionRecord('s1', createSessionSnapshot([{ role: 'user', content: 'original' }]))
    await store.saveSession(record)
    record.snapshot.messages[0]!.content = 'mutated input'
    const loaded = await store.loadSession('s1')
    expect(loaded.snapshot.messages[0]!.content).toBe('original')
    loaded.snapshot.messages[0]!.content = 'mutated output'
    expect((await store.loadSession('s1')).snapshot.messages[0]!.content).toBe('original')
  })

  it('rejects blank ids and missing sessions', async () => {
    const store = new MemorySessionStore()
    await expect(store.loadSession('   ')).rejects.toMatchObject({ code: 'session_invalid_record' })
    await expect(store.deleteSession('missing')).rejects.toMatchObject({ code: 'session_not_found' })
    await expect(
      store.saveSession(createSessionRecord('   ', createSessionSnapshot([]))),
    ).rejects.toMatchObject({ code: 'session_invalid_record' })
  })

  it('upgrades v1 records on save', async () => {
    const store = new MemorySessionStore()
    const record = createSessionRecord('s1', createSessionSnapshot([]))
    const saved = await store.saveSession({ ...record, schemaVersion: 1 })
    expect(saved.schemaVersion).toBe(2)
  })

  it('saves and reloads a Go-marshaled record as the upgraded TS shape', async () => {
    const store = new MemorySessionStore()
    await store.saveSession(JSON.parse(goV1RecordJSON) as SessionRecord)
    const loaded = await store.loadSession('sess-go-1')
    expect(loaded.schemaVersion).toBe(2)
    expect(loaded.version).toBe(3)
    expect(loaded.snapshot.messages).toEqual(sampleMessages)
    expect(loaded.createdAt).toBe('2026-07-03T10:15:00Z')
  })
})

describe('MemorySessionStore event log', () => {
  it('appends events with assigned ids, monotonic sequences, and timestamps', async () => {
    const store = new MemorySessionStore()
    const first = await store.appendSessionEvent({ sessionId: 's1', type: 'run.started', runId: 'run-1' })
    expect(first.sequence).toBe(1)
    expect(first.id).toBe('s1:1')
    expect(first.timestamp).toBeTruthy()
    const second = await store.appendSessionEvent({ sessionId: 's1', type: 'run.completed' })
    expect(second.sequence).toBe(2)
    expect(second.id).toBe('s1:2')
    const listed = await store.listSessionEvents('s1')
    expect(listed.map(event => event.type)).toEqual(['run.started', 'run.completed'])
    expect(listed[0]!.runId).toBe('run-1')
  })

  it('accepts an explicit next sequence and rejects conflicts', async () => {
    const store = new MemorySessionStore()
    await store.appendSessionEvent({ sessionId: 's1', type: 'run.started' })
    const explicit = await store.appendSessionEvent({ sessionId: 's1', type: 'snapshot.saved', sequence: 2 })
    expect(explicit.sequence).toBe(2)
    await expect(
      store.appendSessionEvent({ sessionId: 's1', type: 'run.completed', sequence: 2 }),
    ).rejects.toMatchObject({ code: 'session_event_conflict' })
    await expect(
      store.appendSessionEvent({ sessionId: 's1', type: 'run.completed', sequence: 9 }),
    ).rejects.toMatchObject({ code: 'session_event_conflict' })
  })

  it('rejects duplicate explicit event ids', async () => {
    const store = new MemorySessionStore()
    await store.appendSessionEvent({ sessionId: 's1', type: 'run.started', id: 'evt-1' })
    await expect(
      store.appendSessionEvent({ sessionId: 's1', type: 'run.completed', id: 'evt-1' }),
    ).rejects.toMatchObject({ code: 'session_event_conflict' })
  })

  it('keeps per-session sequences independent', async () => {
    const store = new MemorySessionStore()
    await store.appendSessionEvent({ sessionId: 's1', type: 'run.started' })
    const other = await store.appendSessionEvent({ sessionId: 's2', type: 'run.started' })
    expect(other.sequence).toBe(1)
  })

  it('deep-copies events in and out', async () => {
    const store = new MemorySessionStore()
    const metadata = { label: 'original' }
    await store.appendSessionEvent({ sessionId: 's1', type: 'run.started', metadata })
    metadata.label = 'mutated input'
    const listed = await store.listSessionEvents('s1')
    expect(listed[0]!.metadata).toEqual({ label: 'original' })
    listed[0]!.metadata!['label'] = 'mutated output'
    expect((await store.listSessionEvents('s1'))[0]!.metadata).toEqual({ label: 'original' })
  })

  it('validates event input and returns [] for unknown sessions', async () => {
    const store = new MemorySessionStore()
    await expect(
      store.appendSessionEvent({ sessionId: '  ', type: 'run.started' }),
    ).rejects.toMatchObject({ code: 'session_invalid_record' })
    await expect(
      store.appendSessionEvent({ sessionId: 's1', type: '' as 'run.started' }),
    ).rejects.toMatchObject({ code: 'session_invalid_record' })
    await expect(store.listSessionEvents(' ')).rejects.toMatchObject({ code: 'session_invalid_record' })
    expect(await store.listSessionEvents('unknown')).toEqual([])
  })

  it('deletes events with the session', async () => {
    const store = new MemorySessionStore()
    await store.saveSession(createSessionRecord('s1', createSessionSnapshot([])))
    await store.appendSessionEvent({ sessionId: 's1', type: 'snapshot.saved' })
    await store.deleteSession('s1')
    expect(await store.listSessionEvents('s1')).toEqual([])
    const restarted = await store.appendSessionEvent({ sessionId: 's1', type: 'run.started' })
    expect(restarted.sequence).toBe(1)
  })
})
