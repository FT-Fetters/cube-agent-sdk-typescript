import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { toolSchemaHash, validateToolArguments } from '../src/tools/schema.js'
import { ToolValidationError, isAgentError } from '../src/errors.js'
import type { ToolDescriptor, ToolParametersSchema } from '../src/types.js'

function catchValidation(schema: ToolParametersSchema, args: Record<string, unknown>): ToolValidationError {
  try {
    validateToolArguments('pay_invoice', schema, args)
  } catch (error) {
    expect(error).toBeInstanceOf(ToolValidationError)
    return error as ToolValidationError
  }
  throw new Error('expected validation to throw')
}

describe('validateToolArguments', () => {
  const paymentSchema: ToolParametersSchema = {
    type: 'object',
    properties: {
      account_id: { type: 'string', minLength: 3, maxLength: 12 },
      amount: { type: 'number', minimum: 0.5, maximum: 1000 },
      count: { type: 'integer', minimum: 1 },
      dry_run: { type: 'boolean' },
      currency: { type: 'string', enum: ['USD', 'EUR'] },
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 3,
        items: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
          additionalProperties: false,
        },
      },
    },
    required: ['account_id', 'amount'],
    additionalProperties: false,
  }

  it('accepts valid arguments across all supported types', () => {
    expect(() =>
      validateToolArguments('pay_invoice', paymentSchema, {
        account_id: 'acc-1',
        amount: 12.5,
        count: 2,
        dry_run: true,
        currency: 'USD',
        items: [{ name: 'first' }, { name: 'second' }],
      }),
    ).not.toThrow()
  })

  it('throws a ToolValidationError carrying category schema and code tool_validation', () => {
    const error = catchValidation(paymentSchema, { amount: 1 })
    expect(isAgentError(error)).toBe(true)
    expect(error.category).toBe('schema')
    expect(error.code).toBe('tool_validation')
    expect(error.toolName).toBe('pay_invoice')
    expect(error.message).toContain('pay_invoice')
    expect(error.message).toContain(error.path)
  })

  it('rejects a missing required parameter at its exact path', () => {
    const error = catchValidation(paymentSchema, { amount: 1 })
    expect(error.path).toBe('$.account_id')
    expect(error.reason).toBe('missing required parameter')
  })

  it('rejects a required parameter present but null', () => {
    const error = catchValidation(paymentSchema, { account_id: null, amount: 1 })
    expect(error.path).toBe('$.account_id')
    expect(error.reason).toBe('missing required parameter')
  })

  it('reports required parameters in declaration order on multiple failures', () => {
    const error = catchValidation(paymentSchema, {})
    expect(error.path).toBe('$.account_id')
  })

  it('skips present-but-null non-required properties', () => {
    expect(() =>
      validateToolArguments('pay_invoice', paymentSchema, {
        account_id: 'acc-1',
        amount: 1,
        currency: null,
      }),
    ).not.toThrow()
  })

  it('rejects unknown keys when additionalProperties is false, naming the key path', () => {
    const error = catchValidation(paymentSchema, { account_id: 'acc-1', amount: 1, extra: 1 })
    expect(error.path).toBe('$.extra')
    expect(error.reason).toBe('unexpected parameter')
  })

  it('allows unknown keys when additionalProperties is not declared', () => {
    const schema: ToolParametersSchema = {
      type: 'object',
      properties: { a: { type: 'string' } },
    }
    expect(() => validateToolArguments('t', schema, { a: 'x', extra: true })).not.toThrow()
  })

  it.each([
    ['string', { account_id: 42, amount: 1 }, '$.account_id', 'expected string'],
    ['number', { account_id: 'acc-1', amount: 'many' }, '$.amount', 'expected number'],
    ['integer', { account_id: 'acc-1', amount: 1, count: 1.5 }, '$.count', 'expected integer'],
    ['boolean', { account_id: 'acc-1', amount: 1, dry_run: 'yes' }, '$.dry_run', 'expected boolean'],
    ['array', { account_id: 'acc-1', amount: 1, items: {} }, '$.items', 'expected array'],
    ['object', { account_id: 'acc-1', amount: 1, items: [[]] }, '$.items[0]', 'expected object'],
  ])('rejects a mistyped %s value', (_type, args, path, reason) => {
    const error = catchValidation(paymentSchema, args as Record<string, unknown>)
    expect(error.path).toBe(path)
    expect(error.reason).toBe(reason)
  })

  it('names nested array element paths like $.items[2].name', () => {
    const error = catchValidation(paymentSchema, {
      account_id: 'acc-1',
      amount: 1,
      items: [{ name: 'a' }, { name: 'b' }, { name: 3 }],
    })
    expect(error.path).toBe('$.items[2].name')
    expect(error.reason).toBe('expected string')
  })

  it('validates null array elements against the items schema', () => {
    const schema: ToolParametersSchema = {
      type: 'object',
      properties: { list: { type: 'array', items: { type: 'string' } } },
    }
    const error = catchValidation(schema, { list: [null] } as Record<string, unknown>)
    expect(error.path).toBe('$.list[0]')
    expect(error.reason).toBe('expected string')
  })

  it('enforces minItems and maxItems at the array path', () => {
    const short = catchValidation(paymentSchema, { account_id: 'acc-1', amount: 1, items: [] })
    expect(short.path).toBe('$.items')
    expect(short.reason).toBe('failed minItems constraint')

    const long = catchValidation(paymentSchema, {
      account_id: 'acc-1',
      amount: 1,
      items: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }],
    })
    expect(long.path).toBe('$.items')
    expect(long.reason).toBe('failed maxItems constraint')
  })

  it('counts string length constraints in Unicode code points', () => {
    const schema: ToolParametersSchema = {
      type: 'object',
      properties: { tag: { type: 'string', minLength: 2, maxLength: 3 } },
    }
    // '𝒳' is one code point but two UTF-16 code units.
    expect(() => validateToolArguments('t', schema, { tag: '𝒳𝒳𝒳' })).not.toThrow()
    const error = catchValidation(schema, { tag: '𝒳' })
    expect(error.path).toBe('$.tag')
    expect(error.reason).toBe('failed minLength constraint')
  })

  it('applies pattern unanchored', () => {
    const schema: ToolParametersSchema = {
      type: 'object',
      properties: { id: { type: 'string', pattern: 'b+' } },
    }
    expect(() => validateToolArguments('t', schema, { id: 'aaabbbccc' })).not.toThrow()
    const error = catchValidation(schema, { id: 'ccc' })
    expect(error.path).toBe('$.id')
    expect(error.reason).toBe('failed pattern constraint')
  })

  it('treats a pattern compile failure as a validation error', () => {
    const schema: ToolParametersSchema = {
      type: 'object',
      properties: { id: { type: 'string', pattern: '[unclosed' } },
    }
    const error = catchValidation(schema, { id: 'anything' })
    expect(error.path).toBe('$.id')
    expect(error.reason).toBe('invalid pattern constraint')
  })

  it('checks enum after type: a mistyped value fails with the type reason', () => {
    const error = catchValidation(paymentSchema, { account_id: 'acc-1', amount: 1, currency: 7 })
    expect(error.reason).toBe('expected string')
  })

  it('checks enum after string constraints', () => {
    const schema: ToolParametersSchema = {
      type: 'object',
      properties: { mode: { type: 'string', maxLength: 2, enum: ['fast'] } },
    }
    const error = catchValidation(schema, { mode: 'slow' })
    expect(error.reason).toBe('failed maxLength constraint')
  })

  it('rejects values outside the enum', () => {
    const error = catchValidation(paymentSchema, { account_id: 'acc-1', amount: 1, currency: 'GBP' })
    expect(error.path).toBe('$.currency')
    expect(error.reason).toBe('failed enum constraint')
  })

  it('compares numeric enums numerically', () => {
    const schema: ToolParametersSchema = {
      type: 'object',
      properties: { level: { type: 'integer', enum: [1, 2, 3] } },
    }
    expect(() => validateToolArguments('t', schema, { level: 2.0 })).not.toThrow()
    const error = catchValidation(schema, { level: 4 })
    expect(error.reason).toBe('failed enum constraint')
  })

  it('deep-compares non-primitive enum members from raw MCP schemas', () => {
    const schema = {
      type: 'object',
      properties: { point: { type: 'object', enum: [{ x: 1, y: 2 }] } },
    } as unknown as ToolParametersSchema
    expect(() => validateToolArguments('t', schema, { point: { x: 1, y: 2 } })).not.toThrow()
    const error = catchValidation(schema, { point: { x: 1, y: 3 } })
    expect(error.path).toBe('$.point')
    expect(error.reason).toBe('failed enum constraint')
  })

  it('enforces numeric bounds inclusively', () => {
    expect(() =>
      validateToolArguments('pay_invoice', paymentSchema, { account_id: 'acc-1', amount: 0.5 }),
    ).not.toThrow()
    expect(() =>
      validateToolArguments('pay_invoice', paymentSchema, { account_id: 'acc-1', amount: 1000 }),
    ).not.toThrow()
    const low = catchValidation(paymentSchema, { account_id: 'acc-1', amount: 0.25 })
    expect(low.path).toBe('$.amount')
    expect(low.reason).toBe('failed minimum constraint')
    const high = catchValidation(paymentSchema, { account_id: 'acc-1', amount: 1001 })
    expect(high.reason).toBe('failed maximum constraint')
  })

  it('accepts integer-valued floats for integer parameters', () => {
    expect(() =>
      validateToolArguments('pay_invoice', paymentSchema, { account_id: 'acc-1', amount: 1, count: 5.0 }),
    ).not.toThrow()
  })

  it.each([
    ['NaN for number', { account_id: 'acc-1', amount: Number.NaN }, '$.amount', 'expected number'],
    ['Infinity for number', { account_id: 'acc-1', amount: Number.POSITIVE_INFINITY }, '$.amount', 'expected number'],
    ['NaN for integer', { account_id: 'acc-1', amount: 1, count: Number.NaN }, '$.count', 'expected integer'],
    ['Infinity for integer', { account_id: 'acc-1', amount: 1, count: Number.NEGATIVE_INFINITY }, '$.count', 'expected integer'],
  ])('rejects %s', (_label, args, path, reason) => {
    const error = catchValidation(paymentSchema, args as Record<string, unknown>)
    expect(error.path).toBe(path)
    expect(error.reason).toBe(reason)
  })

  it('never injects defaults into the arguments', () => {
    const schema: ToolParametersSchema = {
      type: 'object',
      properties: { region: { type: 'string', default: 'us-east-1' } },
    }
    const args: Record<string, unknown> = {}
    expect(() => validateToolArguments('t', schema, args)).not.toThrow()
    expect(args).toEqual({})
  })

  it('never includes the rejected value in the error message', () => {
    const schema: ToolParametersSchema = {
      type: 'object',
      properties: { token: { type: 'string', pattern: '^tok_' } },
    }
    const error = catchValidation(schema, { token: 'super-secret-value' })
    expect(error.message).not.toContain('super-secret-value')
    expect(`${error.reason}${error.path}`).not.toContain('super-secret-value')

    const enumError = catchValidation(paymentSchema, { account_id: 'acc-1', amount: 1, currency: 'SEKRET' })
    expect(enumError.message).not.toContain('SEKRET')
  })

  it('ignores unrecognized schema keywords from raw MCP JSON Schemas', () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: 'Payment',
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid', examples: ['x'] },
        meta: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      },
      required: ['id'],
      unevaluatedProperties: false,
    } as unknown as ToolParametersSchema
    expect(() => validateToolArguments('t', schema, { id: 'abc', meta: [1, 2] })).not.toThrow()
  })

  it('infers object validation when type is missing but properties or required are present', () => {
    const schema = {
      properties: { name: { type: 'string' } },
      required: ['name'],
    } as unknown as ToolParametersSchema
    const error = catchValidation(schema, {})
    expect(error.path).toBe('$.name')
    expect(error.reason).toBe('missing required parameter')
    expect(() => validateToolArguments('t', schema, { name: 'ok' })).not.toThrow()
  })

  it('infers array validation when type is missing but items is present', () => {
    const schema = {
      type: 'object',
      properties: { list: { items: { type: 'integer' } } },
    } as unknown as ToolParametersSchema
    const error = catchValidation(schema, { list: [1, 'two'] } as Record<string, unknown>)
    expect(error.path).toBe('$.list[1]')
    expect(error.reason).toBe('expected integer')
  })

  it('accepts anything when a subschema declares neither type nor structure', () => {
    const schema = {
      type: 'object',
      properties: { anything: { description: 'free-form' } },
    } as unknown as ToolParametersSchema
    expect(() => validateToolArguments('t', schema, { anything: { deeply: ['nested', 1] } })).not.toThrow()
  })

  it('rejects unsupported schema types', () => {
    const schema = {
      type: 'object',
      properties: { odd: { type: 'null' } },
    } as unknown as ToolParametersSchema
    const error = catchValidation(schema, { odd: 'x' })
    expect(error.path).toBe('$.odd')
    expect(error.reason).toContain('unsupported schema type')
  })

  it('reports root-level failures at path $', () => {
    const schema = { type: 'array', items: { type: 'string' } } as unknown as ToolParametersSchema
    const error = catchValidation(schema, { not: 'an array' })
    expect(error.path).toBe('$')
    expect(error.reason).toBe('expected array')
  })

  it('stops at the first failure', () => {
    const error = catchValidation(paymentSchema, { account_id: 42, amount: 'wrong', extra: true })
    // required passes (both present), then properties in declaration order.
    expect(error.path).toBe('$.account_id')
    expect(error.reason).toBe('expected string')
  })

  it('rejects a missing required parameter whose name collides with an Object.prototype member', () => {
    const schema: ToolParametersSchema = { type: 'object', required: ['toString'] }
    const error = catchValidation(schema, {})
    expect(error.path).toBe('$.toString')
    expect(error.reason).toBe('missing required parameter')
    // An own value with the colliding name still satisfies `required`.
    expect(() => validateToolArguments('t', schema, { toString: 'ok' })).not.toThrow()
  })

  it('skips absent optional properties whose names collide with Object.prototype members', () => {
    // Hoisted: TS refuses contextual typing for literal keys named constructor/hasOwnProperty/valueOf.
    const stringSchema: ToolParametersSchema = { type: 'string' }
    const schema: ToolParametersSchema = {
      type: 'object',
      properties: {
        constructor: stringSchema,
        hasOwnProperty: stringSchema,
        valueOf: stringSchema,
      },
    }
    // Absent keys must not resolve to the inherited prototype members.
    expect(() => validateToolArguments('t', schema, {})).not.toThrow()
    // An own value with the colliding name is still validated normally.
    expect(() => validateToolArguments('t', schema, { constructor: 'ok' })).not.toThrow()
    const error = catchValidation(schema, { constructor: 42 })
    expect(error.path).toBe('$.constructor')
    expect(error.reason).toBe('expected string')
  })
})

