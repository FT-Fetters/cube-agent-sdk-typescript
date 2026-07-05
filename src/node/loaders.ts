/**
 * Filesystem loaders for agent construction inputs: instruction files and
 * SKILL.md skill directories. Both read once at call time — pass the results
 * to `new Agent({instructions, skills})`; later file edits are not observed.
 */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { AgentError } from '../errors.js'
import { parseSkillMarkdown, type Skill } from '../skills.js'

/**
 * Reads instruction files once and returns their trimmed contents in the
 * given order, ready for `AgentOptions.instructions`. Unreadable files fail
 * with an `AgentError('config', 'config')` naming the offending path.
 */
export async function loadInstructionFiles(paths: string[]): Promise<string[]> {
  const contents: string[] = []
  for (const path of paths) {
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      throw new AgentError('config', 'config', `instruction file ${path} is not readable`, { cause: error })
    }
    contents.push(stripBOM(text).trim())
  }
  return contents
}

/**
 * Loads skills from `<dir>/<name>/SKILL.md` via {@link parseSkillMarkdown},
 * using
 * each subdirectory name as the fallback skill name. Subdirectories without a
 * SKILL.md are skipped; results are sorted by skill name for deterministic
 * registration order. A missing or unreadable `dir` fails with
 * `AgentError('config', 'config')`.
 */
export async function loadSkills(dir: string): Promise<Skill[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    throw new AgentError('config', 'config', `skills directory ${dir} is not readable`, { cause: error })
  }
  const skills: Skill[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const skillPath = join(dir, entry.name, 'SKILL.md')
    let markdown: string
    try {
      markdown = await readFile(skillPath, 'utf8')
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT', 'ENOTDIR')) continue
      throw new AgentError('config', 'config', `skill file ${skillPath} is not readable`, { cause: error })
    }
    skills.push(parseSkillMarkdown(entry.name, markdown))
  }
  skills.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return skills
}

function stripBOM(text: string): string {
  return text.startsWith('﻿') ? text.slice(1) : text
}

function isErrnoCode(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    codes.includes(String((error as { code?: unknown }).code))
  )
}
