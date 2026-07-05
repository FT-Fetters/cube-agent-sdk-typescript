/**
 * Skills: reusable instruction bundles attached to an agent.
 *
 * A skill activates persistently (`agent.activateSkill`), explicitly for one
 * run (`RunOptions.skills`), inline via input markers (`+name`, `+skill:name`,
 * `@skill:name`), or implicitly when the input matches its trigger phrases or
 * custom matcher. Active skills are injected into the system prompt and passed
 * structurally on `ModelRequest.activeSkills`.
 */

import { AgentError } from './errors.js'

/** A reusable instruction bundle that can be explicitly or implicitly activated. */
export interface Skill {
  name: string
  description?: string
  instructions: string
  /** Case-insensitive substrings of the input that implicitly activate the skill. */
  triggerPhrases?: string[]
  /** Custom implicit activation, tried before trigger phrases; when it returns false, trigger phrases are still consulted. */
  match?: (input: string) => boolean
}

/** Characters trimmed off both ends of a whitespace-separated marker token. */
const MARKER_TRIM_PATTERN = /^[ \t\r\n.,;:!?()[\]{}]+|[ \t\r\n.,;:!?()[\]{}]+$/g

/** Returns a defensive copy of a skill; `match` is carried by reference. */
export function cloneSkill(skill: Skill): Skill {
  return {
    name: skill.name,
    instructions: skill.instructions,
    ...(skill.description !== undefined ? { description: skill.description } : {}),
    ...(skill.triggerPhrases !== undefined ? { triggerPhrases: [...skill.triggerPhrases] } : {}),
    ...(skill.match !== undefined ? { match: skill.match } : {}),
  }
}

/** Extracts the skill name from one inline marker token, if it is one. */
function markerSkillName(token: string): string | undefined {
  const trimmed = token.replace(MARKER_TRIM_PATTERN, '')
  if (trimmed.startsWith('+skill:')) return trimmed.slice('+skill:'.length)
  if (trimmed.startsWith('@skill:')) return trimmed.slice('@skill:'.length)
  if (trimmed.startsWith('+') && trimmed.length > 1) return trimmed.slice(1)
  return undefined
}

/**
 * Finds inline markers naming registered skills and strips those tokens from
 * the input. Unknown markers are ignored and left in place.
 */
function extractInlineMarkers(
  input: string,
  registered: Map<string, Skill>,
): { markerNames: string[]; cleanedInput: string } {
  const markerNames: string[] = []
  const kept: string[] = []
  let removed = false
  let pendingWhitespace = ''
  for (const piece of input.split(/(\s+)/)) {
    if (piece === '') continue
    if (/^\s/.test(piece)) {
      pendingWhitespace = piece
      continue
    }
    const name = markerSkillName(piece)
    if (name !== undefined && name !== '' && registered.has(name)) {
      markerNames.push(name)
      removed = true
      pendingWhitespace = ''
      continue
    }
    kept.push(pendingWhitespace, piece)
    pendingWhitespace = ''
  }
  if (!removed) return { markerNames, cleanedInput: input }
  return { markerNames, cleanedInput: kept.join('').trim() }
}

/** Reports whether the skill implicitly activates for the input. */
function skillMatches(skill: Skill, input: string): boolean {
  if (skill.match !== undefined && skill.match(input)) return true
  const lowerInput = input.toLowerCase()
  for (const phrase of skill.triggerPhrases ?? []) {
    const trigger = phrase.trim().toLowerCase()
    if (trigger !== '' && lowerInput.includes(trigger)) return true
  }
  return false
}

/**
 * Resolves the active skills for one run, deduped by first occurrence:
 * persistent activations in registration order, then explicit run skill names
 * (an unknown name throws `AgentError('config', 'config')` and fails the run),
 * then inline markers (registered markers are stripped from the input; unknown
 * markers are silently left in place), then implicit matches in registration
 * order against the marker-stripped input.
 */
