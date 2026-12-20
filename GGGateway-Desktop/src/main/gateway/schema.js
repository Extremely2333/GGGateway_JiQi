'use strict';
// GeminiToolSchemaCleaner — normalizes JSON Schema for Gemini function declarations.
// Port of GeminiToolSchemaCleaner in APIConverters.swift.

const MAX_DEPTH = 24;
const MAX_EXPANDED_NODES = 4096;
const UNSUPPORTED_KEYS = new Set([
  '$schema', '$defs', 'definitions', '$id', '$comment', 'strict',
  'additionalItems', 'additionalProperties', 'contains', 'patternProperties',
  'dependencies', 'propertyNames', 'if', 'then', 'else',
  'contentEncoding', 'contentMediaType', 'example', 'examples',
  'readOnly', 'writeOnly', 'title', 'const',
]);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function collectDefs(value, depth, defs) {
  if (depth > MAX_DEPTH || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectDefs(item, depth + 1, defs);
    return;
  }
  if (!isObj(value)) return;
  for (const key of ['$defs', 'definitions']) {
    if (isObj(value[key])) {
      for (const [name, defVal] of Object.entries(value[key])) {
        if (!(name in defs)) defs[name] = defVal;
      }
    }
  }
  for (const [k, v] of Object.entries(value)) {
    if (k === '$defs' || k === 'definitions') continue;
    collectDefs(v, depth + 1, defs);
  }
}

function isNullType(v) {
  return typeof v === 'string' && v.trim().toLowerCase() === 'null';
}

function uppercaseType(raw) {
  const lower = String(raw).trim().toLowerCase();
  if (['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(lower)) return lower.toUpperCase();
  return null;
}

function normalizeType(raw) {
  if (typeof raw === 'string') return uppercaseType(raw);
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item.toLowerCase() !== 'null') {
        const mapped = uppercaseType(item);
        if (mapped) return mapped;
      }
    }
    if (raw.some(isNullType)) return 'NULL';
  }
  return null;
}

function resolveRefs(obj, defs, visited, remaining) {
  let ref;
  while ((ref = obj.$ref) !== undefined) {
    delete obj.$ref;
    if (typeof ref !== 'string') return;
    const name = ref.trim().split('/').pop() || ref;
    if (remaining.n <= 0 || visited.size >= MAX_DEPTH || !name || visited.has(name) || !isObj(defs[name])) return;
    visited.add(name);
    remaining.n -= 1;
    const resolved = Object.assign({}, defs[name], obj);
    for (const k of Object.keys(obj)) delete obj[k];
    Object.assign(obj, resolved);
  }
}

function mergeAllOfFields(schema, fields) {
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'properties' && isObj(value)) {
      const combined = Object.assign({}, isObj(schema[key]) ? schema[key] : {});
      for (const [propName, propVal] of Object.entries(value)) {
        if (propName in combined && isObj(combined[propName]) && isObj(propVal)) {
          const merged = Object.assign({}, combined[propName], propVal);
          for (const k of Object.keys(combined[propName])) delete combined[propName][k];
          Object.assign(combined[propName], merged);
        } else if (!(propName in combined)) {
          combined[propName] = propVal;
        }
      }
      schema[key] = combined;
    } else if (key === 'items') {
      if (isObj(schema[key]) && isObj(value)) {
        for (const [k, v] of Object.entries(value)) {
          if (!(k in schema[key])) schema[key][k] = v;
        }
      } else if (schema[key] === undefined) {
        schema[key] = value;
      }
    } else if (key === 'required' || key === 'propertyOrdering') {
      if (!Array.isArray(value)) continue;
      const combined = Array.isArray(schema[key]) ? schema[key].slice() : [];
      const known = new Set(combined.filter((x) => typeof x === 'string'));
      for (const name of value) {
        if (typeof name === 'string' && !known.has(name)) { known.add(name); combined.push(name); }
      }
      schema[key] = combined;
    } else if (schema[key] === undefined) {
      schema[key] = value;
    }
  }
}