// --- Go byte-layout mirror (independent encoder used to verify byte compatibility) ---

function goEscape(encoded: string): string {
  return encoded.replace(/[<>&\u2028\u2029]/g, char => `\\u${char.codePointAt(0)!.toString(16).padStart(4, '0')}`)
}

function goMarshal(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return goEscape(JSON.stringify(value))
  // Go's strconv-backed float encoder keeps the sign of -0; JSON.stringify drops it.
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : JSON.stringify(value)
  if (typeof value === 'boolean') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(goMarshal).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')))
  return `{${keys.map(key => `${goEscape(JSON.stringify(key))}:${goMarshal(record[key])}`).join(',')}}`
}

class GoMirrorHasher {
  private readonly hash = createHash('sha256')

  u64(value: number | bigint): void {
    const buffer = Buffer.alloc(8)
    buffer.writeBigUInt64BE(BigInt.asUintN(64, BigInt(value)))
    this.hash.update(buffer)
  }

  str(value: string): void {
    const bytes = Buffer.from(value, 'utf8')
    this.u64(bytes.length)
    this.hash.update(bytes)
  }

  bool(value: boolean): void {
    this.u64(value ? 1 : 0)
  }

  f64bits(value: number): void {
    const buffer = Buffer.alloc(8)
    buffer.writeDoubleBE(value)
    this.hash.update(buffer)
  }