export function resolveActiveSkills(
  input: string,
  registered: Skill[],
  persistentActive: Set<string>,
  runSkills: string[],
): { skills: Skill[]; cleanedInput: string } {
  const byName = new Map<string, Skill>()
  const registrationOrder: string[] = []
  for (const skill of registered) {
    if (!byName.has(skill.name)) registrationOrder.push(skill.name)
    byName.set(skill.name, skill)
  }

  const resolvedNames: string[] = []
  const seen = new Set<string>()
  const add = (name: string): void => {
    if (name === '' || seen.has(name)) return
    seen.add(name)
    resolvedNames.push(name)
  }

  for (const name of registrationOrder) {
    if (persistentActive.has(name)) add(name)
  }

  for (const rawName of runSkills) {
    const name = rawName.trim()
    if (name === '') continue
    if (!byName.has(name)) {
      throw new AgentError('config', 'config', `unknown skill "${name}"`, { operation: 'resolve_skills' })
    }
    add(name)
  }

  const { markerNames, cleanedInput } = extractInlineMarkers(input, byName)
  for (const name of markerNames) add(name)

  for (const name of registrationOrder) {
    if (seen.has(name)) continue
    const skill = byName.get(name)
    if (skill !== undefined && skillMatches(skill, cleanedInput)) add(name)
  }

  const skills: Skill[] = []
  for (const name of resolvedNames) {
    const skill = byName.get(name)
    if (skill !== undefined) skills.push(cloneSkill(skill))
  }
  return { skills, cleanedInput }
}

/**
 * Renders the `Active skills:` system prompt section for the given skills.
 * Returns an empty string when no skills are active.
 */
export function skillPromptSection(skills: Skill[]): string {
  if (skills.length === 0) return ''
  let section = 'Active skills:'
  for (const skill of skills) {
    section += `\n\n## ${skill.name}`
    if (skill.description !== undefined && skill.description !== '') section += `\n${skill.description}`
    if (skill.instructions !== '') section += `\n${skill.instructions}`
  }
  return section
}

function trimQuotes(value: string): string {
  let trimmed = value.trim()
  if (trimmed.startsWith('[')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith(']')) trimmed = trimmed.slice(0, -1)
  return trimmed.replace(/^["']+|["']+$/g, '')
}

function splitMetadataList(...values: Array<string | undefined>): string[] {
  const result: string[] = []
  for (const value of values) {
    if (value === undefined) continue
    for (const part of value.split(',')) {
      const cleaned = trimQuotes(part).trim()
      if (cleaned !== '') result.push(cleaned)
    }
  }
  return result
}

function parseFrontmatter(content: string): { metadata: Map<string, string>; body: string } {
  const metadata = new Map<string, string>()
  const trimmed = content.startsWith('\ufeff') ? content.slice(1) : content
  if (!trimmed.startsWith('---')) return { metadata, body: trimmed }
  const lines = trimmed.split('\n')
  if ((lines[0] ?? '').trim() !== '---') return { metadata, body: trimmed }

  let currentListKey = ''
  for (let i = 1; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim()
    if (line === '---') return { metadata, body: lines.slice(i + 1).join('\n') }
    if (line === '') continue
    if (line.startsWith('- ') && currentListKey !== '') {
      const item = trimQuotes(line.slice(2).trim())
      const existing = metadata.get(currentListKey)
      metadata.set(currentListKey, existing === undefined || existing === '' ? item : `${existing},${item}`)
      continue
    }
    const colonIndex = line.indexOf(':')
    if (colonIndex === -1) {
      currentListKey = ''
      continue
    }
    const key = line.slice(0, colonIndex).trim().toLowerCase()
    const value = line.slice(colonIndex + 1).trim()
    if (value === '') {
      currentListKey = key
      continue
    }
    currentListKey = ''
    metadata.set(key, trimQuotes(value))
  }
  return { metadata, body: trimmed }
}

/**
 * Parses a SKILL.md document: optional YAML-ish frontmatter (`name:`,
 * `description:`, `triggers:` as a comma list or `- item` list; `trigger_phrases:`
 * accepted as an alias) followed by the instruction body. Frontmatter `name`
 * overrides the provided fallback (typically the containing directory name).
 */
export function parseSkillMarkdown(name: string, markdown: string): Skill {
  const { metadata, body } = parseFrontmatter(markdown)
  const metaName = metadata.get('name')
  const description = metadata.get('description')
  const triggerPhrases = splitMetadataList(metadata.get('triggers'), metadata.get('trigger_phrases'))
  return {
    name: metaName !== undefined && metaName !== '' ? metaName : name,
    instructions: body.trim(),
    ...(description !== undefined && description !== '' ? { description } : {}),
    ...(triggerPhrases.length > 0 ? { triggerPhrases } : {}),
  }
}
