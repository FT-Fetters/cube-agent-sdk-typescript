# Skills

A skill is a reusable instruction bundle registered on an agent and activated per run — persistently, explicitly, by an inline marker in the input, or implicitly when the input matches a trigger. Active skills are rendered into an `Active skills:` section of the system prompt for that run and also passed structurally to the model as `ModelRequest.activeSkills`, so custom model adapters can handle them natively. Skills never enter the conversation history: they shape each request's system prompt and nothing else.

## The Skill shape

```ts
import type { Skill } from '@cubence/cube-agent-sdk'

const review: Skill = {
  name: 'review',                                  // required, unique per agent
  description: 'Review code changes',              // optional, shown under the heading
  instructions: 'Inspect changes for bugs, regressions, and missing tests.',
  triggerPhrases: ['review', 'code review'],       // optional, case-insensitive substrings
  match: input => input.startsWith('please look'), // optional custom matcher
}
```

Register skills at construction:

```ts
import { Agent } from '@cubence/cube-agent-sdk'

const agent = new Agent({ model, skills: [review] })
```

Names are trimmed on registration; an empty name throws `AgentError('config', 'config')`. Registering two skills with the same name keeps the last one. Registration order matters: it is the tiebreak order for persistent and implicit activation (below).

## Activation paths

Four paths activate a registered skill for a run. They are resolved in a fixed order, deduplicated by first occurrence:

1. **Persistent** activations, in registration order.
2. **Explicit run skills** (`RunOptions.skills`), in the order given.
3. **Inline markers** found in the input, in input order.
4. **Implicit matches** (`match` / `triggerPhrases`), in registration order, tested against the marker-stripped input.

Each activated skill emits a `skill_activated` lifecycle event (carrying `skillName`) to the observer and hooks before the first model round.

### Persistent activation

```ts
agent.activateSkill('review')   // active for every future run
agent.deactivateSkill('review') // stop
agent.hasSkill('review')        // true if registered (not necessarily active)
agent.activeSkills()            // copies of the persistently activated skills
```

`activateSkill` throws `AgentError('config', 'config')` for an unknown name. Persistent activations survive `reset()` and are copied by `fork()`; they are **not** copied to subagents. `activeSkills()` returns defensive copies in registration order and reflects only persistent activations — run-scoped, inline-marker, and trigger-phrase activations never appear in it.

### Per-run activation

```ts
const reply = await agent.run('Summarize the diff.', { skills: ['review'] })
```

Names are trimmed and empty entries skipped. An **unknown name fails the run** with `AgentError('config', 'config')` before any model call. Note that the input has already been appended to the conversation context when skill resolution runs, so the user message remains in context after that failure — validate with `agent.hasSkill(name)` first if run skill names come from user input.

### Inline markers

Users (or callers) can activate skills directly in the input text. Three marker forms are recognized, checked per whitespace-separated token:

- `+name` (e.g. `+review`)
- `+skill:name`
- `@skill:name`

Surrounding punctuation is trimmed off both ends of a token before matching (`space tab CR LF . , ; : ! ? ( ) [ ] { }`), so `(+review)` and `+skill:review,` both work. A bare `+` is ignored. A plain `@name` (without `skill:`) is *not* a marker.

**Markers naming registered skills are stripped from the input** — the token disappears, and the cleaned text is what the model sees and what is stored in the conversation context:

```ts
// with a registered 'review' skill:
await agent.run('+review check the last commit')
// the model sees the user message: "check the last commit"
```

Markers naming unknown skills are ignored and **left in place** — the text passes through untouched. A marker for a skill that is already active (persistently or explicitly) is still stripped, without activating it twice.

### Implicit activation

When a skill was not activated by the paths above, the marker-stripped input is tested against it, in registration order:

- `match(input)` runs first, when defined. Returning `true` activates the skill.
- When `match` is undefined **or returns `false`**, `triggerPhrases` are still consulted (fall-through): each phrase is trimmed and lowercased, and activates the skill if it is a substring of the lowercased input. Empty phrases are ignored.

```ts
const skill: Skill = {
  name: 'incident',
  instructions: 'Follow the incident runbook.',
  match: input => /INC-\d+/.test(input), // precise matcher first
  triggerPhrases: ['incident', 'outage'], // fallback substrings
}
```

