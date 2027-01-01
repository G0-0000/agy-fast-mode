/**
 * HarnessMM-inspired deterministic guarded DAG executor (run_plan).
 * - Static pre-flight validation (DAG acyclicity, schemaMatches, no {{...}} templates, readOnlyMode)
 * - Auto-injects cwd/toolSummary into step args when target schema accepts/requires them
 * - Single-eligible deterministic commit (multi-eligible branch fails closed as deferred/ambiguous_branch)
 * - Dual-view compact formatting with spill-on-overflow + JSONL ledger
 */
import { localGuard, validateGuardSpec } from "./guard.ts";
import { appendLedger, sha256Hex } from "./ledger.ts";
import { validateJevCriteria } from "./providers/jev-classify.ts";
import { formatForModel, MAX_MODEL_BYTES } from "./receipt.ts";
import type { ToolRegistry } from "./registry.ts";
import { findUnresolvedTemplate, schemaMatches } from "./schema.ts";
import type {
  ExecContext,
  GuardSpec,
  PlanInput,
  PlanResult,
  PlanStep,
  StepTraceEntry,
  UnifiedReceipt,
} from "./types.ts";

const HARD_MAX_STEPS = 16;
const DEFAULT_MAX_STEPS = 8;
const STEP_ID_RE = /^[A-Za-z0-9_-]{1,24}$/;

interface NormalizedStep {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  after: string | null;
  deps: string[];
  guard: GuardSpec | null;
  includeOutput: "auto" | "always" | "never";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function schemaHasProperty(schema: Record<string, unknown>, prop: string): boolean {
  const props = schema.properties;
  return isPlainObject(props) && Object.hasOwn(props, prop);
}

function schemaRequiresProperty(schema: Record<string, unknown>, prop: string): boolean {
  return Array.isArray(schema.required) && schema.required.includes(prop);
}

export function buildRunPlanSchema(availableToolNames: string[]): Record<string, unknown> {
  const usable = availableToolNames.filter((n) => n !== "run_plan");
  const toolList = usable.length > 0 ? usable.join(", ") : "terminal, read_text, list_dir, batch_search, quick_outline, read_slices, apply_edits, run_checks";
  return {
    type: "object",
    required: ["steps"],
    properties: {
      cwd: { type: "string", description: "Default working directory inherited by steps whose schema accepts cwd" },
      maxSteps: { type: "integer", minimum: 1, maximum: HARD_MAX_STEPS, description: "Max steps allowed (default 8, hard cap 16)" },
      outputMode: { type: "string", enum: ["compact", "full"], description: "compact (default): last/failed/always steps; full: all executed steps" },
      steps: {
        type: "array",
        minItems: 1,
        maxItems: HARD_MAX_STEPS,
        description: `Ordered DAG steps. Available step tools: ${toolList}. Omit 'after' to chain after the previous step; omit 'guard' for default {ok:true}.`,
        items: {
          type: "object",
          required: ["id", "tool", "args"],
          properties: {
            id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,24}$", description: "Unique step identifier" },
            tool: { type: "string", description: `Registered step tool name (${toolList})` },
            args: { type: "object", description: "Literal JSON arguments matching the target tool schema (no {{...}} templates)" },
            after: { type: "string", description: "Predecessor step ID (omit to chain after previous step; use '__root__' for an unconditional root)" },
            deps: { type: "array", items: { type: "string" }, description: "Earlier step IDs that must already have executed" },
            guard: {
              type: "object",
              description: "Closed-set guard evaluated against the predecessor receipt. Default when omitted on a chained step: {ok:true}.",
              properties: {
                ok: { type: "boolean" },
                return_code: { type: "integer" },
                stdout_contains: { type: "string", minLength: 1 },
                stdout_not_contains: { type: "string", minLength: 1 },
                stdout_equals: { type: "string" },
                stderr_empty: { type: "boolean" },
                json_equals: {
                  type: "object",
                  required: ["expectedJson"],
                  properties: {
                    path: { type: "array", items: { type: "string" } },
                    expectedJson: { type: "string", description: "JSON-encoded expected value (e.g. 'true', '3', '\"PASS\"')" },
                  },
                },
              },
            },
            includeOutput: { type: "string", enum: ["auto", "always", "never"] },
          },
        },
      },
    },
  };
}

