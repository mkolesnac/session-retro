/**
 * A small JSON Schema checker for the settings file's schema — the subset
 * schema/session-retro.schema.json uses: type (one or a list), properties,
 * required, additionalProperties (false or a schema), propertyNames, items,
 * enum, const, pattern, minLength, minimum, maximum, minItems, maxItems,
 * minProperties, anyOf, oneOf and local $ref (#/$defs/…). The plugin carries no
 * validator dependency; anything the schema adds beyond this subset must be
 * added here, and the schema test fails on an unsupported keyword.
 *
 * Errors name the key by its dotted path (`runManifests[0]`), so a
 * skill or an owner can find it in session-retro.json.
 */

export const SUPPORTED_KEYWORDS = new Set([
  '$schema', '$id', '$defs', '$ref', 'title', 'description', 'default',
  'type', 'properties', 'required', 'additionalProperties', 'propertyNames', 'items',
  'enum', 'const', 'pattern', 'minLength', 'minimum', 'maximum', 'minItems', 'maxItems',
  'minProperties', 'anyOf', 'oneOf',
]);

export function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function typeMatches(value, type) {
  const actual = typeOf(value);
  const types = Array.isArray(type) ? type : [type];
  return types.some((t) => t === actual || (t === 'number' && actual === 'integer'));
}

export function joinPath(base, key) {
  if (typeof key === 'number') return `${base}[${key}]`;
  const safe = /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(key) ? key : JSON.stringify(key);
  return base ? `${base}.${safe}` : safe;
}

/** Follows a local `$ref` (`#/$defs/name`) to its schema, keeping sibling keywords. */
export function deref(schema, root) {
  let current = schema;
  const seen = new Set();
  while (current && current.$ref) {
    if (seen.has(current.$ref)) throw new Error(`schema: $ref cycle at ${current.$ref}`);
    seen.add(current.$ref);
    if (!current.$ref.startsWith('#/')) throw new Error(`schema: only local $ref is supported (${current.$ref})`);
    let target = root;
    for (const part of current.$ref.slice(2).split('/')) {
      target = target?.[part];
    }
    if (!target) throw new Error(`schema: $ref ${current.$ref} does not resolve`);
    const { $ref, ...siblings } = current;
    current = { ...target, ...siblings };
  }
  return current;
}

/** Every keyword the schema uses that this checker does not understand. */
export function unsupportedKeywords(schema) {
  const found = new Set();
  const walk = (node, inMap) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    if (inMap) {
      for (const child of Object.values(node)) walk(child, false);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (!SUPPORTED_KEYWORDS.has(key)) found.add(key);
      if (key === 'properties' || key === '$defs') walk(value, true);
      else if (key === 'anyOf' || key === 'oneOf') value.forEach((v) => walk(v, false));
      else if (['items', 'additionalProperties', 'propertyNames'].includes(key)) walk(value, false);
    }
  };
  walk(schema, false);
  return [...found].sort();
}

function describeType(type) {
  return Array.isArray(type) ? type.join(' or ') : type;
}

/**
 * Validates `value` against `schema`; returns [{ path, message }], empty when valid.
 */