`match` receives the marker-stripped input and should be fast and never throw — an exception propagates and fails the run.

## Prompt assembly

For each model round, the system prompt is assembled from up to three kinds of sections, joined by blank lines:

1. The agent's `systemPrompt` (trimmed; omitted when empty).
2. One `Additional instructions:\n<text>` section per entry in `AgentOptions.instructions` (empty entries skipped).
3. The skill section, when any skills are active:

```
Active skills:

## review
Review code changes
Inspect changes for bugs, regressions, and missing tests.

## incident
Follow the incident runbook.
```

Each skill contributes a `## <name>` heading followed by its `description` line (when present) and its `instructions`, in activation order. The same skills are simultaneously passed on the request as `activeSkills: ActiveSkill[]` (`{ name, description?, instructions }`), so a model adapter can choose a provider-native representation instead of relying on the prompt text.

The rendering helpers are exported if you need them outside an agent: `resolveActiveSkills(input, registered, persistentActive, runSkills)` returns `{ skills, cleanedInput }`, and `skillPromptSection(skills)` renders the section (empty string for no skills).

## Loading skills from disk

`loadSkills` (Node-only, from the `/node` entry) loads a directory of skill folders in one call:

```
skills/
  review/
    SKILL.md
  incident/
    SKILL.md
```

```ts
import { Agent } from '@cubence/cube-agent-sdk'
import { loadSkills } from '@cubence/cube-agent-sdk/node'

const skills = await loadSkills('skills')
const agent = new Agent({ model, skills })
```

Behavior:

- Every immediate subdirectory (or symlink) of `dir` is checked for a `SKILL.md`; entries without one are silently skipped.
- The subdirectory name is the fallback skill name; frontmatter `name:` overrides it.
- Results are **sorted by skill name** for a deterministic registration order (which is also the implicit-activation order).
- A missing/unreadable `dir` or an unreadable `SKILL.md` fails with `AgentError('config', 'config')` naming the path.
- Files are read **once, at call time** — later edits are not observed. Call `loadSkills` again and build a new agent to pick up changes.

The sibling helper `loadInstructionFiles(paths)` reads plain instruction files the same way, for `AgentOptions.instructions`.

## SKILL.md format

A `SKILL.md` is optional YAML-style frontmatter followed by the instruction body:

```markdown
---
name: review
description: Review code changes
triggers: review, code review
---
Inspect changes for bugs, regressions, and missing tests.
Prefer small, verifiable observations over broad rewrites.
```

Frontmatter rules (parsed by `parseSkillMarkdown`, which is exported from the core entry for custom sources):

- Frontmatter must start with `---` on the first line (a BOM is tolerated) and end with a `---` line. Without a closing `---`, any keys that were parsed still apply, but the **whole document** — frontmatter lines included — becomes the instructions. Always close the fence.
- Keys are lowercased; recognized keys are `name`, `description`, and `triggers` (with `trigger_phrases` accepted as an alias — when both appear, `triggers` entries come first).
- Trigger lists can be a comma-separated line (`triggers: review, code review`) or a YAML list:

  ```markdown
  ---
  triggers:
    - review
    - code review
  ---
  ```

- Values are stripped of surrounding quotes and square brackets, so `triggers: ["review", "code review"]` also parses.
- The body (everything after the closing `---`) becomes `instructions`, trimmed. Empty `description`/trigger lists are omitted from the resulting `Skill`.

`match` functions cannot be expressed in SKILL.md; attach them in code after loading if needed.

## Caveats

- **Skills are per-request prompt state, not history.** Deactivating a skill has immediate effect on the next run; session snapshots contain no skill state. After `restore()`, re-register and re-activate skills yourself.
- **Marker stripping mutates the stored user message.** The cleaned input — not the raw input with markers — is what lands in the conversation context (a `run(message)` call never mutates *your* message object; the agent stores a deep copy).
- **Trigger phrases are substring matches.** Short phrases like `'review'` will fire on any input containing the word. Prefer distinctive phrases or a `match` function for precision.
- `resolveActiveSkills` returns cloned skills; mutating what an agent hands to the model does not affect the registry.
- Subagents inherit skill *registrations* only when asked (`inheritSkills: true` or a name list) and never inherit persistent activations — see [subagents](subagents.md).
