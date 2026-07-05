/**
 * JSON-Schema-subset validation for tool arguments and the Go-compatible
 * tool schema hash used by telemetry.
 *
 * Validation is deliberately lenient about unrecognized schema keywords so
 * raw MCP JSON Schemas can flow through unchanged; unsupported `type` values
 * still fail closed. Error messages name the exact parameter path and never
 * include rejected argument values.
 */

import type { SchemaType, ToolDescriptor, ToolParametersSchema } from '../types.js'
import { ToolValidationError } from '../errors.js'
import { sha256Hex } from '../internal/hash.js'

const TOOL_SCHEMA_HASH_DOMAIN = 'cube-agent-sdk-tool-schema-hash-v1'

/**
 * Validates a tool call's arguments against the tool's parameter schema.
 *
 * Throws {@link ToolValidationError} on the first failure with the exact
 * parameter path (root `$`, dot-joined properties, `[i]` indices — e.g.
 * `$.items[2].name`). Schema `default` values are descriptor-only and are
 * never injected into `args`.
 */
export function validateToolArguments(
  toolName: string,
  schema: ToolParametersSchema,
  args: Record<string, unknown>,
): void {
  if (!isRecord(schema)) return
  validateValue(toolName, '$', args, schema)
}

function validateValue(toolName: string, path: string, value: unknown, schema: ToolParametersSchema): void {
  const declaredType = (schema as { type?: unknown }).type
  let effectiveType: unknown = declaredType
  if (effectiveType === undefined || effectiveType === null || effectiveType === '') {
    if (hasEntries(schema.properties) || (Array.isArray(schema.required) && schema.required.length > 0)) {
      effectiveType = 'object'
    } else if (isRecord(schema.items)) {
      effectiveType = 'array'
    } else {
      return
    }
  }

  switch (effectiveType as SchemaType) {
    case 'object':
      validateObject(toolName, path, value, schema)
      break
    case 'array': {
      const items = validateArray(toolName, path, value, schema)
      const itemSchema = schema.items
      if (isRecord(itemSchema)) {
        for (let index = 0; index < items.length; index++) {
          validateValue(toolName, `${path}[${index}]`, items[index], itemSchema)
        }
      }
      break
    }
    case 'string':
      validateString(toolName, path, value, schema)
      break
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw fail(toolName, path, 'expected number')
      }
      validateNumericBounds(toolName, path, value, schema)
      break
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw fail(toolName, path, 'expected integer')
      }
      validateNumericBounds(toolName, path, value, schema)
      break
    case 'boolean':
      if (typeof value !== 'boolean') throw fail(toolName, path, 'expected boolean')
      break
    default:
      throw fail(
        toolName,
        path,
        typeof effectiveType === 'string'
          ? `unsupported schema type ${JSON.stringify(effectiveType)}`
          : 'unsupported schema type',
      )
  }

  validateEnumConstraint(toolName, path, value, schema)
}

function validateObject(toolName: string, path: string, value: unknown, schema: ToolParametersSchema): void {
  if (!isRecord(value)) throw fail(toolName, path, 'expected object')
  const required = Array.isArray(schema.required) ? schema.required : []
  for (const name of required) {
    // Own-property reads only: schema names that collide with Object.prototype
    // members (toString, constructor, …) must behave as ordinary data
    // properties, matching Go's map-existence semantics.
    const requiredValue = Object.hasOwn(value, name) ? value[name] : undefined
    if (requiredValue === undefined || requiredValue === null) {
      throw fail(toolName, `${path}.${name}`, 'missing required parameter')
    }
  }
  const properties = isRecord(schema.properties) ? schema.properties : {}
  for (const [name, propertySchema] of Object.entries(properties)) {
    const propertyValue = Object.hasOwn(value, name) ? value[name] : undefined
    if (propertyValue === undefined || propertyValue === null) continue
    if (!isRecord(propertySchema)) continue
    validateValue(toolName, `${path}.${name}`, propertyValue, propertySchema)
  }
  if (schema.additionalProperties === false) {
    for (const name of Object.keys(value)) {
      if (!Object.hasOwn(properties, name)) {
        throw fail(toolName, `${path}.${name}`, 'unexpected parameter')
      }
    }
  }
}

function validateArray(toolName: string, path: string, value: unknown, schema: ToolParametersSchema): unknown[] {
  if (!Array.isArray(value)) throw fail(toolName, path, 'expected array')
  if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
    throw fail(toolName, path, 'failed minItems constraint')
  }
  if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
    throw fail(toolName, path, 'failed maxItems constraint')
  }
  return value
}

