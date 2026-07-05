import { describe, expect, it } from 'vitest'

import {
  assertModelCapabilities,
  capabilitiesOf,
  capabilityMetadataOf,
  modelSatisfiesCapabilities,
  selectModelByCapabilities,
} from '../src/capabilities.js'
import type { ModelCapability } from '../src/capabilities.js'
import { AgentError, CapabilityMismatchError } from '../src/errors.js'
import type { Model, ModelResponse } from '../src/types.js'

const response: ModelResponse = { message: { role: 'assistant', content: 'ok' } }

function undeclaredModel(): Model {
  return { async generate() { return response } }
}

function declaringModel(
  capabilities: ModelCapability[],
  metadata?: { provider?: string; apiType?: string; model?: string },
): Model {
  return {
    async generate() { return response },
    capabilities: () => capabilities,
    ...(metadata !== undefined ? { capabilityMetadata: () => metadata } : {}),
  } as Model
}

describe('capabilitiesOf', () => {
  it('returns undefined for models without declarations', () => {
    expect(capabilitiesOf(undeclaredModel())).toBeUndefined()
  })

  it('returns a set of the declared capabilities', () => {
    expect(capabilitiesOf(declaringModel(['tools', 'streaming']))).toEqual(new Set(['tools', 'streaming']))
  })

  it('distinguishes a declared-empty set from no declaration', () => {
    expect(capabilitiesOf(declaringModel([]))).toEqual(new Set())
  })
})

describe('modelSatisfiesCapabilities', () => {
  it('returns false for undeclared models even with an empty requirement', () => {
    expect(modelSatisfiesCapabilities(undeclaredModel(), [])).toBe(false)
    expect(modelSatisfiesCapabilities(undeclaredModel(), ['tools'])).toBe(false)
  })

  it('a declared-empty model satisfies an empty requirement', () => {
    expect(modelSatisfiesCapabilities(declaringModel([]), [])).toBe(true)
  })

  it('requires every capability, superset declarations pass', () => {
    const model = declaringModel(['tools', 'streaming', 'token_usage'])
    expect(modelSatisfiesCapabilities(model, ['tools', 'streaming'])).toBe(true)
    expect(modelSatisfiesCapabilities(model, ['tools', 'json_mode'])).toBe(false)
  })
})

describe('selectModelByCapabilities', () => {
  it('skips undeclared models and picks the first declaring match', () => {
    const unknown = undeclaredModel()
    const toolsOnly = declaringModel(['tools'])
    const full = declaringModel(['tools', 'streaming'])
    expect(selectModelByCapabilities([unknown, toolsOnly, full], ['tools', 'streaming'])).toBe(full)
    expect(selectModelByCapabilities([unknown, toolsOnly], ['tools', 'streaming'])).toBeUndefined()
  })

  it('never selects an undeclared model even for an empty requirement', () => {
    expect(selectModelByCapabilities([undeclaredModel()], [])).toBeUndefined()
  })
})

describe('assertModelCapabilities', () => {
  it('never throws for undeclared models', () => {
    expect(() => assertModelCapabilities(undeclaredModel(), ['tools', 'streaming'])).not.toThrow()
  })

  it('throws CapabilityMismatchError listing missing capabilities in required order', () => {
    const model = declaringModel(['tools'])
    let caught: unknown
    try {
      assertModelCapabilities(model, ['streaming', 'json_mode', 'tools'], 'run_stream')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CapabilityMismatchError)
    const mismatch = caught as CapabilityMismatchError
    expect(mismatch.missing).toEqual(['streaming', 'json_mode'])
    expect(mismatch.category).toBe('config')
    expect(AgentError.is(caught, 'capability_mismatch')).toBe(true)
    expect(mismatch.metadata).toBeUndefined()
    expect(mismatch.message).not.toContain('provider=')
  })

  it('includes provider/api_type/model detail when the model declares metadata', () => {
    const model = declaringModel(['tools'], {
      provider: 'anthropic-messages',
      apiType: 'anthropic_messages',
      model: 'claude-x',
    })
    let caught: unknown
    try {
      assertModelCapabilities(model, ['streaming'])
    } catch (error) {
      caught = error
    }
    const mismatch = caught as CapabilityMismatchError
    expect(mismatch.message).toContain(
      'streaming (provider=anthropic-messages, api_type=anthropic_messages, model=claude-x)',
    )
    expect(mismatch.metadata).toEqual({
      provider: 'anthropic-messages',
      apiType: 'anthropic_messages',
      model: 'claude-x',
    })
  })

  it('omits empty metadata fields from the detail', () => {
    const model = declaringModel(['tools'], { provider: 'custom', apiType: '  ', model: '' })
    let caught: unknown
    try {
      assertModelCapabilities(model, ['streaming'])
    } catch (error) {
      caught = error
    }
    expect((caught as CapabilityMismatchError).message).toContain('streaming (provider=custom)')
    expect((caught as CapabilityMismatchError).metadata).toEqual({ provider: 'custom' })
  })
})

describe('capabilityMetadataOf', () => {
  it('returns undefined for models without the method', () => {
    expect(capabilityMetadataOf(undeclaredModel())).toBeUndefined()
    expect(capabilityMetadataOf(declaringModel(['tools']))).toBeUndefined()
  })

  it('trims whitespace and drops empty fields', () => {
    const model = declaringModel(['tools'], { provider: '  p  ', apiType: '', model: ' m ' })
    expect(capabilityMetadataOf(model)).toEqual({ provider: 'p', model: 'm' })
  })

  it('returns a fresh copy on each call', () => {
    const model = declaringModel(['tools'], { provider: 'p' })
    const first = capabilityMetadataOf(model)!
    first.provider = 'mutated'
    expect(capabilityMetadataOf(model)).toEqual({ provider: 'p' })
  })
})
