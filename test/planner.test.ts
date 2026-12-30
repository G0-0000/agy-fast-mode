import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeRunPlan } from "../src/planner.ts";
import { ToolRegistry } from "../src/registry.ts";
import type { ExecContext } from "../src/types.ts";

function makeCtx(dir: string, readOnlyMode = false): ExecContext {
  return { cwd: dir, readOnlyMode, cacheDir: path.join(dir, ".cache") };
}

function makeRegistry(): ToolRegistry {
  return new ToolRegistry({ includeBridge: false, includeExternal: false });
}

test("linear chain with default after and guard records bypassed turns and ledger", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-plan-lin-"));
  const reg = makeRegistry();
  const ctx = makeCtx(dir);
  try {
    const res = await executeRunPlan(
      {
        toolSummary: "Chain three commands",
        steps: [
          { id: "s1", tool: "terminal", args: { command: "echo one" } },
          { id: "s2", tool: "terminal", args: { command: "echo two PASS" } },
          { id: "s3", tool: "terminal", args: { command: "echo DONE" }, guard: { return_code: 0, stdout_contains: "PASS" } },
        ],
      },
      reg,
      ctx,
    );
    assert.equal(res.outcome, "completed");
    assert.equal(res.steps_executed, 3);
    assert.equal(res.bypassed_turns, 2);
    assert.match(res.text, /DONE/);
    const ledgerPath = path.join(ctx.cacheDir, "ledger.jsonl");
    assert.equal(existsSync(ledgerPath), true);
    const line = JSON.parse(readFileSync(ledgerPath, "utf8").trim());
    assert.equal(line.outcome, "completed");
    assert.equal(line.bypassed_turns, 2);
  } finally {
    await reg.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conditional branching takes diagnostic branch on failure", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-plan-br-"));
  const reg = makeRegistry();
  try {
    const res = await executeRunPlan(
      {
        toolSummary: "Branch on exit code",
        steps: [
          { id: "check", tool: "terminal", args: { command: "exit 1" } },
          { id: "on_ok", tool: "terminal", args: { command: "echo OK" }, after: "check", guard: { return_code: 0 } },
          { id: "on_fail", tool: "terminal", args: { command: "echo DIAG" }, after: "check", guard: { return_code: 1 } },
        ],
      },
      reg,
      makeCtx(dir),
    );
    assert.equal(res.outcome, "completed");
    assert.equal(res.steps_executed, 2);
    assert.match(res.text, /DIAG/);
    assert.equal(res.trace.some((t) => t.id === "on_ok" && t.status === "skipped"), true);
    assert.equal(res.trace.some((t) => t.id === "on_fail" && t.status === "ok"), true);
  } finally {
    await reg.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ambiguous dual-eligible branch fails closed as deferred", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-plan-amb-"));
  const reg = makeRegistry();
  try {
    const res = await executeRunPlan(
      {
        toolSummary: "Ambiguous branches",
        steps: [
          { id: "s1", tool: "terminal", args: { command: "echo hello" } },
          { id: "b1", tool: "terminal", args: { command: "echo one" }, after: "s1", guard: { ok: true } },
          { id: "b2", tool: "terminal", args: { command: "echo two" }, after: "s1", guard: { return_code: 0 } },
        ],
      },
      reg,
      makeCtx(dir),
    );
    assert.equal(res.outcome, "deferred");
    assert.match(res.reason ?? "", /ambiguous_branch/);
    assert.equal(res.steps_executed, 1);
  } finally {
    await reg.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("static pre-flight rejects bad refs, templates, recursion, schema errors, and readOnly violations", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-plan-inv-"));
  const reg = makeRegistry();
  try {
    const badRef = await executeRunPlan(
      {
        toolSummary: "Forward ref",
        steps: [
          { id: "s1", tool: "terminal", args: { command: "echo 1" }, after: "s2" },
          { id: "s2", tool: "terminal", args: { command: "echo 2" } },
        ],
      },
      reg,
      makeCtx(dir),
    );
    assert.equal(badRef.outcome, "invalid");

    const tpl = await executeRunPlan(
      {
        toolSummary: "Template arg",
        steps: [{ id: "s1", tool: "terminal", args: { command: "echo {{s0.stdout}}" } }],
      },
      reg,
      makeCtx(dir),
    );
    assert.equal(tpl.outcome, "invalid");
    assert.match(tpl.reason ?? "", /template/);

    // Bash ${VAR} must remain allowed.
    const bashVar = await executeRunPlan(
      {
        toolSummary: "Shell var ok",
        steps: [{ id: "s1", tool: "terminal", args: { command: "echo ${HOME:+ok}" } }],
      },
      reg,
      makeCtx(dir),
    );
    assert.equal(bashVar.outcome, "completed");

    const rec = await executeRunPlan(
      {
        toolSummary: "Recursive plan",
        steps: [{ id: "s1", tool: "run_plan", args: {} }],
      },
      reg,
      makeCtx(dir),
    );
    assert.equal(rec.outcome, "invalid");

    const badSchema = await executeRunPlan(
      {
        toolSummary: "Schema error",
        steps: [{ id: "s1", tool: "terminal", args: { wrongKey: 123 } }],
      },
      reg,
      makeCtx(dir),
    );
    assert.equal(badSchema.outcome, "invalid");
    assert.match(badSchema.reason ?? "", /command|wrongKey/);

    const roBlocked = await executeRunPlan(
      {
        toolSummary: "Write in readonly",
        steps: [{ id: "s1", tool: "terminal", args: { command: "echo hi" } }],
      },
      reg,
      makeCtx(dir, true),
    );
    assert.equal(roBlocked.outcome, "invalid");
    assert.match(roBlocked.reason ?? "", /read-only/);
  } finally {
    await reg.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spills output exceeding 8400 bytes", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-plan-spill-"));
  const reg = makeRegistry();
  const ctx = makeCtx(dir);
  try {
    const res = await executeRunPlan(
      {
        toolSummary: "Large output",
        steps: [{ id: "big", tool: "terminal", args: { command: "node -e \"console.log('X'.repeat(12000))\"" } }],
      },
      reg,
      ctx,
    );
    assert.equal(res.outcome, "completed");
    assert.ok(res.spilledPath && existsSync(res.spilledPath));
    assert.match(res.text, /Full output saved:/);
    assert.ok(Buffer.byteLength(res.text, "utf8") <= 8800);
  } finally {
    await reg.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-branch after + deps runs after dependency completes", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-plan-deps-"));
  const reg = makeRegistry();
  try {
    const res = await executeRunPlan(
      {
        toolSummary: "Cross-branch deps",
        steps: [
          { id: "s1", tool: "terminal", args: { command: "echo ROOT_OK" } },
          { id: "s2", tool: "terminal", args: { command: "echo MID_OK" }, after: "s1", guard: { return_code: 0 } },
          { id: "s3", tool: "terminal", args: { command: "echo JOIN_OK" }, after: "s1", deps: ["s2"], guard: { stdout_contains: "ROOT_OK" } },
        ],
      },
      reg,
      makeCtx(dir),
    );
    assert.equal(res.outcome, "completed");
    assert.equal(res.steps_executed, 3);
    assert.deepEqual(res.trace.map((t) => t.id), ["s1", "s2", "s3"]);
    assert.match(res.text, /JOIN_OK/);
  } finally {
    await reg.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fail-closed stopped, guard_unknown deferred, and explicit __root__ steps", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-plan-fc-"));
  const reg = makeRegistry();
  try {
    const stopped = await executeRunPlan(
      {
        toolSummary: "Failure without recovery",
        steps: [
          { id: "s1", tool: "terminal", args: { command: "exit 3" } },
          { id: "s2", tool: "terminal", args: { command: "echo NEVER" }, guard: { return_code: 0 } },
        ],
      },
      reg,
      makeCtx(dir),
    );
    assert.equal(stopped.outcome, "stopped");
    assert.equal(stopped.steps_executed, 1);

    const deferred = await executeRunPlan(
      {
        toolSummary: "Non-JSON json_equals",
        steps: [
          { id: "s1", tool: "terminal", args: { command: "echo plain-text" } },
          { id: "s2", tool: "terminal", args: { command: "echo NEVER" }, guard: { json_equals: { path: ["a"], expectedJson: "1" } } },
        ],
      },
      reg,
      makeCtx(dir),
    );
    assert.equal(deferred.outcome, "deferred");
    assert.match(deferred.reason ?? "", /guard_unknown/);
    assert.equal(deferred.steps_executed, 1);

    const multiRoot = await executeRunPlan(
      {
        toolSummary: "Two roots",
        steps: [
          { id: "r1", tool: "terminal", args: { command: "echo FIRST" }, after: "__root__" },
          { id: "r2", tool: "terminal", args: { command: "echo SECOND" }, after: "__root__" },
        ],
      },
      reg,
      makeCtx(dir),
    );
    assert.equal(multiRoot.outcome, "completed");
    assert.equal(multiRoot.steps_executed, 2);
    assert.match(multiRoot.text, /SECOND/);
  } finally {
    await reg.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("skipped branch transitively marks downstream after/deps steps in trace", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-plan-skipprop-"));
  const reg = makeRegistry();
  try {
    const res = await executeRunPlan(
      {
        toolSummary: "Transitive skip propagation",
        steps: [
          { id: "s1", tool: "terminal", args: { command: "echo ROOT_OK" } },
          { id: "b1", tool: "terminal", args: { command: "echo FAIL_BRANCH" }, after: "s1", guard: { return_code: 1 } },
          { id: "b2", tool: "terminal", args: { command: "echo OK_BRANCH" }, after: "s1", guard: { ok: true } },
          { id: "c1", tool: "terminal", args: { command: "echo AFTER_B1" }, after: "b1", guard: { ok: true } },
          { id: "c2", tool: "terminal", args: { command: "echo DEP_B1" }, after: "s1", deps: ["b1"], guard: { ok: true } },
          { id: "d1", tool: "terminal", args: { command: "echo AFTER_C1" }, after: "c1", guard: { ok: true } },
        ],
      },
      reg,
      makeCtx(dir),
    );
    assert.equal(res.outcome, "completed");
    assert.equal(res.steps_executed, 2);
    assert.match(res.text, /OK_BRANCH/);
    const byId = new Map(res.trace.map((t) => [t.id, t]));
    assert.equal(byId.get("b2")?.status, "ok");
    assert.equal(byId.get("b1")?.status, "skipped");
    for (const id of ["c1", "c2", "d1"]) {
      assert.equal(byId.get(id)?.status, "skipped", `${id} should be skipped`);
      assert.equal(byId.get(id)?.guard_verdict, "skipped_upstream", `${id} verdict`);
    }
  } finally {
    await reg.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
