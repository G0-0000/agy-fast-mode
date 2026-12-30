/**
 * JSON Schema subset matcher and mustache template detector.
 * Adapted from jlon/pi-harnessmm src/bank.ts (schemaMatches),
 * enhanced to report the failing JSON pointer path.
 */
import { isDeepStrictEqual } from "node:util";

export interface SchemaResult {
  ok: boolean;
  error?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveRef(ref: string, root: Record<string, unknown>): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let target: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isPlainObject(target) || !Object.hasOwn(target, key)) return undefined;
    target = target[key];
  }
  return target;
}

export function schemaMatches(
  value: unknown,
  schema: unknown,
  root: Record<string, unknown> = isPlainObject(schema) ? schema : {},
  depth = 0,
  pointer = "$",
): SchemaResult {
  if (!isPlainObject(schema)) return { ok: true };
  if (depth > 16) return { ok: false, error: `${pointer}: schema nesting limit exceeded` };

  if (typeof schema.$ref === "string") {
    const target = resolveRef(schema.$ref, root);
    if (target === undefined) return { ok: false, error: `${pointer}: unresolved $ref ${schema.$ref}` };
    return schemaMatches(value, target, root, depth + 1, pointer);
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((item: unknown) => isDeepStrictEqual(item, value))) {
    return { ok: false, error: `${pointer}: value not in enum ${JSON.stringify(schema.enum)}` };
  }
  if (Object.hasOwn(schema, "const") && !isDeepStrictEqual(schema.const, value)) {
    return { ok: false, error: `${pointer}: expected const ${JSON.stringify(schema.const)}` };
  }
  if (Array.isArray(schema.allOf)) {
    for (const item of schema.allOf) {
      const r = schemaMatches(value, item, root, depth + 1, pointer);
      if (!r.ok) return r;
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some((item: unknown) => schemaMatches(value, item, root, depth + 1, pointer).ok);
    if (!matched) return { ok: false, error: `${pointer}: did not match anyOf branch` };
  }
  if (Array.isArray(schema.oneOf)) {
    const count = schema.oneOf.filter((item: unknown) => schemaMatches(value, item, root, depth + 1, pointer).ok).length;
    if (count !== 1) return { ok: false, error: `${pointer}: expected 1 matching oneOf branch, got ${count}` };
  }

  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const intOk = actual === "number" && Number.isSafeInteger(value) && types.includes("integer");
    if (!types.includes(actual) && !intOk) {
      return { ok: false, error: `${pointer}: expected type ${types.join("|")}, got ${actual}` };
    }
  }

  if (actual === "number") {
    const num = value as number;
    if (!Number.isFinite(num)) return { ok: false, error: `${pointer}: number must be finite` };
    if (Number.isInteger(num) && !Number.isSafeInteger(num)) return { ok: false, error: `${pointer}: unsafe integer` };
    if (typeof schema.minimum === "number" && num < schema.minimum) {
      return { ok: false, error: `${pointer}: ${num} < minimum ${schema.minimum}` };
    }
    if (typeof schema.maximum === "number" && num > schema.maximum) {
      return { ok: false, error: `${pointer}: ${num} > maximum ${schema.maximum}` };
    }
  } else if (actual === "string") {
    const text = value as string;
    if (text.includes("\0")) return { ok: false, error: `${pointer}: string contains NUL byte` };
    if (typeof schema.minLength === "number" && text.length < schema.minLength) {
      return { ok: false, error: `${pointer}: string length ${text.length} < minLength ${schema.minLength}` };
    }
    if (typeof schema.maxLength === "number" && text.length > schema.maxLength) {
      return { ok: false, error: `${pointer}: string length ${text.length} > maxLength ${schema.maxLength}` };
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(text)) {
          return { ok: false, error: `${pointer}: string does not match pattern ${schema.pattern}` };
        }
      } catch {
        return { ok: false, error: `${pointer}: invalid schema regex pattern` };
      }
    }
  } else if (actual === "array") {
    const items = value as unknown[];
    if (typeof schema.minItems === "number" && items.length < schema.minItems) {
      return { ok: false, error: `${pointer}: array length ${items.length} < minItems ${schema.minItems}` };
    }
    if (typeof schema.maxItems === "number" && items.length > schema.maxItems) {
      return { ok: false, error: `${pointer}: array length ${items.length} > maxItems ${schema.maxItems}` };
    }
    if (schema.items !== undefined) {
      for (let i = 0; i < items.length; i++) {
        const r = schemaMatches(items[i], schema.items, root, depth + 1, `${pointer}[${i}]`);
        if (!r.ok) return r;
      }
    }
  } else if (actual === "object") {
    const record = value as Record<string, unknown>;
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (typeof req === "string" && !Object.hasOwn(record, req)) {
          return { ok: false, error: `${pointer}: missing required property '${req}'` };
        }
      }
    }
    for (const [key, item] of Object.entries(record)) {
      const childPtr = `${pointer}.${key}`;
      if (Object.hasOwn(properties, key)) {
        const r = schemaMatches(item, properties[key], root, depth + 1, childPtr);
        if (!r.ok) return r;
      } else if (schema.additionalProperties === false) {
        return { ok: false, error: `${pointer}: unexpected property '${key}'` };
      } else if (isPlainObject(schema.additionalProperties)) {
        const r = schemaMatches(item, schema.additionalProperties, root, depth + 1, childPtr);
        if (!r.ok) return r;
      }
    }
  }

  return { ok: true };
}

