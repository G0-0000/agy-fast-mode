import assert from "node:assert/strict";
import test from "node:test";
import { localGuard, validateGuardSpec } from "../src/guard.ts";
import type { UnifiedReceipt } from "../src/types.ts";

const okReceipt: UnifiedReceipt = {
  ok: true,
  return_code: 0,
  stdout: JSON.stringify({ status: "PASS", nested: { count: 3 } }),
  stderr: null,
  json: { status: "PASS", nested: { count: 3 } },
};

const failReceipt: UnifiedReceipt = {
  ok: false,
  return_code: 2,
  stdout: "boom error line",
  stderr: "fatal stderr",
};

test("guard ok / return_code / stderr_empty", () => {
  assert.deepEqual(localGuard({ ok: true, return_code: 0, stderr_empty: true }, okReceipt).eligible, true);
  assert.equal(localGuard({ ok: true }, failReceipt).known, true);
  assert.equal(localGuard({ ok: true }, failReceipt).eligible, false);
  assert.equal(localGuard({ return_code: 2, stderr_empty: false }, failReceipt).eligible, true);
});

test("guard stdout_contains / stdout_not_contains / stdout_equals", () => {
  assert.equal(localGuard({ stdout_contains: "PASS" }, okReceipt).eligible, true);
  assert.equal(localGuard({ stdout_not_contains: "FAIL" }, okReceipt).eligible, true);
  assert.equal(localGuard({ stdout_not_contains: "error" }, failReceipt).eligible, false);
  assert.equal(localGuard({ stdout_equals: "boom error line" }, failReceipt).eligible, true);
  assert.equal(localGuard({ stdout_equals: "other" }, failReceipt).eligible, false);
});

test("guard json_equals nested path and mismatch", () => {
  assert.equal(localGuard({ json_equals: { path: ["nested", "count"], value: 3 } }, okReceipt).eligible, true);
  const mismatch = localGuard({ json_equals: { path: ["status"], value: "FAIL" } }, okReceipt);
  assert.equal(mismatch.known, true);
  assert.equal(mismatch.eligible, false);

  const missingPath = localGuard({ json_equals: { path: ["nested", "nope"], value: 1 } }, okReceipt);
  assert.equal(missingPath.known, false);
  assert.equal(missingPath.eligible, false);

  const nonJson = localGuard({ json_equals: { value: "x" } }, failReceipt);
  assert.equal(nonJson.known, false);
  assert.equal(nonJson.eligible, false);

  assert.equal(localGuard({ json_equals: { path: ["nested", "count"], expectedJson: "3" } }, okReceipt).eligible, true);
  assert.equal(localGuard({ json_equals: { path: ["status"], expectedJson: '"FAIL"' } }, okReceipt).eligible, false);
  assert.equal(localGuard({ json_equals: { path: ["status"], expectedJson: "{bad" } }, okReceipt).known, false);
});

test("guard fails closed on unknown keys and unreadable receipts", () => {
  assert.equal(validateGuardSpec({}).ok, false);
  assert.equal(validateGuardSpec({ code_correct: true }).ok, false);
  assert.equal(localGuard({ unknown_key: 1 }, okReceipt).known, false);
  assert.equal(localGuard({ ok: true }, null).known, false);
  assert.equal(localGuard({ ok: true }, undefined).eligible, false);
});
