/**
 * Core types for agy-fast-mode unified MCP facade and guarded DAG runner.
 */

export interface UnifiedReceipt {
  ok: boolean;
  return_code: number;
  stdout: string;
  stderr: string | null;
  json?: unknown;
  meta?: Record<string, unknown>;
  spilledPath?: string;
}

export interface ExecContext {
  cwd: string;
  signal?: AbortSignal;
  readOnlyMode: boolean;
  cacheDir: string;
  stepReceipts?: ReadonlyMap<string, UnifiedReceipt>;
}

export type ToolExposeMode = "eager" | "plan_only";

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  expose: ToolExposeMode;
  readOnly: boolean;
  execute: (args: Record<string, unknown>, ctx: ExecContext) => Promise<UnifiedReceipt>;
}

export interface JsonEqualsGuard {
  path?: string[];
  value?: unknown;
  expectedJson?: string;
}

export interface GuardSpec {
  ok?: boolean;
  return_code?: number;
  stdout_contains?: string;
  stdout_not_contains?: string;
  stdout_equals?: string;
  stderr_empty?: boolean;
  json_equals?: JsonEqualsGuard;
}

export interface GuardVerdict {
  known: boolean;
  eligible: boolean;
  reason?: string;
  fields?: Record<string, unknown>;
}

export type OutputIncludeMode = "auto" | "always" | "never";

export interface PlanStep {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  after?: string | null;
  deps?: string[];
  guard?: GuardSpec | null;
  includeOutput?: OutputIncludeMode;
}

export interface PlanInput {
  cwd?: string;
  toolSummary?: string;
  maxSteps?: number;
  outputMode?: "compact" | "full";
  steps: PlanStep[];
}

export interface StepTraceEntry {
  id: string;
  tool: string;
  status: "ok" | "fail" | "skipped";
  return_code: number;
  ms: number;
  guard_verdict?: string;
  guard_reason?: string;
}

export interface PlanResult {
  outcome: "completed" | "stopped" | "deferred" | "invalid";
  reason?: string;
  plan_sha256: string;
  steps_authored: number;
  steps_executed: number;
  bypassed_turns: number;
  wall_ms: number;
  trace: StepTraceEntry[];
  text: string;
  spilledPath?: string;
}
