import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeRunPlan } from "../src/planner.ts";
import { createJevClassifyTool, isJevConfigured, validateJevUrl } from "../src/providers/jev-classify.ts";
import { ToolRegistry } from "../src/registry.ts";
import type { ExecContext, UnifiedReceipt } from "../src/types.ts";

function makeCtx(dir: string, stepReceipts?: Map<string, UnifiedReceipt>): ExecContext {
  return { cwd: dir, readOnlyMode: false, cacheDir: path.join(dir, ".cache"), stepReceipts };
}

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("bool mode enforces gray band 0.25-0.75 as uncertain and inclusive boundaries", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-jev-bool-"));
  const cases = [
    { p: 0.92, expected: "true", confident: true, raw: "true" },
    { p: 0.75, expected: "true", confident: true, raw: "true" },
    { p: 0.74, expected: "uncertain", confident: false, raw: "true" },
    { p: 0.50, expected: "uncertain", confident: false, raw: "true" },
    { p: 0.26, expected: "uncertain", confident: false, raw: "false" },
    { p: 0.25, expected: "false", confident: true, raw: "false" },
    { p: 0.12, expected: "false", confident: true, raw: "false" },
  ];

  try {
    for (const c of cases) {
      let seenBody: Record<string, unknown> | undefined;
      const tool = createJevClassifyTool({
        url: "http://127.0.0.1:3425/v1/systemone",
        model: "group/jev",
        apiKey: "secret-key-xyz",
        fetchImpl: async (_url, init) => {
          seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return mockJsonResponse({
            model: "decision-model",
            answers: { q: { type: "noul", noul: c.p } },
          });
        },
      });
      assert.equal(tool.expose, "plan_only");
      assert.equal(tool.readOnly, true);

      const rec = await tool.execute(
        {
          mode: "bool",
          state: { text: "eslint error" },
          instructions: "Is this a lint error?",
          criteria: { true: "Lint error", false: "Not a lint error" },
        },
        makeCtx(dir),
      );
      assert.equal(rec.ok, true);
      const q = (seenBody?.questions as Record<string, Record<string, unknown>>)?.q;
      assert.equal(q?.type, "noul");
      const json = rec.json as Record<string, unknown>;
      assert.equal(json.verdict, c.expected, `p=${c.p}`);
      assert.equal(json.confident, c.confident, `p=${c.p}`);
      assert.equal(json.raw, c.raw, `p=${c.p}`);
      assert.equal(json.model, "decision-model");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("choice mode auto-injects uncertain criterion, preserves custom uncertain, and fails closed below threshold", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-jev-choice-"));
  try {
    let wireCriteria: Record<string, string> | undefined;
    const highTool = createJevClassifyTool({
      url: "https://example.test/v1/systemone",
      model: "group/jev",
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { questions: { q: { criteria: Record<string, string> } } };
        wireCriteria = body.questions.q.criteria;
        return mockJsonResponse({
          model: "decision-model",
          answers: {
            q: {
              type: "choice",
              choice: "lint",
              confidence: 0.91,
              probabilities: { lint: 0.91, test: 0.06, uncertain: 0.03 },
            },
          },
        });
      },
    });
    const highRec = await highTool.execute(
      {
        mode: "choice",
        state: { log: "eslint failed" },
        instructions: "Classify failure",
        criteria: { lint: "Lint error", test: "Test failure" },
      },
      makeCtx(dir),
    );
    assert.equal(highRec.ok, true);
    assert.ok(wireCriteria && typeof wireCriteria.uncertain === "string" && wireCriteria.uncertain.length > 0);
    assert.equal((highRec.json as Record<string, unknown>).verdict, "lint");
    assert.equal((highRec.json as Record<string, unknown>).confident, true);

    // Low confidence -> uncertain.
    const lowTool = createJevClassifyTool({
      url: "https://example.test/v1/systemone",
      model: "group/jev",
      fetchImpl: async () =>
        mockJsonResponse({
          model: "decision-model",
          answers: {
            q: { type: "choice", choice: "lint", confidence: 0.6 },
          },
        }),
    });
    const lowRec = await lowTool.execute(
      {
        mode: "choice",
        state: { log: "ambiguous" },
        instructions: "Classify failure",
        criteria: { lint: "Lint error", test: "Test failure" },
      },
      makeCtx(dir),
    );
    assert.equal(lowRec.ok, true);
    assert.equal((lowRec.json as Record<string, unknown>).verdict, "uncertain");
    assert.equal((lowRec.json as Record<string, unknown>).raw, "lint");
    assert.equal((lowRec.json as Record<string, unknown>).confident, false);

    // Model selects uncertain directly with custom criterion preserved.
    let customWireCriteria: Record<string, string> | undefined;
    const directUncertain = createJevClassifyTool({
      url: "https://example.test/v1/systemone",
      model: "group/jev",
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { questions: { q: { criteria: Record<string, string> } } };
        customWireCriteria = body.questions.q.criteria;
        return mockJsonResponse({
          model: "decision-model",
          answers: {
            q: { type: "choice", choice: "uncertain", confidence: 0.95 },
          },
        });
      },
    });
    const directRec = await directUncertain.execute(
      {
        mode: "choice",
        state: { log: "???" },
        instructions: "Classify failure",
        criteria: { lint: "Lint", uncertain: "Custom unknown meaning" },
      },
      makeCtx(dir),
    );
    assert.equal(customWireCriteria?.uncertain, "Custom unknown meaning");
    assert.equal((directRec.json as Record<string, unknown>).verdict, "uncertain");
    assert.equal((directRec.json as Record<string, unknown>).confident, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("security validation, error handling, and apiKey redaction fail closed", async () => {
  assert.equal(validateJevUrl("http://127.0.0.1:3425/v1/systemone").ok, true);
  assert.equal(validateJevUrl("http://localhost:3425/v1/systemone").ok, true);
  assert.equal(validateJevUrl("http://[::1]:3425/v1/systemone").ok, true);
  assert.equal(validateJevUrl("https://api.example.com/v1/systemone").ok, true);
  assert.equal(validateJevUrl("http://api.example.com/v1/systemone").ok, false);
  assert.equal(validateJevUrl("https://user:pass@api.example.com/v1/systemone").ok, false);
  const badUrl = validateJevUrl("https://user:super-secret-pass@api.example.com:99999/v1/systemone");
  assert.equal(badUrl.ok, false);
  assert.equal((badUrl.error ?? "").includes("super-secret-pass"), false);
  assert.equal(isJevConfigured({}), false);
  assert.equal(isJevConfigured({ AGY_FAST_JEV_URL: "http://127.0.0.1:3425/v1/systemone" }), true);

  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-jev-err-"));
  try {
    const httpErr = createJevClassifyTool({
      url: "http://127.0.0.1:3425/v1/systemone",
      apiKey: "super-secret-token",
      fetchImpl: async () => new Response("nope", { status: 500 }),
    });
    const r500 = await httpErr.execute(
      { mode: "bool", state: { x: 1 }, instructions: "Check", criteria: { true: "yes", false: "no" } },
      makeCtx(dir),
    );
    assert.equal(r500.ok, false);
    assert.match(r500.stderr ?? "", /HTTP 500/);

    const netErr = createJevClassifyTool({
      url: "http://127.0.0.1:3425/v1/systemone",
      apiKey: "super-secret-token",
      fetchImpl: async () => {
        throw new Error("boom with super-secret-token leaked");
      },
    });
    const rNet = await netErr.execute(
      { mode: "bool", state: { x: 1 }, instructions: "Check", criteria: { true: "yes", false: "no" } },
      makeCtx(dir),
    );
    assert.equal(rNet.ok, false);
    assert.equal((rNet.stderr ?? "").includes("super-secret-token"), false);
    assert.match(rNet.stderr ?? "", /\[redacted\]/);

    const badJson = createJevClassifyTool({
      url: "http://127.0.0.1:3425/v1/systemone",
      fetchImpl: async () => new Response("{not-json", { status: 200 }),
    });
    const rJson = await badJson.execute(
      { mode: "bool", state: { x: 1 }, instructions: "Check", criteria: { true: "yes", false: "no" } },
      makeCtx(dir),
    );
    assert.equal(rJson.ok, false);
    assert.match(rJson.stderr ?? "", /invalid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run_plan integrates jev_classify fromStep routing, uncertain branch, and pre-flight checks", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-jev-plan-"));
  const runScenario = async (choice: string, confidence: number) => {
    const reg = new ToolRegistry({ includeBridge: false, includeExternal: false, includeJev: false });
    let capturedPrevStdout = "";
    reg.register(
      createJevClassifyTool({
        url: "http://127.0.0.1:3425/v1/systemone",
        model: "group/jev",
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { state: { prev_receipt?: { stdout?: string } } };
          capturedPrevStdout = body.state.prev_receipt?.stdout ?? "";
          return mockJsonResponse({
            model: "decision-model",
            answers: { q: { type: "choice", choice, confidence } },
          });
        },
      }),
    );
    try {
      const res = await executeRunPlan(
        {
          toolSummary: "Route build failure via JEV",
          steps: [
            { id: "s1", tool: "terminal", args: { command: "echo ESLINT_ERROR_FOO" } },
            {
              id: "j1",
              tool: "jev_classify",
              after: "s1",
              guard: { return_code: 0 },
              args: {
                mode: "choice",
                fromStep: "s1",
                instructions: "Classify failure in prev_receipt",
                criteria: { lint: "Lint error", test: "Test failure" },
              },
            },
            {
              id: "on_lint",
              tool: "terminal",
              after: "j1",
              guard: { json_equals: { path: ["verdict"], expectedJson: "\"lint\"" } },
              args: { command: "echo ROUTE_LINT" },
            },
            {
              id: "on_test",
              tool: "terminal",
              after: "j1",
              guard: { json_equals: { path: ["verdict"], expectedJson: "\"test\"" } },
              args: { command: "echo ROUTE_TEST" },
            },
            {
              id: "on_uncertain",
              tool: "terminal",
              after: "j1",
              guard: { json_equals: { path: ["verdict"], expectedJson: "\"uncertain\"" } },
              args: { command: "echo ROUTE_UNCERTAIN" },
            },
          ],
        },
        reg,
        makeCtx(dir),
      );
      return { res, capturedPrevStdout };
    } finally {
      await reg.closeAll();
    }
  };

  try {
    const lintRun = await runScenario("lint", 0.96);
    assert.equal(lintRun.res.outcome, "completed");
    assert.equal(lintRun.res.steps_executed, 3);
    assert.equal(lintRun.res.bypassed_turns, 2);
    assert.match(lintRun.capturedPrevStdout, /ESLINT_ERROR_FOO/);
    assert.match(lintRun.res.text, /ROUTE_LINT/);
    assert.equal(lintRun.res.trace.some((t) => t.id === "on_test" && t.status === "skipped"), true);
    assert.equal(lintRun.res.trace.some((t) => t.id === "on_uncertain" && t.status === "skipped"), true);

    const uncRun = await runScenario("lint", 0.55);
    assert.equal(uncRun.res.outcome, "completed");
    assert.equal(uncRun.res.steps_executed, 3);
    assert.match(uncRun.res.text, /ROUTE_UNCERTAIN/);

    // Pre-flight rejects forward/unknown fromStep and invalid bool criteria.
    const reg = new ToolRegistry({ includeBridge: false, includeExternal: false, includeJev: false });
    reg.register(createJevClassifyTool({ url: "http://127.0.0.1:3425/v1/systemone" }));
    try {
      const badRef = await executeRunPlan(
        {
          steps: [
            {
              id: "j1",
              tool: "jev_classify",
              args: {
                mode: "bool",
                fromStep: "missing_step",
                instructions: "Check",
                criteria: { true: "yes", false: "no" },
              },
            },
          ],
        },
        reg,
        makeCtx(dir),
      );
      assert.equal(badRef.outcome, "invalid");
      assert.match(badRef.reason ?? "", /fromStep/);

      const badBool = await executeRunPlan(
        {
          steps: [
            {
              id: "j1",
              tool: "jev_classify",
              args: {
                mode: "bool",
                state: { a: 1 },
                instructions: "Check",
                criteria: { yes: "y", no: "n" },
              },
            },
          ],
        },
        reg,
        makeCtx(dir),
      );
      assert.equal(badBool.outcome, "invalid");
      assert.match(badBool.reason ?? "", /bool mode/);
    } finally {
      await reg.closeAll();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
