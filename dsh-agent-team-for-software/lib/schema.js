/** Dependency-free validator for the JSON Schema subset used by team role outputs. */

/** @param {unknown} value */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} left @param {unknown} right */
function sameJsonValue(left, right) {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => sameJsonValue(item, right[index]))
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    return leftKeys.length === rightKeys.length
      && leftKeys.every(key => Object.hasOwn(right, key) && sameJsonValue(left[key], right[key]))
  }
  return false
}

function matchesType(schemaType, value) {
  switch (schemaType) {
    case 'object':
      return isPlainObject(value)
    case 'array':
      return Array.isArray(value)
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    default:
      return false
  }
}

/**
 * Validate a JSON value against the raw JSON Schema subset accepted by DSH
 * structured subagent outputs. Returns a list of human-readable violations.
 * @param {Record<string, any>} schema
 * @param {unknown} value
 * @param {string} [path]
 * @returns {string[]}
 */
export function validateSchemaValue(schema, value, path = '$') {
  /** @type {string[]} */
  const violations = []
  if (!isPlainObject(schema)) {
    violations.push(`${path}: schema must be an object`)
    return violations
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((branch) => validateSchemaValue(branch, value, path).length === 0)
    if (matches.length !== 1) {
      violations.push(`${path}: expected exactly one matching union branch, got ${matches.length}`)
    }
    return violations
  }
  if (Object.hasOwn(schema, 'const') && !sameJsonValue(value, schema.const)) {
    violations.push(`${path}: expected constant ${JSON.stringify(schema.const)}`)
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((allowed) => sameJsonValue(value, allowed))) {
    violations.push(`${path}: expected one of ${JSON.stringify(schema.enum)}`)
  }
  if (typeof schema.type === 'string' && !matchesType(schema.type, value)) {
    violations.push(`${path}: expected ${schema.type}`)
    return violations
  }
  if (schema.type === 'object' && isPlainObject(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) violations.push(`${path}.${key}: required property is missing`)
    }
    const properties = isPlainObject(schema.properties) ? schema.properties : {}
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) violations.push(`${path}.${key}: additional property is not allowed`)
      }
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.hasOwn(value, key)) {
        violations.push(...validateSchemaValue(propertySchema, value[key], `${path}.${key}`))
      }
    }
  }
  if (schema.type === 'array' && Array.isArray(value) && isPlainObject(schema.items)) {
    value.forEach((item, index) => {
      violations.push(...validateSchemaValue(schema.items, item, `${path}[${index}]`))
    })
  }
  return violations
}