function validateString(toolName: string, path: string, value: unknown, schema: ToolParametersSchema): void {
  if (typeof value !== 'string') throw fail(toolName, path, 'expected string')
  if (typeof schema.minLength === 'number' || typeof schema.maxLength === 'number') {
    const codePoints = [...value].length
    if (typeof schema.minLength === 'number' && codePoints < schema.minLength) {
      throw fail(toolName, path, 'failed minLength constraint')
    }
    if (typeof schema.maxLength === 'number' && codePoints > schema.maxLength) {
      throw fail(toolName, path, 'failed maxLength constraint')
    }
  }
  if (typeof schema.pattern === 'string' && schema.pattern !== '') {
    let matcher: RegExp
    try {
      matcher = new RegExp(schema.pattern)
    } catch {
      throw fail(toolName, path, 'invalid pattern constraint')
    }
    if (!matcher.test(value)) throw fail(toolName, path, 'failed pattern constraint')
  }
}

function validateNumericBounds(toolName: string, path: string, value: number, schema: ToolParametersSchema): void {
  if (typeof schema.minimum === 'number' && value < schema.minimum) {
    throw fail(toolName, path, 'failed minimum constraint')
  }
  if (typeof schema.maximum === 'number' && value > schema.maximum) {
    throw fail(toolName, path, 'failed maximum constraint')
  }
}

function validateEnumConstraint(toolName: string, path: string, value: unknown, schema: ToolParametersSchema): void {
  const enumValues = schema.enum
  if (!Array.isArray(enumValues) || enumValues.length === 0) return
  const numeric = schema.type === 'number' || schema.type === 'integer'
  for (const candidate of enumValues) {
    if (numeric) {
      if (
        typeof candidate === 'number' &&
        typeof value === 'number' &&
        Number.isFinite(candidate) &&
        Number.isFinite(value) &&
        candidate === value
      ) {
        return
      }
      continue
    }
    if (deepEqualJSON(candidate, value)) return
  }
  throw fail(toolName, path, 'failed enum constraint')
}

function fail(toolName: string, path: string, reason: string): ToolValidationError {
  return new ToolValidationError(toolName, path, reason)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasEntries(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length > 0
}

function deepEqualJSON(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    return a.every((item, index) => deepEqualJSON(item, b[index]))
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a)
    if (aKeys.length !== Object.keys(b).length) return false
    return aKeys.every(key => Object.hasOwn(b, key) && deepEqualJSON(a[key], b[key]))
  }
  return false
}

/**
 * Computes the deterministic telemetry hash of a tool descriptor as
 * `sha256:<hex>`, byte-compatible with the Go SDK's tool schema hash
 * (domain `cube-agent-sdk-tool-schema-hash-v1`, big-endian u64
 * length-prefixed fields, sorted required/property keys). Returns an empty
 * string when the descriptor declares no parameters.
 *
 * The hashed risk defaults to `descriptor.risk`; the second parameter is a
 * back-compat override that wins when provided.
 */
export function toolSchemaHash(descriptor: ToolDescriptor, risk?: string): string {
  if (descriptor.parameters === undefined || descriptor.parameters === null) return ''
  const writer = new HashWriter()
  writer.string(TOOL_SCHEMA_HASH_DOMAIN)
  writer.string(descriptor.name)
  writer.string(descriptor.description)
  const effectiveRisk = risk ?? descriptor.risk
  // Go's unspecified risk is the empty string; keep hashes aligned.
  writer.string(effectiveRisk === undefined || effectiveRisk === 'unspecified' ? '' : effectiveRisk)
  writeSchema(writer, descriptor.parameters)
  return `sha256:${sha256Hex(writer.bytes())}`
}

