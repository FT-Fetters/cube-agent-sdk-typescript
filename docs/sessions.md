# Sessions

An agent owns one conversation timeline — the message history it replays to the model on every round. The session APIs manage that context and nothing else: snapshotting, restoring, forking, and resetting never touch the configured model, tools, approval policy, hooks, observer, skills, MCP servers, or compactor. Persistence is split into small interfaces (`SessionStore` for durable records, `SessionEventLog` for append-only lifecycle events) so you can back them with any database; the SDK ships a concurrency-safe in-memory implementation and, from the `/node` entry, a file-backed one. Everything in this guide comes from the core entry unless noted.

## The context surface on `Agent`

```ts
agent.messages()        // deep copy of the managed context
agent.appendMessage({ role: 'user', content: 'imported turn' }) // deep-copied in
agent.reset()           // clears the context; registries and policies are kept

const snapshot = agent.snapshot()   // point-in-time copy, JSON-safe
agent.restore(snapshot)             // validates, then replaces the context
const branch = agent.fork('what-if') // isolated sibling agent
```

- `snapshot()` returns a `SessionSnapshot` — `{ schemaVersion: 2, messages }` with the messages deep-copied. It contains **conversation state only**: no tools, no system prompt, no model config, no credentials.
- `restore(snapshot)` validates roles, schema version, and message shape, then replaces the context with a deep copy. Unknown roles throw `session_invalid_record`; a `schemaVersion` newer than the SDK supports throws `session_version_mismatch` with a `migrationHint`. Restore does not merge — the previous context is discarded.
- `fork(id?)` creates a sibling `Agent` with a deep-copied context and copied registries. The new agent shares the same model instance, tool objects, skills, approval policy, hooks, observer, token counter, and compactor; persistent skill activations are carried over. After the fork, the two histories are fully isolated — messages appended to one never appear in the other.
- `reset()` clears only the history. Use it to start a fresh conversation on a configured agent.

Because a snapshot excludes configuration, restoring into a *differently configured* agent is legal and common — e.g. restore yesterday's conversation into an agent with an upgraded system prompt or toolset.

Message `metadata` (provider-preserved state such as Anthropic thinking blocks or OpenAI Responses output items) is part of the snapshot and round-trips through stores and wire JSON. Keep it intact if you post-process snapshots — some providers need it to replay context correctly.

## Persisting sessions: `SessionRecord` and `SessionStore`

A `SessionRecord` is the durable unit a store saves — a snapshot plus safe bookkeeping:

```ts
interface SessionRecord {
  id: string
  schemaVersion: number              // record schema; currently 2
  version: number                    // optimistic concurrency version
  snapshot: SessionSnapshot
  metadata?: Record<string, string>  // safe application labels only
  createdAt?: string                 // ISO 8601, managed by the store
  updatedAt?: string                 // ISO 8601, managed by the store
  migrationHint?: string
}
```

`SessionStore` is deliberately small so any database can implement it:

```ts
interface SessionStore {
  saveSession(record: SessionRecord): Promise<SessionRecord>
  loadSession(id: string): Promise<SessionRecord>
  deleteSession(id: string): Promise<void>
  listSessions(): Promise<string[]>
}
```

Typical save/load cycle with the in-memory store:

```ts
import { Agent, MemorySessionStore, createSessionRecord } from '@cubence/cube-agent-sdk'

const store = new MemorySessionStore()

const record = createSessionRecord('session-123', agent.snapshot())
record.metadata = { tenant: 'acme' }
const saved = await store.saveSession(record)   // version 1

const loaded = await store.loadSession('session-123')
const next = new Agent({ model })
next.restore(loaded.snapshot)
```

`createSessionRecord(id, snapshot)` trims the id, deep-copies the snapshot, stamps `createdAt`/`updatedAt`, and starts `version` at 1.

### Optimistic versioning

`saveSession` enforces compare-and-swap semantics on `version`:

- Saving a record whose `version` equals the stored version succeeds and returns the record with `version` bumped to `stored + 1`.
- Saving with a stale version throws `SessionPersistenceError` with code `session_version_mismatch`; the error carries `sessionId`, `expectedVersion` (the currently stored version), and a `migrationHint` telling you to reload before saving.
- `version: 0` opts out of the check — last writer wins, and the store still bumps to `stored + 1` (or 1 for a new record).