function sanitizeSchemaNode(node: unknown, isRoot: boolean): Record<string, unknown> {
  if (!isPlainObject(node)) {
    return isRoot ? { type: "object", properties: {} } : { type: "string" };
  }
  const out: Record<string, unknown> = structuredClone(node);

  if (Array.isArray(out.type)) {
    const first = out.type.find((t): t is string => typeof t === "string" && t !== "null");
    out.type = first ?? "string";
  } else if (out.type !== undefined && typeof out.type !== "string") {
    out.type = "string";
  }

  if (Array.isArray(out.required)) {
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const item of out.required) {
      if (typeof item !== "string") continue;
      if (isRoot && item === "toolSummary") continue;
      if (!seen.has(item)) {
        seen.add(item);
        deduped.push(item);
      }
    }
    out.required = deduped;
  }

  if (isPlainObject(out.properties)) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(out.properties)) {
      if (isRoot && k === "toolSummary") continue;
      const sanitized = sanitizeSchemaNode(v, false);
      if (typeof sanitized.type !== "string") {
        sanitized.type = "string";
      }
      props[k] = sanitized;
    }
    out.properties = props;
  }

  if (out.items !== undefined) {
    out.items = sanitizeSchemaNode(out.items, false);
  }

  if (isRoot && out.additionalProperties === false) {
    delete out.additionalProperties;
  }

  return out;
}

/**
 * Normalize a remote/external MCP tool inputSchema for Antigravity host hygiene:
 * - Removes top-level toolSummary from properties/required (host injects it)
 * - Removes top-level additionalProperties: false
 * - Folds array `type` unions to a scalar string and deduplicates `required`
 */
export function sanitizeSchemaForHost(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const out = sanitizeSchemaNode(raw, true);
  if (typeof out.type !== "string") out.type = "object";
  return out;
}

const MUSTACHE_RE = /\{\{[^{}\r\n]{1,120}\}\}/;

/**
 * Reject unresolved {{...}} mustache placeholders inside run_plan literal args.
 * Intentionally allows shell ${VAR} so bash commands keep working.
 */
export function findUnresolvedTemplate(value: unknown, pointer = "$"): string | null {
  if (typeof value === "string") {
    const m = MUSTACHE_RE.exec(value);
    if (m) return `${pointer}: unresolved template placeholder '${m[0]}' (run_plan uses literal args and guards, not interpolation)`;
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findUnresolvedTemplate(value[i], `${pointer}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      const hit = findUnresolvedTemplate(v, `${pointer}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}
