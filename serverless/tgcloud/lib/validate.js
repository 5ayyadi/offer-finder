// A small JSON-schema checker for LLM output: the subset our two schemas use
// (type incl. null unions, enum, properties/required, items, minimum/maximum).
// Like the pydantic models it replaces, properties the schema doesn't know are
// dropped rather than rejected. Returns the cleaned value or throws.

export class ValidationError extends Error {
  constructor(errors) {
    super(`invalid response: ${errors.join('; ')}`);
    this.errors = errors;
  }
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

const matches = (type, value) => type === typeOf(value) || (type === 'number' && typeOf(value) === 'integer');

function check(schema, value, path, errors) {
  const at = path || '(root)';
  const types = [].concat(schema.type ?? []);
  if (types.length && !types.some((t) => matches(t, value))) {
    errors.push(`${at}: must be ${types.join(' or ')}`);
    return value;
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: must be one of ${schema.enum.join(', ')}`);
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: must be at most ${schema.maximum}`);
  }
  if (Array.isArray(value) && schema.items) {
    return value.map((item, i) => check(schema.items, item, `${path}[${i}]`, errors));
  }
  if (typeOf(value) === 'object' && schema.properties) {
    const cleaned = {};
    for (const [key, sub] of Object.entries(schema.properties)) {
      const keyPath = path ? `${path}.${key}` : key;
      if (value[key] === undefined) {
        if (schema.required?.includes(key)) errors.push(`${keyPath}: required`);
      } else {
        cleaned[key] = check(sub, value[key], keyPath, errors);
      }
    }
    return cleaned;
  }
  return value;
}

export function validate(schema, value) {
  const errors = [];
  const cleaned = check(schema, value, '', errors);
  if (errors.length) throw new ValidationError(errors);
  return cleaned;
}