function writeSchema(writer: HashWriter, schema: ToolParametersSchema | undefined | null): void {
  if (schema === undefined || schema === null) {
    writer.bool(false)
    return
  }
  writer.bool(true)
  writer.string(typeof schema.type === 'string' ? schema.type : '')
  writer.string(typeof schema.description === 'string' ? schema.description : '')

  const enumValues: unknown[] = Array.isArray(schema.enum) ? schema.enum : []
  writer.uint64(BigInt(enumValues.length))
  for (const value of enumValues) writer.string(goMarshal(value))

  const hasDefault = schema.default !== undefined && schema.default !== null
  writer.bool(hasDefault)
  if (hasDefault) writer.string(goMarshal(schema.default))

  writeOptionalFloat64(writer, schema.minimum)
  writeOptionalFloat64(writer, schema.maximum)
  writeOptionalInt(writer, schema.minLength)
  writeOptionalInt(writer, schema.maxLength)
  writeOptionalInt(writer, schema.minItems)
  writeOptionalInt(writer, schema.maxItems)
  writer.string(typeof schema.pattern === 'string' ? schema.pattern : '')

  const hasAdditional = typeof schema.additionalProperties === 'boolean'
  writer.bool(hasAdditional)
  if (hasAdditional) writer.bool(schema.additionalProperties === true)

  const required = Array.isArray(schema.required) ? [...schema.required].sort(compareUtf8) : []
  writer.uint64(BigInt(required.length))
  for (const name of required) writer.string(name)

  const properties = isRecord(schema.properties) ? schema.properties : {}
  const propertyNames = Object.keys(properties).sort(compareUtf8)
  writer.uint64(BigInt(propertyNames.length))
  for (const name of propertyNames) {
    writer.string(name)
    writeSchema(writer, properties[name] as ToolParametersSchema)
  }

  writeSchema(writer, schema.items)
}

function writeOptionalFloat64(writer: HashWriter, value: number | undefined): void {
  const present = typeof value === 'number'
  writer.bool(present)
  if (present) writer.float64Bits(value)
}

function writeOptionalInt(writer: HashWriter, value: number | undefined): void {
  const present = typeof value === 'number'
  writer.bool(present)
  if (present) writer.uint64(BigInt(Math.trunc(value)))
}

const utf8 = new TextEncoder()

class HashWriter {
  private readonly chunks: Uint8Array[] = []
  private size = 0

  private raw(bytes: Uint8Array): void {
    this.chunks.push(bytes)
    this.size += bytes.length
  }

  uint64(value: bigint): void {
    const bytes = new Uint8Array(8)
    new DataView(bytes.buffer).setBigUint64(0, BigInt.asUintN(64, value), false)
    this.raw(bytes)
  }

  bool(value: boolean): void {
    this.uint64(value ? 1n : 0n)
  }

  float64Bits(value: number): void {
    const bytes = new Uint8Array(8)
    new DataView(bytes.buffer).setFloat64(0, value, false)
    this.raw(bytes)
  }

  string(value: string): void {
    const bytes = utf8.encode(value)
    this.uint64(BigInt(bytes.length))
    this.raw(bytes)
  }

  bytes(): Uint8Array {
    const joined = new Uint8Array(this.size)
    let cursor = 0
    for (const chunk of this.chunks) {
      joined.set(chunk, cursor)
      cursor += chunk.length
    }
    return joined
  }
}

/** UTF-8 byte order (== code point order), matching Go's sort.Strings. */
function compareUtf8(a: string, b: string): number {
  const aPoints = [...a]
  const bPoints = [...b]
  const length = Math.min(aPoints.length, bPoints.length)
  for (let i = 0; i < length; i++) {
    const delta = aPoints[i]!.codePointAt(0)! - bPoints[i]!.codePointAt(0)!
    if (delta !== 0) return delta
  }
  return aPoints.length - bPoints.length
}

/**
 * Serializes enum/default values the way Go's `json.Marshal` does: sorted
 * map keys, HTML-safe escapes for `<`, `>`, `&`, escaped U+2028/U+2029, and
 * a preserved sign on negative zero. Go 1.22+ short-escapes U+0008/U+000C as
 * `\b`/`\f`, exactly like `JSON.stringify`, so strings need no control-char
 * rewriting beyond the HTML-safe pass.
 */
function goMarshal(value: unknown): string {
  if (value === undefined || value === null) return 'null'
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      // Go's strconv-backed float encoder keeps the sign of -0; JSON.stringify drops it.
      if (Object.is(value, -0)) return '-0'
      return Number.isFinite(value) ? JSON.stringify(value) : 'null'
    case 'string':
      return goMarshalString(value)
    default:
      break
  }
  if (Array.isArray(value)) return `[${value.map(goMarshal).join(',')}]`
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter(key => value[key] !== undefined)
      .sort(compareUtf8)
    const entries = keys.map(key => `${goMarshalString(key)}:${goMarshal(value[key])}`)
    return `{${entries.join(',')}}`
  }
  return 'null'
}

function goMarshalString(value: string): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    char => `\\u${char.codePointAt(0)!.toString(16).padStart(4, '0')}`,
  )
}