export function validate(value, schema, root = schema, path = '') {
  const s = deref(schema, root);
  const errors = [];
  const at = path || '(settings)';

  if (s.anyOf || s.oneOf) {
    const branches = s.anyOf || s.oneOf;
    const results = branches.map((b) => validate(value, b, root, path));
    const passing = results.filter((r) => r.length === 0).length;
    if (s.oneOf && passing > 1) errors.push({ path: at, message: 'matches more than one allowed form' });
    if (passing === 0) {
      // Report the branch whose type fits the value: its errors say what is wrong.
      const fitting = branches.findIndex((b) => {
        const d = deref(b, root);
        return d.type === undefined || typeMatches(value, d.type);
      });
      if (fitting >= 0) errors.push(...results[fitting]);
      else {
        const allowed = branches.map((b) => describeType(deref(b, root).type)).join(', ');
        errors.push({ path: at, message: `expected ${allowed}, got ${typeOf(value)}` });
      }
    }
  }

  if (s.type !== undefined && !typeMatches(value, s.type)) {
    errors.push({ path: at, message: `expected ${describeType(s.type)}, got ${typeOf(value)}` });
    return errors;
  }
  if (s.const !== undefined && JSON.stringify(value) !== JSON.stringify(s.const)) {
    errors.push({ path: at, message: `must be ${JSON.stringify(s.const)}` });
  }
  if (s.enum && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push({ path: at, message: `must be one of ${s.enum.map((e) => JSON.stringify(e)).join(', ')}, got ${JSON.stringify(value)}` });
  }

  if (typeof value === 'string') {
    if (s.minLength !== undefined && value.length < s.minLength) {
      errors.push({ path: at, message: s.minLength === 1 ? 'must not be empty' : `must be at least ${s.minLength} characters` });
    }
    if (s.pattern !== undefined && !new RegExp(s.pattern, 'u').test(value)) {
      errors.push({ path: at, message: `${JSON.stringify(value)} does not match ${s.pattern}` });
    }
  }
  if (typeof value === 'number') {
    if (s.minimum !== undefined && value < s.minimum) errors.push({ path: at, message: `must be at least ${s.minimum}` });
    if (s.maximum !== undefined && value > s.maximum) errors.push({ path: at, message: `must be at most ${s.maximum}` });
  }

  if (Array.isArray(value)) {
    if (s.minItems !== undefined && value.length < s.minItems) errors.push({ path: at, message: `needs at least ${s.minItems} item(s)` });
    if (s.maxItems !== undefined && value.length > s.maxItems) errors.push({ path: at, message: `takes at most ${s.maxItems} item(s)` });
    if (s.items) value.forEach((item, i) => errors.push(...validate(item, s.items, root, joinPath(path, i))));
  }

  if (typeOf(value) === 'object') {
    const props = s.properties || {};
    for (const key of s.required || []) {
      if (!(key in value)) errors.push({ path: joinPath(path, key), message: 'required key missing' });
    }
    if (s.minProperties !== undefined && Object.keys(value).length < s.minProperties) {
      errors.push({ path: at, message: `needs at least ${s.minProperties} entr${s.minProperties === 1 ? 'y' : 'ies'}` });
    }
    for (const [key, child] of Object.entries(value)) {
      const childPath = joinPath(path, key);
      if (s.propertyNames) {
        for (const e of validate(key, s.propertyNames, root, childPath)) {
          errors.push({ path: childPath, message: `invalid name: ${e.message}` });
        }
      }
      if (key in props) {
        errors.push(...validate(child, props[key], root, childPath));
      } else if (s.additionalProperties === false) {
        const known = Object.keys(props).filter((k) => k !== '$schema');
        errors.push({ path: childPath, message: `unknown key (allowed here: ${known.join(', ')})` });
      } else if (s.additionalProperties && typeof s.additionalProperties === 'object') {
        errors.push(...validate(child, s.additionalProperties, root, childPath));
      }
    }
  }
  return errors;
}

/**
 * A deep copy of `value` with every absent property that has a `default` in the
 * schema filled in, recursively (into objects, arrays, and the anyOf branch whose
 * type fits). Run it on a value that validated.
 */
export function applyDefaults(value, schema, root = schema) {
  let s = deref(schema, root);
  if (s.anyOf || s.oneOf) {
    const branch = (s.anyOf || s.oneOf).map((b) => deref(b, root)).find((b) => b.type === undefined || typeMatches(value, b.type));
    if (!branch) return structuredClone(value);
    s = branch;
  }
  if (Array.isArray(value)) {
    return s.items ? value.map((item) => applyDefaults(item, s.items, root)) : structuredClone(value);
  }
  if (typeOf(value) !== 'object') return structuredClone(value);
  const out = {};
  const props = s.properties || {};
  for (const [key, child] of Object.entries(value)) {
    if (key in props) out[key] = applyDefaults(child, props[key], root);
    else if (s.additionalProperties && typeof s.additionalProperties === 'object') out[key] = applyDefaults(child, s.additionalProperties, root);
    else out[key] = structuredClone(child);
  }
  for (const [key, propSchema] of Object.entries(props)) {
    if (key in out) continue;
    const d = propSchema.default !== undefined ? propSchema.default : deref(propSchema, root).default;
    if (d !== undefined) out[key] = applyDefaults(structuredClone(d), propSchema, root);
  }
  return out;
}
