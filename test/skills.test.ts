import { describe, expect, it } from 'vitest'

import { AgentError } from '../src/errors.js'
import { parseSkillMarkdown, resolveActiveSkills, skillPromptSection } from '../src/skills.js'
import type { Skill } from '../src/skills.js'

function skill(name: string, extra: Partial<Skill> = {}): Skill {
  return { name, instructions: `use ${name}`, ...extra }
}

function names(result: { skills: Skill[] }): string[] {
  return result.skills.map(s => s.name)
}

describe('resolveActiveSkills', () => {
  it('returns no skills and the untouched input when nothing activates', () => {
    const result = resolveActiveSkills('  hello world  ', [skill('writer')], new Set(), [])
    expect(result.skills).toEqual([])
    expect(result.cleanedInput).toBe('  hello world  ')
  })

  it('activates persistent skills in registration order regardless of set order', () => {
    const registered = [skill('alpha'), skill('beta'), skill('gamma')]
    const result = resolveActiveSkills('hi', registered, new Set(['gamma', 'alpha']), [])
    expect(names(result)).toEqual(['alpha', 'gamma'])
  })

  it('activates explicit run skills after persistent ones', () => {
    const registered = [skill('alpha'), skill('beta')]
    const result = resolveActiveSkills('hi', registered, new Set(['beta']), ['alpha'])
    expect(names(result)).toEqual(['beta', 'alpha'])
  })

  it('trims explicit run skill names and skips empty entries', () => {
    const result = resolveActiveSkills('hi', [skill('alpha')], new Set(), ['  alpha  ', '   '])
    expect(names(result)).toEqual(['alpha'])
  })

  it('throws AgentError(config) for an unknown explicit run skill', () => {
    let caught: unknown
    try {
      resolveActiveSkills('hi', [skill('alpha')], new Set(), ['nope'])
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AgentError)
    expect(AgentError.is(caught, 'config')).toBe(true)
    expect(AgentError.from(caught)?.category).toBe('config')
    expect((caught as Error).message).toContain('nope')
  })

  it('does not throw for unknown persistent names (they are simply skipped)', () => {
    const result = resolveActiveSkills('hi', [skill('alpha')], new Set(['ghost']), [])
    expect(names(result)).toEqual([])
  })

  it('activates +name markers and strips them from the input', () => {
    const result = resolveActiveSkills('please +writer help', [skill('writer')], new Set(), [])
    expect(names(result)).toEqual(['writer'])
    expect(result.cleanedInput).toBe('please help')
  })

  it('activates +skill:name and @skill:name markers', () => {
    const registered = [skill('writer'), skill('coder')]
    const result = resolveActiveSkills('use +skill:writer and @skill:coder now', registered, new Set(), [])
    expect(names(result)).toEqual(['writer', 'coder'])
    expect(result.cleanedInput).toBe('use and now')
  })

  it('trims surrounding punctuation off marker tokens and strips the whole token', () => {
    const result = resolveActiveSkills('run (+skill:writer)! now', [skill('writer')], new Set(), [])
    expect(names(result)).toEqual(['writer'])
    expect(result.cleanedInput).toBe('run now')
  })

  it('leaves unknown markers in the input without failing', () => {
    const result = resolveActiveSkills('use +unknown here', [skill('writer')], new Set(), [])
    expect(names(result)).toEqual([])
    expect(result.cleanedInput).toBe('use +unknown here')
  })

  it('strips known markers while keeping unknown markers', () => {
    const result = resolveActiveSkills('use +writer and +unknown now', [skill('writer')], new Set(), [])
    expect(names(result)).toEqual(['writer'])
    expect(result.cleanedInput).toBe('use and +unknown now')
  })

  it('ignores a bare "+" token', () => {
    const result = resolveActiveSkills('a + b', [skill('writer')], new Set(), [])
    expect(names(result)).toEqual([])
    expect(result.cleanedInput).toBe('a + b')
  })

  it('strips markers for skills that are already active without duplicating them', () => {
    const result = resolveActiveSkills('+writer go', [skill('writer')], new Set(['writer']), [])
    expect(names(result)).toEqual(['writer'])
    expect(result.cleanedInput).toBe('go')
  })

  it('activates implicitly via case-insensitive trigger phrase substrings', () => {
    const registered = [skill('summarizer', { triggerPhrases: ['summarize'] })]
    const result = resolveActiveSkills('Please SUMMARIZE this text', registered, new Set(), [])
    expect(names(result)).toEqual(['summarizer'])
    expect(result.cleanedInput).toBe('Please SUMMARIZE this text')
  })

  it('falls through to trigger phrases when a custom match returns false', () => {
    const yes = skill('yes', { match: input => input.includes('zzz'), triggerPhrases: ['absent'] })
    const fallthrough = skill('fallthrough', { match: () => false, triggerPhrases: ['hello'] })
    const neither = skill('neither', { match: () => false, triggerPhrases: ['absent'] })
    const result = resolveActiveSkills('hello zzz', [yes, fallthrough, neither], new Set(), [])
    expect(names(result)).toEqual(['yes', 'fallthrough'])
  })

  it('resolves implicit matches in registration order', () => {
    const registered = [
      skill('second', { triggerPhrases: ['report'] }),
      skill('first', { triggerPhrases: ['report'] }),
    ]
    const result = resolveActiveSkills('write a report', registered, new Set(), [])
    expect(names(result)).toEqual(['second', 'first'])
  })

  it('matches trigger phrases against the marker-stripped input', () => {
    const registered = [skill('writer'), skill('helper', { triggerPhrases: ['writer'] })]
    const result = resolveActiveSkills('+writer please', registered, new Set(), [])
    expect(names(result)).toEqual(['writer'])
    expect(result.cleanedInput).toBe('please')
  })

  it('dedupes by first occurrence across resolution stages', () => {
    const registered = [skill('a', { triggerPhrases: ['everything'] }), skill('b'), skill('c')]
    const result = resolveActiveSkills('+c everything', registered, new Set(['a']), ['b', 'a'])
    expect(names(result)).toEqual(['a', 'b', 'c'])
  })

  it('returns cloned skills so callers cannot mutate the registry', () => {
    const original = skill('writer', { triggerPhrases: ['draft'] })
    const result = resolveActiveSkills('hi', [original], new Set(['writer']), [])
    const returned = result.skills[0]
    expect(returned).toBeDefined()
    returned!.name = 'mutated'
    returned!.triggerPhrases!.push('hacked')
    expect(original.name).toBe('writer')
    expect(original.triggerPhrases).toEqual(['draft'])
  })
})