```ts
import { AgentError } from '@cubence/cube-agent-sdk'

const latest = await store.loadSession('session-123')
latest.snapshot = agent.snapshot()
try {
  await store.saveSession(latest)
} catch (err) {
  if (AgentError.is(err, 'session_version_mismatch')) {
    // someone else saved first: reload, reconcile, retry
  } else throw err
}
```

Stores also manage timestamps: `createdAt` is preserved across updates and `updatedAt` is refreshed on every save. All records are deep-copied on the way in and out — mutating a returned record never changes stored state.

`MemorySessionStore` implements both `SessionStore` and `SessionEventLog`. It exists for tests, examples, and as the reference behavior for database-backed adapters; it holds everything in process memory and persists nothing.

## The event log: `SessionEventLog`

An append-only companion stream for session lifecycle records — the audit trail your application writes alongside snapshots:

```ts
interface SessionEventLog {
  appendSessionEvent(event: SessionEvent): Promise<SessionEvent>
  listSessionEvents(sessionId: string): Promise<SessionEvent[]>
}

type SessionEventType = 'run.started' | 'run.completed' | 'run.failed' | 'snapshot.saved'
```

```ts
await store.appendSessionEvent({
  sessionId: 'session-123',
  type: 'run.completed',
  runId: 'run-42',
  metadata: { agent_id: agent.id },
})
```

Append semantics:

- `sequence` is a monotonic per-session counter starting at 1, assigned when omitted (or 0). An explicit `sequence` must be exactly the next value; anything else throws `session_event_conflict`.
- `id` defaults to `<sessionId>:<sequence>`. An explicit `id` that already exists in the session's log also throws `session_event_conflict`.
- `timestamp` (ISO 8601) is assigned on append when omitted.
- `metadata` must be a string-to-string map — caller-approved labels, IDs, hashes, and routing data only.

`listSessionEvents` returns `[]` for a session with no events (it does not throw for unknown sessions). Events can be appended before any record is saved for that session id. `deleteSession` removes the session's events along with its record.

The SDK never writes session events itself — the log is an application-level contract. By design events carry no prompts, tool arguments, tool results, credentials, or raw telemetry; keep it that way in your own appends.

To assert on a session's event stream in tests, feed `listSessionEvents` output through `replaySessionEvents` and use `assertSessionEventOrder` — see [evals.md](evals.md).

## `FileSessionStore` (Node only)

A durable store on the local filesystem, from the `/node` entry:

```ts
import { FileSessionStore } from '@cubence/cube-agent-sdk/node'

const store = new FileSessionStore('/var/lib/myapp/sessions')
```

- One JSON file per session at `<root>/<encodeURIComponent(id)>.json`, shaped `{ record, events }` — human-readable and trivially backed up.
- Writes are atomic (temp file + rename), so a crash never leaves a torn file.
- Mutations are serialized per store instance, so concurrent saves and appends within one process cannot interleave.
- The root directory is created on the first write; a missing root reads as an empty store. A blank root throws an `AgentError` with category `config` at construction.
- `listSessions` skips files it cannot decode or validate (they are not sessions this store wrote); `loadSession` on a corrupted file still reports `session_invalid_record` so damage is not silently hidden.
- Filesystem failures beyond not-found surface as `AgentError` with category `session` and code `unknown`; messages carry the session id but never filesystem paths.

Semantics (version bumping, event sequencing, error codes) match `MemorySessionStore` exactly.

**Caveat:** serialization is per store *instance*. Two processes — or two `FileSessionStore` instances — pointed at the same directory are not protected against each other beyond the atomic rename. For multi-process access, put a real database behind `SessionStore` instead.

## Implementing your own store

Match the reference semantics so callers can swap stores freely:

1. Deep-copy records and events in and out; never return live references.
2. On save: enforce the version check (`version` 0 bypasses), bump to `stored + 1`, preserve `createdAt`, refresh `updatedAt`.
3. Validate inputs — `validateSessionRecord(value)` from the core entry performs the full normalization (ids, versions, metadata string-map, nested snapshot) and upgrades v1 records in memory, so adapters rarely need their own validation code.
4. Throw `SessionPersistenceError` with the standard codes: `session_not_found`, `session_version_mismatch`, `session_invalid_record`, `session_event_conflict`.
5. For the event log: assign `id`/`sequence`/`timestamp` when omitted, enforce monotonic sequences and unique ids per session.

The test suite for `MemorySessionStore` (`test/session.test.ts`) doubles as a behavioral spec.

## Wire formats and Go interoperability

Snapshots serialize to a snake_case JSON envelope. Two schema versions exist on the wire:

- **Version 2 (current, written by this SDK):** `{"schema_version":2,"messages":[...]}` with camelCase message keys (`role`, `content`, `toolCallId`, `toolCalls: [{id, name, arguments}]`, `metadata`). Empty fields are omitted, including an empty `messages` array.
- **Version 1 (Go SDK):** the same envelope with Go-marshaled PascalCase message keys (`Role`, `Content`, `ToolCallID`, `ToolCalls: [{ID, Name, Arguments}]`, `Metadata`).

`snapshotToJSON`/`snapshotFromJSON` convert between snapshots and wire JSON:

```ts
import { snapshotFromJSON, snapshotToJSON } from '@cubence/cube-agent-sdk'

const wire = snapshotToJSON(agent.snapshot())            // version 2
const forGo = snapshotToJSON(agent.snapshot(), { target: 1 }) // Go-restorable v1

const restored = snapshotFromJSON(wire)                  // accepts v1 and v2
agent.restore(restored)
```

Reading rules:

- `snapshotFromJSON` accepts version 2, version 1, and a missing/zero `schema_version` (treated as version 1 — old Go payloads predate the field). The result is always upgraded to version 2 in memory.
- A `schema_version` newer than 2 throws `session_version_mismatch` with a `migrationHint` — load the payload with a newer SDK instead of guessing.
- The Go SDK only accepts schema version 1, so anything you hand back to Go must be exported with `{ target: 1 }`.

Records and stores follow the same rule: v1 records validate and upgrade in memory, and saves always write the current schema. Note the casing split: **wire JSON** uses `schema_version` (snake_case envelope) while **in-memory objects** (`SessionSnapshot`, `SessionRecord`) use `schemaVersion`. `CURRENT_SESSION_SCHEMA_VERSION` (currently `2`) is exported if you need to stamp or check versions yourself.

## Error handling

All persistence failures are `SessionPersistenceError` (a subclass of `AgentError`, category `session`) carrying safe context only — `sessionId`, `expectedVersion`, `schemaVersion`, `migrationHint` — never message content, tool arguments, or metadata values:

```ts
import { AgentError, SessionPersistenceError } from '@cubence/cube-agent-sdk'

try {
  await store.loadSession(id)
} catch (err) {
  if (AgentError.is(err, 'session_not_found')) { /* first visit: start fresh */ }
  if (err instanceof SessionPersistenceError) console.warn(err.code, err.sessionId, err.migrationHint)
}
```

Codes: `session_not_found`, `session_version_mismatch` (stale save or too-new schema), `session_invalid_record` (malformed input, bad roles, malformed stored files), `session_event_conflict` (sequence or id collision). Prefer `AgentError.is(err, code)` over `instanceof` when errors may have crossed process boundaries (e.g. Electron IPC).

## What applications own

The SDK gives you contracts and reference stores; production concerns stay with the application:

- **Encryption and access control.** Snapshots are user content — normal session messages routinely contain sensitive user and product data. Encrypt at rest and gate access exactly as you would any user data. `FileSessionStore` writes plaintext JSON.
- **Retention and deletion.** Nothing expires automatically. Own your retention policy and wire user-initiated deletion through `deleteSession` (which also drops the event log).
- **Backups and migrations.** Schema upgrades happen in memory on read, but persisted bytes stay at the version they were written with; rewriting stored records to a newer schema is an application-level migration.
- **Multi-process coordination.** Only a real database-backed store gives you cross-process consistency; the built-in stores protect a single process at most.