  digest(): string {
    return `sha256:${this.hash.digest('hex')}`
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function mirrorWriteSchema(hasher: GoMirrorHasher, schema: any): void {
  if (schema === undefined || schema === null) {
    hasher.bool(false)
    return
  }
  hasher.bool(true)
  hasher.str(typeof schema.type === 'string' ? schema.type : '')
  hasher.str(typeof schema.description === 'string' ? schema.description : '')
  const enumValues: unknown[] = Array.isArray(schema.enum) ? schema.enum : []
  hasher.u64(enumValues.length)
  for (const value of enumValues) hasher.str(goMarshal(value))
  const hasDefault = schema.default !== undefined && schema.default !== null
  hasher.bool(hasDefault)
  if (hasDefault) hasher.str(goMarshal(schema.default))
  for (const bound of [schema.minimum, schema.maximum]) {
    hasher.bool(typeof bound === 'number')
    if (typeof bound === 'number') hasher.f64bits(bound)
  }
  for (const limit of [schema.minLength, schema.maxLength, schema.minItems, schema.maxItems]) {
    hasher.bool(typeof limit === 'number')
    if (typeof limit === 'number') hasher.u64(Math.trunc(limit))
  }
  hasher.str(typeof schema.pattern === 'string' ? schema.pattern : '')
  hasher.bool(typeof schema.additionalProperties === 'boolean')
  if (typeof schema.additionalProperties === 'boolean') hasher.bool(schema.additionalProperties)
  const byUtf8 = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
  const required: string[] = Array.isArray(schema.required) ? [...schema.required].sort(byUtf8) : []
  hasher.u64(required.length)
  for (const name of required) hasher.str(name)
  const propertyNames = Object.keys(schema.properties ?? {}).sort(byUtf8)
  hasher.u64(propertyNames.length)
  for (const name of propertyNames) {
    hasher.str(name)
    mirrorWriteSchema(hasher, schema.properties[name])
  }
  mirrorWriteSchema(hasher, schema.items)
}

function mirrorToolSchemaHash(descriptor: ToolDescriptor): string {
  const hasher = new GoMirrorHasher()
  hasher.str('cube-agent-sdk-tool-schema-hash-v1')
  hasher.str(descriptor.name)
  hasher.str(descriptor.description)
  // Go's zero-value Risk is the empty string; TS spells it 'unspecified'.
  hasher.str(descriptor.risk === undefined || descriptor.risk === 'unspecified' ? '' : descriptor.risk)
  mirrorWriteSchema(hasher, descriptor.parameters)
  return hasher.digest()
}
/* eslint-enable @typescript-eslint/no-explicit-any */

describe('toolSchemaHash', () => {
  const richDescriptor: ToolDescriptor = {
    name: 'pay_invoice',
    description: 'Pays an invoice.',
    parameters: {
      type: 'object',
      description: 'payment arguments',
      properties: {
        zeta: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-z]+$' },
        alpha: { type: 'number', minimum: 0.5, maximum: 100 },
        count: { type: 'integer', enum: [1, 2, 3], default: 2 },
        mode: { type: 'string', enum: ['fast', 'slow', 'a<&>b'] },
        blob: { type: 'object', default: { b: 1, a: 'x<y' } },
        nested: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
            additionalProperties: false,
          },
        },
      },
      required: ['zeta', 'alpha'],
      additionalProperties: false,
    },
  }