describe('skillPromptSection', () => {
  it('returns an empty string for no skills', () => {
    expect(skillPromptSection([])).toBe('')
  })

  it('formats one skill with description and instructions', () => {
    const section = skillPromptSection([
      { name: 'writer', description: 'Writes well', instructions: 'Always write well' },
    ])
    expect(section).toBe('Active skills:\n\n## writer\nWrites well\nAlways write well')
  })

  it('omits the description line when absent', () => {
    const section = skillPromptSection([{ name: 'writer', instructions: 'Always write well' }])
    expect(section).toBe('Active skills:\n\n## writer\nAlways write well')
  })

  it('joins multiple skills into a single section', () => {
    const section = skillPromptSection([
      { name: 'a', instructions: 'ia' },
      { name: 'b', description: 'db', instructions: 'ib' },
    ])
    expect(section).toBe('Active skills:\n\n## a\nia\n\n## b\ndb\nib')
  })
})

describe('parseSkillMarkdown', () => {
  it('treats the whole document as instructions when there is no frontmatter', () => {
    const parsed = parseSkillMarkdown('notes', '  Take good notes.\n')
    expect(parsed).toEqual({ name: 'notes', instructions: 'Take good notes.' })
  })

  it('parses frontmatter name, description, and comma-separated triggers', () => {
    const parsed = parseSkillMarkdown(
      'dir-name',
      '---\nname: writer\ndescription: Writes well\ntriggers: draft, essay , blog\n---\nAlways write well.\n',
    )
    expect(parsed).toEqual({
      name: 'writer',
      description: 'Writes well',
      instructions: 'Always write well.',
      triggerPhrases: ['draft', 'essay', 'blog'],
    })
  })

  it('falls back to the provided name when frontmatter has none', () => {
    const parsed = parseSkillMarkdown('fallback', '---\ndescription: d\n---\nbody')
    expect(parsed.name).toBe('fallback')
    expect(parsed.description).toBe('d')
  })

  it('strips quotes and brackets from values', () => {
    const parsed = parseSkillMarkdown(
      'x',
      '---\ndescription: "Quoted desc"\ntriggers: ["alpha", \'beta\']\n---\nbody',
    )
    expect(parsed.description).toBe('Quoted desc')
    expect(parsed.triggerPhrases).toEqual(['alpha', 'beta'])
  })

  it('parses YAML-style trigger lists', () => {
    const parsed = parseSkillMarkdown(
      'x',
      '---\ntriggers:\n  - "alpha"\n  - beta\n---\nbody',
    )
    expect(parsed.triggerPhrases).toEqual(['alpha', 'beta'])
  })

  it('accepts trigger_phrases as an alias appended after triggers', () => {
    const parsed = parseSkillMarkdown(
      'x',
      '---\ntriggers: a\ntrigger_phrases: b, c\n---\nbody',
    )
    expect(parsed.triggerPhrases).toEqual(['a', 'b', 'c'])
  })

  it('lowercases frontmatter keys', () => {
    const parsed = parseSkillMarkdown('x', '---\nName: writer\nDescription: d\n---\nbody')
    expect(parsed.name).toBe('writer')
    expect(parsed.description).toBe('d')
  })

  it('keeps the whole document as instructions when frontmatter is unclosed', () => {
    const markdown = '---\nname: writer\nno closing fence'
    const parsed = parseSkillMarkdown('x', markdown)
    expect(parsed.name).toBe('writer')
    expect(parsed.instructions).toBe(markdown.trim())
  })

  it('skips a leading byte-order mark', () => {
    const parsed = parseSkillMarkdown('x', '\ufeff---\nname: writer\n---\nbody')
    expect(parsed.name).toBe('writer')
    expect(parsed.instructions).toBe('body')
  })

  it('omits triggerPhrases and description when empty', () => {
    const parsed = parseSkillMarkdown('x', '---\ntriggers: , ,\n---\nbody')
    expect('triggerPhrases' in parsed).toBe(false)
    expect('description' in parsed).toBe(false)
  })
})
