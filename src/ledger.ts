/**
 * Fail-open JSONL ledger for run_plan executions.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { PlanResult } from "./types.ts";

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function appendLedger(cacheDir: string, cwd: string, result: PlanResult): void {
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const filePath = path.join(cacheDir, "ledger.jsonl");
    const entry = {
      ts: new Date().toISOString(),
      plan_sha256: result.plan_sha256,
      outcome: result.outcome,
      ...(result.reason ? { reason: result.reason } : {}),
      cwd,
      steps_authored: result.steps_authored,
      steps_executed: result.steps_executed,
      bypassed_turns: result.bypassed_turns,
      wall_ms: result.wall_ms,
      steps: result.trace.map((t) => ({
        id: t.id,
        tool: t.tool,
        status: t.status,
        rc: t.return_code,
        ms: t.ms,
        ...(t.guard_reason ? { guard_reason: t.guard_reason } : {}),
      })),
    };
    appendFileSync(filePath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    /* fail-open logging */
  }
}