  it('renders as sha256:<64 hex chars>', () => {
    expect(toolSchemaHash(richDescriptor)).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('returns an empty string when the descriptor has no parameters', () => {
    expect(toolSchemaHash({ name: 'no_args', description: 'none' })).toBe('')
  })

  it('is deterministic', () => {
    expect(toolSchemaHash(richDescriptor)).toBe(toolSchemaHash(structuredClone(richDescriptor)))
  })

  it('is insensitive to property and required declaration order', () => {
    const a: ToolDescriptor = {
      name: 't',
      description: 'd',
      parameters: {
        type: 'object',
        properties: { a: { type: 'string' }, b: { type: 'number' } },
        required: ['a', 'b'],
      },
    }
    const b: ToolDescriptor = {
      name: 't',
      description: 'd',
      parameters: {
        type: 'object',
        properties: { b: { type: 'number' }, a: { type: 'string' } },
        required: ['b', 'a'],
      },
    }
    expect(toolSchemaHash(a)).toBe(toolSchemaHash(b))
  })

  it('changes when name, description, or parameters change', () => {
    const base = toolSchemaHash(richDescriptor)
    expect(toolSchemaHash({ ...richDescriptor, name: 'other' })).not.toBe(base)
    expect(toolSchemaHash({ ...richDescriptor, description: 'other' })).not.toBe(base)
    const altered = structuredClone(richDescriptor)
    altered.parameters!.properties!['zeta']!.maxLength = 65
    expect(toolSchemaHash(altered)).not.toBe(base)
  })

  it('distinguishes an absent bound from a zero bound', () => {
    const withZero: ToolDescriptor = {
      name: 't',
      description: 'd',
      parameters: { type: 'object', properties: { n: { type: 'number', minimum: 0 } } },
    }
    const without: ToolDescriptor = {
      name: 't',
      description: 'd',
      parameters: { type: 'object', properties: { n: { type: 'number' } } },
    }
    expect(toolSchemaHash(withZero)).not.toBe(toolSchemaHash(without))
  })

  it('treats a null default like an absent default (Go nil semantics)', () => {
    const withNull: ToolDescriptor = {
      name: 't',
      description: 'd',
      parameters: { type: 'object', properties: { n: { type: 'string', default: null } } },
    }
    const without: ToolDescriptor = {
      name: 't',
      description: 'd',
      parameters: { type: 'object', properties: { n: { type: 'string' } } },
    }
    expect(toolSchemaHash(withNull)).toBe(toolSchemaHash(without))
  })

  it('hashes object enum/default values with sorted keys (Go json.Marshal map ordering)', () => {
    const keyOrderA: ToolDescriptor = {
      name: 't',
      description: 'd',
      parameters: { type: 'object', properties: { p: { type: 'object', default: { b: 2, a: 1 } } } },
    }
    const keyOrderB: ToolDescriptor = {
      name: 't',
      description: 'd',
      parameters: { type: 'object', properties: { p: { type: 'object', default: { a: 1, b: 2 } } } },
    }
    expect(toolSchemaHash(keyOrderA)).toBe(toolSchemaHash(keyOrderB))
  })

  it('hashes the descriptor risk field, with the second argument as an override', () => {
    const base = toolSchemaHash(richDescriptor)
    const viaField = toolSchemaHash({ ...richDescriptor, risk: 'write' })
    expect(viaField).not.toBe(base)
    // Descriptor field and legacy second argument produce identical bytes.
    expect(viaField).toBe(toolSchemaHash(richDescriptor, 'write'))
    // 'unspecified' maps to Go's empty-string zero value, same as absent.
    expect(toolSchemaHash({ ...richDescriptor, risk: 'unspecified' })).toBe(base)
    // An explicit second argument wins over the descriptor field.
    expect(toolSchemaHash({ ...richDescriptor, risk: 'read' }, 'write')).toBe(viaField)
  })

  it('matches the Go SDK byte layout (independent mirror encoder over node:crypto)', () => {
    expect(toolSchemaHash(richDescriptor)).toBe(mirrorToolSchemaHash(richDescriptor))
    const risky: ToolDescriptor = { ...structuredClone(richDescriptor), risk: 'destructive' }
    expect(toolSchemaHash(risky)).toBe(mirrorToolSchemaHash(risky))

    const minimal: ToolDescriptor = {
      name: 'echo',
      description: 'Echoes input.',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    }
    expect(toolSchemaHash(minimal)).toBe(mirrorToolSchemaHash(minimal))

    const unicode: ToolDescriptor = {
      name: 'übersetzen',
      description: 'Translates 文字 → text.',
      parameters: {
        type: 'object',
        properties: { '𝒳-astral': { type: 'string' }, 'ﬀ-ligature': { type: 'string' } },
        required: ['𝒳-astral', 'ﬀ-ligature'],
      },
    }
    expect(toolSchemaHash(unicode)).toBe(mirrorToolSchemaHash(unicode))
  })

  it('pins the exact Go json.Marshal bytes for control chars, HTML escapes, and -0', () => {
    // Byte-for-byte expectations from Go 1.22+ encoding/json.Marshal (the Go
    // SDK's writeToolSchemaHashAny path, default HTML escaping): \b and \f
    // keep their short escapes, other control chars become \u00xx; <, >, &
    // become \u003c/\u003e/\u0026; U+2028/U+2029 are escaped; a literal
    // backslash before 'b' stays \\b, and float64 negative zero keeps its sign.
    const enumStrings = ['a\bb\fc', 'x<y>&z', '\u0001\u001f', 'p\u2028q\u2029r', 'q\\b']
    const expectedMarshaled = [
      '"a\\bb\\fc"',
      '"x\\u003cy\\u003e\\u0026z"',
      '"\\u0001\\u001f"',
      '"p\\u2028q\\u2029r"',
      '"q\\\\b"',
    ]
    const descriptor: ToolDescriptor = {
      name: 't',
      description: '',
      parameters: { type: 'string', enum: enumStrings, default: -0 },
    }

    // Hand-rolled Go byte layout with the expected serializations hard-coded,
    // so this cannot share an escaping blind spot with the implementation.
    const hasher = new GoMirrorHasher()
    hasher.str('cube-agent-sdk-tool-schema-hash-v1')
    hasher.str('t') // name
    hasher.str('') // description
    hasher.str('') // risk
    hasher.bool(true) // parameters present
    hasher.str('string') // type
    hasher.str('') // schema description
    hasher.u64(expectedMarshaled.length)
    for (const bytes of expectedMarshaled) hasher.str(bytes)
    hasher.bool(true) // default present
    hasher.str('-0')
    for (let i = 0; i < 6; i++) hasher.bool(false) // minimum/maximum/minLength/maxLength/minItems/maxItems
    hasher.str('') // pattern
    hasher.bool(false) // additionalProperties absent
    hasher.u64(0) // required
    hasher.u64(0) // properties
    hasher.bool(false) // items absent

    expect(toolSchemaHash(descriptor)).toBe(hasher.digest())
  })
})