function mergeUnionOrAllOf(obj, key, mergeAll, depth, defs, visited, remaining) {
  if (!Array.isArray(obj[key])) return;
  const options = obj[key];
  delete obj[key];
  if (mergeAll) {
    for (const option of options) {
      if (remaining.n <= 0) break;
      const cleaned = cleanNode(option, depth + 1, defs, visited, remaining, false);
      if (isObj(cleaned)) mergeAllOfFields(obj, cleaned);
    }
    return;
  }
  const alternatives = [];
  for (const option of options) {
    if (remaining.n <= 0) break;
    if (isObj(option) && option.type !== undefined && isNullType(option.type)) {
      obj.nullable = true;
      continue;
    }
    const cleaned = cleanNode(option, depth + 1, defs, visited, remaining, true);
    if (isObj(cleaned) && cleaned.type !== undefined && isNullType(cleaned.type)) {
      obj.nullable = true;
    } else if (isObj(cleaned)) {
      alternatives.push(cleaned);
    }
  }
  if (alternatives.length > 1 && key === 'anyOf') {
    obj[key] = alternatives;
  } else if (alternatives.length && isObj(alternatives[0])) {
    mergeAllOfFields(obj, alternatives[0]);
  }
}

function cleanNode(value, depth, defs, visited, remaining, filterRequired = true) {
  if (depth > MAX_DEPTH || remaining.n <= 0) return {};
  remaining.n -= 1;
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      if (remaining.n <= 0) break;
      out.push(cleanNode(item, depth + 1, defs, visited, remaining));
    }
    return out;
  }
  if (!isObj(value)) return value;
  const obj = value;
  const branch = new Set(visited);
  resolveRefs(obj, defs, branch, remaining);

  if (obj.property_ordering !== undefined) {
    if (!Array.isArray(obj.propertyOrdering)) obj.propertyOrdering = obj.property_ordering;
    delete obj.property_ordering;
  }

  if (obj.type !== undefined) {
    if (Array.isArray(obj.type) && obj.type.some(isNullType)) obj.nullable = true;
    const normalized = normalizeType(obj.type);
    if (normalized) obj.type = normalized; else delete obj.type;
  }

  if (isObj(obj.properties)) {
    const cleanedProps = {};
    for (const k of Object.keys(obj.properties).sort()) {
      if (remaining.n <= 0) break;
      cleanedProps[k] = cleanNode(obj.properties[k], depth + 1, defs, branch, remaining);
    }
    obj.properties = cleanedProps;
  } else {
    delete obj.properties;
  }

  if (obj.items !== undefined) {
    obj.items = cleanNode(obj.items, depth + 1, defs, branch, remaining);
  }

  mergeUnionOrAllOf(obj, 'allOf', true, depth, defs, branch, remaining);
  mergeUnionOrAllOf(obj, 'anyOf', false, depth, defs, branch, remaining);
  mergeUnionOrAllOf(obj, 'oneOf', false, depth, defs, branch, remaining);

  if (obj.type === undefined) {
    if (obj.properties !== undefined) obj.type = 'OBJECT';
    else if (obj.items !== undefined) obj.type = 'ARRAY';
  }
  if (obj.type === 'OBJECT' && obj.properties === undefined) obj.properties = {};
  if (obj.type === 'ARRAY' && obj.items === undefined) obj.items = {};

  if (filterRequired && Array.isArray(obj.required) && isObj(obj.properties)) {
    const filtered = obj.required.filter((item) => typeof item === 'string' && obj.properties[item] !== undefined);
    if (filtered.length) obj.required = filtered; else delete obj.required;
  }

  delete obj.$ref;
  for (const k of UNSUPPORTED_KEYS) delete obj[k];
  return obj;
}

function clean(value) {
  const defs = {};
  collectDefs(value, 0, defs);
  const remaining = { n: MAX_EXPANDED_NODES };
  return cleanNode(JSON.parse(JSON.stringify(value)), 0, defs, new Set(), remaining);
}

module.exports = { clean };
