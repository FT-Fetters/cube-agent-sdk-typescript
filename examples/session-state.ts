/**
 * Session state end to end: snapshot, persist with optimistic versioning,
 * append lifecycle events, fork a what-if branch, restore into a fresh agent,
 * export wire JSON for the Go SDK, and use the file-backed store.
 *
 * Runs entirely offline against a scripted model — no API keys required.
 *
 *   node --experimental-strip-types examples/session-state.ts
 */

import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  Agent,
  AgentError,
  MemorySessionStore,
  SessionPersistenceError,
  createScriptedModel,
  createSessionRecord,
  snapshotFromJSON,
  snapshotToJSON,
} from '@cubence/cube-agent-sdk'
import { FileSessionStore } from '@cubence/cube-agent-sdk/node'

// A deterministic model so this example needs no provider or API key.
// Each agent.run() consumes one scripted step, in order.
const model = createScriptedModel([
  { response: { message: { content: 'The deploy finished at 14:02 UTC.' } } },
  { response: { message: { content: 'Rollback is safe; no schema migrations shipped.' } } },
  { response: { message: { content: '(fork) A canary-only rollback would also work.' } } },
])

const agent = new Agent({ model, systemPrompt: 'You are a concise release assistant.' })

await agent.run('When did the deploy finish?')
await agent.run('Is a rollback safe?')
console.log('history after two runs:', agent.messages().length, 'messages')

// --- Snapshot and persist with optimistic versioning --------------------

const store = new MemorySessionStore()

const record = createSessionRecord('release-review', agent.snapshot())
record.metadata = { tenant: 'acme' }
const saved = await store.saveSession(record)
console.log('first save   -> version', saved.version)

// Update flow: load the latest record, replace the snapshot, save again.
const latest = await store.loadSession('release-review')
latest.snapshot = agent.snapshot()
const resaved = await store.saveSession(latest)
console.log('second save  -> version', resaved.version)

// A stale save (carrying the old version) is rejected with a typed error.
try {
  await store.saveSession(saved)
} catch (err) {
  if (!AgentError.is(err, 'session_version_mismatch')) throw err
  const details = err instanceof SessionPersistenceError ? err : undefined
  console.log('stale save   -> rejected, stored version is', details?.expectedVersion)
}

// --- Append-only event log ----------------------------------------------

await store.appendSessionEvent({
  sessionId: 'release-review',
  type: 'run.completed',
  runId: 'run-1',
  metadata: { agent_id: agent.id },
})
await store.appendSessionEvent({ sessionId: 'release-review', type: 'snapshot.saved' })
const events = await store.listSessionEvents('release-review')
console.log('event log    ->', events.map(event => `${event.id} (${event.type})`).join(', '))

// --- Fork: an isolated what-if branch ------------------------------------

// The branch copies the context and shares the model, so it consumes the
// next scripted step. Histories are isolated after the fork.
const branch = agent.fork('what-if')
await branch.run('What about a canary-only rollback?')
console.log('after fork   -> original:', agent.messages().length, 'messages | branch:', branch.messages().length, 'messages')

// --- Restore into a fresh agent ------------------------------------------

const revived = new Agent({ model: createScriptedModel([]) })
revived.restore((await store.loadSession('release-review')).snapshot)
console.log('restored     ->', revived.messages().length, 'messages')

// --- Wire formats: v2 written, v1 exported for the Go SDK ----------------

const v2Wire = snapshotToJSON(agent.snapshot())
const goWire = snapshotToJSON(agent.snapshot(), { target: 1 })
console.log('v2 wire      ->', v2Wire.slice(0, 60), '…')
console.log('Go v1 wire   ->', goWire.slice(0, 60), '…')

// Reading accepts both shapes and upgrades to schema version 2 in memory.
const reread = snapshotFromJSON(goWire)
console.log('re-read v1   -> schemaVersion', reread.schemaVersion, 'with', reread.messages.length, 'messages')

// --- FileSessionStore (Node-only entry) -----------------------------------

const dir = await mkdtemp(join(tmpdir(), 'cube-sessions-'))
try {
  const fileStore = new FileSessionStore(dir)
  await fileStore.saveSession(createSessionRecord('release-review', agent.snapshot()))
  const files = await readdir(dir)
  console.log('file store   -> sessions:', await fileStore.listSessions(), '| files:', files)
} finally {
  await rm(dir, { recursive: true, force: true })
}

// --- Reset clears the context, keeps the configuration --------------------

agent.reset()
console.log('after reset  ->', agent.messages().length, 'messages')