function formatStepOutput(receipt: UnifiedReceipt): string {
  const parts: string[] = [];
  if (receipt.stdout.length > 0) parts.push(receipt.stdout);
  if (receipt.stderr && receipt.stderr !== receipt.stdout) {
    parts.push(`[stderr]\n${receipt.stderr}`);
  }
  return parts.length > 0 ? parts.join("\n") : "(no output)";
}

export async function executeRunPlan(
  rawInput: unknown,
  registry: ToolRegistry,
  ctx: ExecContext,
): Promise<PlanResult> {
  const startWall = Date.now();
  const planSha = sha256Hex(JSON.stringify(rawInput ?? null));

  const failInvalid = (reason: string, authored = 0): PlanResult => {
    const res: PlanResult = {
      outcome: "invalid",
      reason,
      plan_sha256: planSha,
      steps_authored: authored,
      steps_executed: 0,
      bypassed_turns: 0,
      wall_ms: Date.now() - startWall,
      trace: [],
      text: `run_plan: invalid | 0 steps executed\nError: ${reason}`,
    };
    appendLedger(ctx.cacheDir, ctx.cwd, res);
    return res;
  };

  if (!isPlainObject(rawInput)) {
    return failInvalid("run_plan input must be a JSON object");
  }
  const input = rawInput as unknown as PlanInput;
  const effectiveCwd = typeof input.cwd === "string" && input.cwd.trim().length > 0 ? input.cwd.trim() : ctx.cwd;
  const planSummary = typeof input.toolSummary === "string" && input.toolSummary.trim().length > 0 ? input.toolSummary.trim() : "run_plan";
  const outputMode = input.outputMode === "full" ? "full" : "compact";
  const maxSteps = typeof input.maxSteps === "number" && Number.isSafeInteger(input.maxSteps)
    ? Math.max(1, Math.min(HARD_MAX_STEPS, input.maxSteps))
    : DEFAULT_MAX_STEPS;

  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    return failInvalid("steps must be a non-empty array");
  }
  if (input.steps.length > maxSteps) {
    return failInvalid(`steps length (${input.steps.length}) exceeds maxSteps (${maxSteps})`, input.steps.length);
  }

  // --- Phase 1: Static pre-flight validation (before running step 1) ---
  const normalized: NormalizedStep[] = [];
  const declaredIds = new Set<string>();

  for (let i = 0; i < input.steps.length; i++) {
    const rawStep = input.steps[i] as unknown;
    if (!isPlainObject(rawStep)) {
      return failInvalid(`steps[${i}] must be a JSON object`, input.steps.length);
    }
    const id = rawStep.id;
    if (typeof id !== "string" || !STEP_ID_RE.test(id)) {
      return failInvalid(`steps[${i}].id must match ${STEP_ID_RE.source}`, input.steps.length);
    }
    if (declaredIds.has(id)) {
      return failInvalid(`duplicate step id '${id}'`, input.steps.length);
    }

    const toolName = rawStep.tool;
    if (typeof toolName !== "string" || toolName.length === 0) {
      return failInvalid(`step '${id}': tool must be a non-empty string`, input.steps.length);
    }
    if (toolName === "run_plan") {
      return failInvalid(`step '${id}': recursive run_plan is forbidden`, input.steps.length);
    }
    const tool = registry.getTool(toolName);
    if (!tool) {
      return failInvalid(`step '${id}': unknown tool '${toolName}' (available: ${registry.listAllToolNames().join(", ")})`, input.steps.length);
    }
    if (ctx.readOnlyMode && !tool.readOnly) {
      return failInvalid(`step '${id}': tool '${toolName}' is blocked in read-only mode`, input.steps.length);
    }

    let after: string | null;
    if (i === 0) {
      if (rawStep.after !== undefined && rawStep.after !== null && rawStep.after !== "__root__") {
        return failInvalid(`step '${id}' (index 0): 'after' must be omitted, null, or '__root__'`, input.steps.length);
      }
      after = null;
    } else if (rawStep.after === undefined) {
      after = normalized[i - 1].id;
    } else if (rawStep.after === null || rawStep.after === "__root__") {
      after = null;
    } else if (typeof rawStep.after === "string") {
      if (!declaredIds.has(rawStep.after)) {
        return failInvalid(`step '${id}': 'after' references unknown or forward step '${rawStep.after}'`, input.steps.length);
      }
      after = rawStep.after;
    } else {
      return failInvalid(`step '${id}': 'after' must be a step id string, '__root__', or null`, input.steps.length);
    }

    const deps: string[] = [];
    if (rawStep.deps !== undefined) {
      if (!Array.isArray(rawStep.deps)) {
        return failInvalid(`step '${id}': 'deps' must be an array of step ids`, input.steps.length);
      }
      for (const dep of rawStep.deps) {
        if (typeof dep !== "string" || !declaredIds.has(dep)) {
          return failInvalid(`step '${id}': dep '${String(dep)}' must reference an earlier step id`, input.steps.length);
        }
        deps.push(dep);
      }
    }

    if (!isPlainObject(rawStep.args)) {
      return failInvalid(`step '${id}': 'args' must be a JSON object`, input.steps.length);
    }
    const tplErr = findUnresolvedTemplate(rawStep.args, `steps[${i}].args`);
    if (tplErr) {
      return failInvalid(`step '${id}': ${tplErr}`, input.steps.length);
    }

    // Clone args and auto-inject cwd / toolSummary when target schema expects them.
    const args: Record<string, unknown> = structuredClone(rawStep.args);
    if (args.cwd === undefined && schemaHasProperty(tool.inputSchema, "cwd")) {
      args.cwd = effectiveCwd;
    }
    if (args.toolSummary === undefined && schemaRequiresProperty(tool.inputSchema, "toolSummary")) {
      args.toolSummary = `${planSummary} [${id}]`;
    }

    const schemaRes = schemaMatches(args, tool.inputSchema, tool.inputSchema, 0, `steps[${i}].args`);
    if (!schemaRes.ok) {
      return failInvalid(`step '${id}' (${toolName}): ${schemaRes.error}`, input.steps.length);
    }

    if (toolName === "jev_classify") {
      if (typeof args.fromStep === "string" && !declaredIds.has(args.fromStep)) {
        return failInvalid(`step '${id}': fromStep references unknown or forward step '${args.fromStep}'`, input.steps.length);
      }
      const hasFromStep = typeof args.fromStep === "string";
      const hasState = isPlainObject(args.state) && Object.keys(args.state).length > 0;
      if (!hasFromStep && !hasState) {
        return failInvalid(`step '${id}': jev_classify requires 'fromStep' or a non-empty 'state' object`, input.steps.length);
      }
      const critRes = validateJevCriteria(args.mode, args.criteria);
      if (!critRes.ok) {
        return failInvalid(`step '${id}': ${critRes.error}`, input.steps.length);
      }
    }

    let guard: GuardSpec | null;
    if (rawStep.guard === undefined) {
      guard = after !== null ? { ok: true } : null;
    } else if (rawStep.guard === null) {
      guard = null;
    } else {
      const gRes = validateGuardSpec(rawStep.guard);
      if (!gRes.ok) {
        return failInvalid(`step '${id}': invalid guard (${gRes.error})`, input.steps.length);
      }
      guard = rawStep.guard as GuardSpec;
    }

    const includeOutput = rawStep.includeOutput === "always" || rawStep.includeOutput === "never"
      ? rawStep.includeOutput
      : "auto";

    normalized.push({ id, tool: toolName, args, after, deps, guard, includeOutput });
    declaredIds.add(id);
  }

  // --- Phase 2: Deterministic DAG execution ---
  const receiptMap = new Map<string, UnifiedReceipt>();
  const stepCtx: ExecContext = { ...ctx, cwd: effectiveCwd, stepReceipts: receiptMap };
  const executed = new Map<string, { receipt: UnifiedReceipt; ms: number; step: NormalizedStep }>();
  const skipped = new Set<string>();
  const trace: StepTraceEntry[] = [];
  let lastExecutedId: string | null = null;
  let outcome: PlanResult["outcome"] = "completed";
  let stopReason: string | undefined;

  const propagateSkipped = (): void => {
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of normalized) {
        if (executed.has(s.id) || skipped.has(s.id)) continue;
        if (s.after !== null && skipped.has(s.after)) {
          skipped.add(s.id);
          trace.push({
            id: s.id,
            tool: s.tool,
            status: "skipped",
            return_code: -1,
            ms: 0,
            guard_verdict: "skipped_upstream",
            guard_reason: `upstream '${s.after}' skipped`,
          });
          changed = true;
          continue;
        }
        const skippedDep = s.deps.find((d) => skipped.has(d));
        if (skippedDep) {
          skipped.add(s.id);
          trace.push({
            id: s.id,
            tool: s.tool,
            status: "skipped",
            return_code: -1,
            ms: 0,
            guard_verdict: "skipped_upstream",
            guard_reason: `dep '${skippedDep}' skipped`,
          });
          changed = true;
        }
      }
    }
  };

  const pickNextGuarded = (
    candidates: NormalizedStep[],
  ): { step: NormalizedStep; verdict: string } | "deferred" | null => {
    const eligible: Array<{ step: NormalizedStep; verdict: string }> = [];
    let newlySkipped = false;
    for (const cand of candidates) {
      if (cand.guard === null) {
        eligible.push({ step: cand, verdict: "unconditional" });
        continue;
      }
      const prevReceipt = cand.after !== null ? executed.get(cand.after)?.receipt : undefined;
      const verdict = localGuard(cand.guard, prevReceipt);
      if (!verdict.known) {
        stopReason = `guard_unknown on '${cand.id}': ${verdict.reason ?? "unreadable receipt"}`;
        if (newlySkipped) propagateSkipped();
        return "deferred";
      }
      if (verdict.eligible) {
        eligible.push({ step: cand, verdict: "pass" });
      } else {
        skipped.add(cand.id);
        newlySkipped = true;
        trace.push({
          id: cand.id,
          tool: cand.tool,
          status: "skipped",
          return_code: -1,
          ms: 0,
          guard_verdict: "false",
          guard_reason: verdict.reason,
        });
      }
    }
    if (newlySkipped) propagateSkipped();
    if (eligible.length > 1) {
      stopReason = `ambiguous_branch: multiple guards matched [${eligible.map((e) => e.step.id).join(", ")}]`;
      return "deferred";
    }
    return eligible.length === 1 ? eligible[0] : null;
  };

  for (let round = 0; round < maxSteps; round++) {
    let nextStep: NormalizedStep | null = null;
    let nextGuardVerdict = "root";

    if (lastExecutedId === null) {
      nextStep = normalized[0];
    } else {
      // 1. Evaluate successors chained after the immediately preceding executed step.
      const immediate = normalized.filter(
        (s) => !executed.has(s.id) && !skipped.has(s.id) && s.after === lastExecutedId && s.deps.every((d) => executed.has(d)),
      );
      if (immediate.length > 0) {
        const picked = pickNextGuarded(immediate);
        if (picked === "deferred") {
          outcome = "deferred";
          break;
        }
        if (picked) {
          nextStep = picked.step;
          nextGuardVerdict = picked.verdict;
        }
      }

      // 2. Evaluate cross-branch successors whose `after` ran earlier and whose `deps` are now satisfied.
      if (!nextStep) {
        const deferredReady = normalized.filter(
          (s) =>
            !executed.has(s.id) &&
            !skipped.has(s.id) &&
            s.after !== null &&
            s.after !== lastExecutedId &&
            executed.has(s.after) &&
            s.deps.every((d) => executed.has(d)),
        );
        if (deferredReady.length > 0) {
          const picked = pickNextGuarded(deferredReady);
          if (picked === "deferred") {
            outcome = "deferred";
            break;
          }
          if (picked) {
            nextStep = picked.step;
            nextGuardVerdict = picked.verdict;
          }
        }
      }

      // 3. Check for explicit unconditional roots (after: null / '__root__').
      if (!nextStep) {
        const uncondRoots = normalized.filter(
          (s) => !executed.has(s.id) && !skipped.has(s.id) && s.after === null && s.deps.every((d) => executed.has(d)),
        );
        if (uncondRoots.length > 0) {
          nextStep = uncondRoots[0];
          nextGuardVerdict = "root";
        }
      }
    }

    if (!nextStep) {
      if (lastExecutedId !== null) {
        const lastRec = executed.get(lastExecutedId)!.receipt;
        if (!lastRec.ok) {
          outcome = "stopped";
          stopReason = `step '${lastExecutedId}' failed (rc=${lastRec.return_code}) and no recovery branch matched`;
        }
      }
      break;
    }

    const tool = registry.getTool(nextStep.tool)!;
    const t0 = Date.now();
    let receipt: UnifiedReceipt;
    try {
      receipt = await tool.execute(nextStep.args, stepCtx);
    } catch (err) {
      receipt = {
        ok: false,
        return_code: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
    const ms = Date.now() - t0;

    receiptMap.set(nextStep.id, receipt);
    executed.set(nextStep.id, { receipt, ms, step: nextStep });
    trace.push({
      id: nextStep.id,
      tool: nextStep.tool,
      status: receipt.ok ? "ok" : "fail",
      return_code: receipt.return_code,
      ms,
      guard_verdict: nextGuardVerdict,
    });
    lastExecutedId = nextStep.id;
  }

  // --- Phase 3: Compact dual-view output ---
  const wallMs = Date.now() - startWall;
  const executedCount = executed.size;
  const bypassed = Math.max(0, executedCount - 1);

  const lines: string[] = [
    `run_plan: ${outcome} | steps=${executedCount}/${normalized.length} | bypassed_turns=${bypassed} | wall=${wallMs}ms`,
  ];
  if (stopReason) lines.push(`reason: ${stopReason}`);
  lines.push("");
  for (const t of trace) {
    if (t.status === "skipped") {
      lines.push(`- [${t.id}] ${t.tool} | skipped | guard=${t.guard_verdict ?? "false"} (${t.guard_reason ?? ""})`);
    } else {
      lines.push(`- [${t.id}] ${t.tool} | ${t.status} (rc=${t.return_code}) | ${t.ms}ms | guard=${t.guard_verdict ?? "n/a"}`);
    }
  }

  const outputSections: string[] = [];
  for (const [id, item] of executed) {
    const isLast = id === lastExecutedId;
    const include =
      outputMode === "full"
        ? item.step.includeOutput !== "never"
        : item.step.includeOutput === "always" ||
          (!item.receipt.ok && item.step.includeOutput !== "never") ||
          (isLast && item.step.includeOutput !== "never");
    if (include) {
      outputSections.push(`--- [${id}] ${item.step.tool} (rc=${item.receipt.return_code}) ---\n${formatStepOutput(item.receipt)}`);
    }
  }

  const fullText = outputSections.length > 0 ? `${lines.join("\n")}\n\n${outputSections.join("\n\n")}` : lines.join("\n");
  const formatted = formatForModel(fullText, ctx.cacheDir, "run_plan", MAX_MODEL_BYTES);

  const result: PlanResult = {
    outcome,
    ...(stopReason ? { reason: stopReason } : {}),
    plan_sha256: planSha,
    steps_authored: normalized.length,
    steps_executed: executedCount,
    bypassed_turns: bypassed,
    wall_ms: wallMs,
    trace,
    text: formatted.text,
    ...(formatted.spilledPath ? { spilledPath: formatted.spilledPath } : {}),
  };

  appendLedger(ctx.cacheDir, effectiveCwd, result);
  return result;
}
