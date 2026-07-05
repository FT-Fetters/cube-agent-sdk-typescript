/**
 * Model capability declarations and negotiation helpers.
 *
 * Capability declarations describe protocol-level adapter support, not a
 * guarantee that every remote model behind that protocol enables the feature.
 * Models that do not declare capabilities keep permissive behavior.
 */

import type { Model } from './types.js'
import { CapabilityMismatchError } from './errors.js'

export type ModelCapability =
  | 'tools'
  | 'streaming'
  | 'json_mode'
  | 'structured_output'
  | 'reasoning_metadata'
  | 'parallel_tool_calls'
  | 'mcp_server_metadata'
  | 'model_handled_mcp'
  | 'token_usage'

/** Optional Model extension declaring protocol-level capabilities. */
export interface ModelCapabilitiesProvider {
  capabilities(): Iterable<ModelCapability>
}

function providesCapabilities(model: Model): model is Model & ModelCapabilitiesProvider {
  return typeof (model as Model & ModelCapabilitiesProvider).capabilities === 'function'
}

/**
 * Returns the model's declared capabilities, or undefined when the model does
 * not declare any (unknown means permissive: no capability checks apply).
 */
export function capabilitiesOf(model: Model): ReadonlySet<ModelCapability> | undefined {
  if (!providesCapabilities(model)) return undefined
  return new Set(model.capabilities())
}

/**
 * Reports whether the model satisfies every required capability. Models
 * without declarations are treated as satisfying everything (permissive).
 */
export function modelSatisfiesCapabilities(model: Model, required: Iterable<ModelCapability>): boolean {
  const declared = capabilitiesOf(model)
  if (declared === undefined) return true
  for (const capability of required) {
    if (!declared.has(capability)) return false
  }
  return true
}

/** Returns the first model satisfying every required capability, if any. */
export function selectModelByCapabilities(
  models: Iterable<Model>,
  required: Iterable<ModelCapability>,
): Model | undefined {
  const requiredList = [...required]
  for (const model of models) {
    if (modelSatisfiesCapabilities(model, requiredList)) return model
  }
  return undefined
}

/**
 * Throws {@link CapabilityMismatchError} when the model declares capabilities
 * and one or more required capabilities are missing.
 */
export function assertModelCapabilities(
  model: Model,
  required: Iterable<ModelCapability>,
  operation?: string,
): void {
  const declared = capabilitiesOf(model)
  if (declared === undefined) return
  const missing = [...required].filter(capability => !declared.has(capability))
  if (missing.length > 0) {
    throw new CapabilityMismatchError(
      `model does not declare required capabilities: ${missing.join(', ')}`,
      missing,
      operation === undefined ? {} : { operation },
    )
  }
}
