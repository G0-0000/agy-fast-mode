/**
 * Deterministic closed-set guard evaluation over UnifiedReceipt.
 * Adapted from jlon/pi-harnessmm src/guard.ts (localGuard).
 *
 * Preserves the distinction between:
 *   - known: true,  eligible: true   -> guard satisfied, commit step
 *   - known: true,  eligible: false  -> evidence says no (definite negative)
 *   - known: false, eligible: false  -> invalid guard or unreadable evidence (fail closed)
 */
import { isDeepStrictEqual } from "node:util";
import type { GuardSpec, GuardVerdict, UnifiedReceipt } from "./types.ts";

export const ALLOWED_GUARD_KEYS = new Set([
  "ok",
  "return_code",
  "stdout_contains",
  "stdout_not_contains",
  "stdout_equals",
  "stderr_empty",
  "json_equals",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate a guard spec statically during plan pre-flight. */
export function validateGuardSpec(guard: unknown): { ok: boolean; error?: string } {
  if (!isPlainObject(guard)) return { ok: false, error: "guard must be a non-null JSON object" };
  const keys = Object.keys(guard);
  if (keys.length === 0) return { ok: false, error: "guard must declare at least one condition" };
  for (const key of keys) {
    if (!ALLOWED_GUARD_KEYS.has(key)) {
      return { ok: false, error: `unsupported guard key '${key}'` };
    }
    const val = guard[key];
    if (key === "ok" || key === "stderr_empty") {
      if (typeof val !== "boolean") return { ok: false, error: `guard.${key} must be a boolean` };
    } else if (key === "return_code") {
      if (!Number.isSafeInteger(val)) return { ok: false, error: "guard.return_code must be a safe integer" };
    } else if (key === "stdout_contains" || key === "stdout_not_contains") {
      if (typeof val !== "string" || val.length === 0) {
        return { ok: false, error: `guard.${key} must be a non-empty string` };
      }
    } else if (key === "stdout_equals") {
      if (typeof val !== "string") return { ok: false, error: "guard.stdout_equals must be a string" };
    } else if (key === "json_equals") {
      if (!isPlainObject(val)) {
        return { ok: false, error: "guard.json_equals must be an object with 'expectedJson' or 'value' (and optional 'path': string[])" };
      }
      const hasVal = Object.hasOwn(val, "value");
      const hasExpectedJson = Object.hasOwn(val, "expectedJson");
      if (!hasVal && !hasExpectedJson) {
        return { ok: false, error: "guard.json_equals must specify 'expectedJson' or 'value'" };
      }
      if (hasExpectedJson) {
        if (typeof val.expectedJson !== "string") {
          return { ok: false, error: "guard.json_equals.expectedJson must be a JSON string" };
        }
        try {
          JSON.parse(val.expectedJson);
        } catch {
          return { ok: false, error: "guard.json_equals.expectedJson must be valid JSON" };
        }
      }
      if (Object.hasOwn(val, "path")) {
        if (!Array.isArray(val.path) || val.path.some((seg) => typeof seg !== "string")) {
          return { ok: false, error: "guard.json_equals.path must be an array of strings" };
        }
      }
      const extra = Object.keys(val).filter((k) => k !== "path" && k !== "value" && k !== "expectedJson");
      if (extra.length > 0) {
        return { ok: false, error: `guard.json_equals has unexpected key(s): ${extra.join(", ")}` };
      }
    }
  }
  return { ok: true };
}

function resolveJsonPath(root: unknown, segments: string[]): { found: boolean; value?: unknown } {
  let cur: unknown = root;
  for (const seg of segments) {
    if (Array.isArray(cur)) {
      if (!/^(?:0|[1-9]\d*)$/.test(seg)) return { found: false };
      const idx = Number(seg);
      if (idx < 0 || idx >= cur.length) return { found: false };
      cur = cur[idx];
    } else if (isPlainObject(cur)) {
      if (!Object.hasOwn(cur, seg)) return { found: false };
      cur = cur[seg];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: cur };
}

export function localGuard(guard: GuardSpec | unknown, receipt: UnifiedReceipt | null | undefined): GuardVerdict {
  const valid = validateGuardSpec(guard);
  if (!valid.ok) return { known: false, eligible: false, reason: `invalid_guard: ${valid.error}` };
  if (!receipt || typeof receipt !== "object") {
    return { known: false, eligible: false, reason: "missing_receipt" };
  }

  const g = guard as Record<string, unknown>;
  const fields: Record<string, unknown> = {};

  for (const [key, expected] of Object.entries(g)) {
    if (key === "ok") {
      if (typeof receipt.ok !== "boolean") return { known: false, eligible: false, reason: "missing_ok" };
      fields.ok = receipt.ok;
      if (receipt.ok !== expected) {
        return { known: true, eligible: false, reason: `ok=${receipt.ok} != ${expected}`, fields };
      }
    } else if (key === "return_code") {
      if (!Number.isSafeInteger(receipt.return_code)) {
        return { known: false, eligible: false, reason: "missing_return_code" };
      }
      fields.return_code = receipt.return_code;
      if (receipt.return_code !== expected) {
        return { known: true, eligible: false, reason: `return_code=${receipt.return_code} != ${expected}`, fields };
      }
    } else if (key === "stdout_contains") {
      if (typeof receipt.stdout !== "string") {
        return { known: false, eligible: false, reason: "missing_stdout" };
      }
      const matched = receipt.stdout.includes(expected as string);
      fields.stdout_contains = matched;
      if (!matched) {
        return { known: true, eligible: false, reason: "stdout_contains_false", fields };
      }
    } else if (key === "stdout_not_contains") {
      if (typeof receipt.stdout !== "string") {
        return { known: false, eligible: false, reason: "missing_stdout" };
      }
      const absent = !receipt.stdout.includes(expected as string);
      fields.stdout_not_contains = absent;
      if (!absent) {
        return { known: true, eligible: false, reason: "stdout_not_contains_false", fields };
      }
    } else if (key === "stdout_equals") {
      if (typeof receipt.stdout !== "string") {
        return { known: false, eligible: false, reason: "missing_stdout" };
      }
      const matched = receipt.stdout === expected;
      fields.stdout_equals = matched;
      if (!matched) {
        return { known: true, eligible: false, reason: "stdout_equals_false", fields };
      }
    } else if (key === "stderr_empty") {
      if (receipt.stderr !== null && typeof receipt.stderr !== "string") {
        return { known: false, eligible: false, reason: "invalid_stderr" };
      }
      const empty = receipt.stderr === null || receipt.stderr.length === 0;
      fields.stderr_empty = empty;
      if (empty !== expected) {
        return { known: true, eligible: false, reason: `stderr_empty=${empty} != ${expected}`, fields };
      }
    } else if (key === "json_equals") {
      if (!Object.hasOwn(receipt, "json") || receipt.json === undefined) {
        return { known: false, eligible: false, reason: "non_json_receipt" };
      }
      const spec = expected as { path?: string[]; value?: unknown; expectedJson?: string };
      let expectedVal: unknown = spec.value;
      if (!Object.hasOwn(spec, "value") && typeof spec.expectedJson === "string") {
        try {
          expectedVal = JSON.parse(spec.expectedJson);
        } catch {
          return { known: false, eligible: false, reason: "invalid_expected_json" };
        }
      }
      const target = spec.path && spec.path.length > 0
        ? resolveJsonPath(receipt.json, spec.path)
        : { found: true, value: receipt.json };
      if (!target.found) {
        return { known: false, eligible: false, reason: `json_path_missing: ${spec.path?.join(".")}` };
      }
      const matched = isDeepStrictEqual(target.value, expectedVal);
      fields.json_equals = matched;
      if (!matched) {
        return { known: true, eligible: false, reason: "json_equals_false", fields };
      }
    } else {
      return { known: false, eligible: false, reason: `unknown_guard_key: ${key}` };
    }
  }

  return { known: true, eligible: true, fields };
}
