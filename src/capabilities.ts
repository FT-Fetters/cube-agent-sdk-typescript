/**
 * Model capability declarations and negotiation helpers.
 *
 * Capability declarations describe protocol-level adapter support, not a
 * guarantee that every remote model behind that protocol enables the feature.
 * The selection helpers ({@link modelSatisfiesCapabilities},
 * {@link selectModelByCapabilities}) require declarations — models without
 * them never match. {@link assertModelCapabilities} and the agent's run
 * precheck skip models without declarations (permissive), matching the Go
 * SDK's split.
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

/**
 * Diagnostic identification of a declaring model: safe provider/adapter name,
 * SDK API type, and configured remote model id. Never influences capability
 * matching; surfaces in {@link CapabilityMismatchError} details.
 */
export interface ModelCapabilityMetadata {
  provider?: string
  /** For built-in adapters this is a factory `ModelAPIType` value. */
  apiType?: string
  model?: string
}

/** Optional Model extension declaring protocol-level capabilities. */
export interface ModelCapabilitiesProvider {
  capabilities(): Iterable<ModelCapability>
  capabilityMetadata?(): ModelCapabilityMetadata
}

function providesCapabilities(model: Model): model is Model & ModelCapabilitiesProvider {
  return typeof (model as Model & ModelCapabilitiesProvider).capabilities === 'function'
}

/**
 * Returns the model's declared capabilities, or undefined when the model does
 * not declare any.
 */
export function capabilitiesOf(model: Model): ReadonlySet<ModelCapability> | undefined {
  if (!providesCapabilities(model)) return undefined
  return new Set(model.capabilities())
}

/**
 * Returns the model's capability metadata, or undefined when the model does
 * not declare capabilities or provides no metadata. Values are trimmed and
 * empty strings dropped.
 */
export function capabilityMetadataOf(model: Model): ModelCapabilityMetadata | undefined {
  if (!providesCapabilities(model) || typeof model.capabilityMetadata !== 'function') return undefined
  const raw = model.capabilityMetadata()
  const metadata: ModelCapabilityMetadata = {}
  const provider = raw.provider?.trim()
  if (provider !== undefined && provider !== '') metadata.provider = provider
  const apiType = raw.apiType?.trim()
  if (apiType !== undefined && apiType !== '') metadata.apiType = apiType
  const model_ = raw.model?.trim()
  if (model_ !== undefined && model_ !== '') metadata.model = model_
  return metadata
}

/**
 * Reports whether the model declares every required capability. Models
 * without declarations return false — even for an empty requirement — and
 * are never selected; use {@link capabilitiesOf} to opt them back in.
 */
export function modelSatisfiesCapabilities(model: Model, required: Iterable<ModelCapability>): boolean {
  const declared = capabilitiesOf(model)
  if (declared === undefined) return false
  for (const capability of required) {
    if (!declared.has(capability)) return false
  }
  return true
}

/**
 * Returns the first model declaring every required capability, if any.
 * Models without declarations are skipped.
 */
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
 * and one or more required capabilities are missing. Models without
 * declarations never throw.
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
    const metadata = capabilityMetadataOf(model)
    throw new CapabilityMismatchError(
      `model does not declare required capabilities: ${missing.join(', ')}${metadataDetail(metadata)}`,
      missing,
      {
        ...(operation === undefined ? {} : { operation }),
        ...(metadata === undefined ? {} : { metadata }),
      },
    )
  }
}

function metadataDetail(metadata: ModelCapabilityMetadata | undefined): string {
  if (metadata === undefined) return ''
  const parts: string[] = []
  if (metadata.provider !== undefined) parts.push(`provider=${metadata.provider}`)
  if (metadata.apiType !== undefined) parts.push(`api_type=${metadata.apiType}`)
  if (metadata.model !== undefined) parts.push(`model=${metadata.model}`)
  return parts.length > 0 ? ` (${parts.join(', ')})` : ''
}
