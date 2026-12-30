import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StdioMcpClient } from "../src/providers/mcp-client.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BUNDLE = path.join(REPO_ROOT, "dist", "mcp-server.mjs");

test("bundled MCP facade bridges agy-fast + run_plan and exits cleanly", async () => {
  assert.equal(existsSync(BUNDLE), true, `Missing bundle ${BUNDLE}; run npm run build first`);
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "afm-e2e-cache-"));
  const geminiHome = (process.env.GEMINI_HOME ?? "").trim() || path.join(os.homedir(), ".gemini");
  const serverPath = (process.env.AGY_FAST_SERVER_PATH ?? "").trim() ||
    path.join(geminiHome, "config", "plugins", "agy-fast", "dist", "mcp-server.mjs");
  const fffModule = (process.env.AGY_FAST_FFF_MODULE ?? "").trim();
  const env: NodeJS.ProcessEnv = {
    AGY_FAST_MODE_CACHE_DIR: cacheDir,
    AGY_FAST_SERVER_PATH: serverPath,
    AGY_FAST_JEV_URL: "http://127.0.0.1:3425/v1/systemone",
    AGY_FAST_JEV_MODEL: "group/jev",
  };
  if (fffModule) {
    env.AGY_FAST_SEARCH_ENGINE = process.env.AGY_FAST_SEARCH_ENGINE || "fff";
    env.AGY_FAST_FFF_MODULE = fffModule;
  }
  const client = new StdioMcpClient({
    name: "e2e",
    command: process.execPath,
    args: [BUNDLE],
    env,
    callTimeoutMs: 30_000,
  });

  try {
    const tools = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "apply_edits",
      "batch_search",
      "quick_outline",
      "read_slices",
      "run_checks",
      "run_plan",
    ]);

    const applyEdits = tools.find((t) => t.name === "apply_edits");
    assert.match(applyEdits?.description ?? "", /never wrap in input/i);
    const runPlan = tools.find((t) => t.name === "run_plan");
    const stepsDesc = ((runPlan?.inputSchema as Record<string, unknown>)?.properties as Record<string, Record<string, unknown>>)?.steps?.description;
    assert.match(String(stepsDesc ?? ""), /jev_classify/);

    // Antigravity host schema hygiene: host appends `toolSummary` to top-level required.
    const checkSchema = (node: unknown, ptr: string): void => {
      if (!node || typeof node !== "object" || Array.isArray(node)) return;
      const s = node as Record<string, unknown>;
      if (s.type !== undefined) {
        assert.equal(typeof s.type, "string", `${ptr}: type must be scalar string, not array`);
      }
      if (Array.isArray(s.required)) {
        const req = s.required as string[];
        assert.equal(new Set(req).size, req.length, `${ptr}: duplicate entries in required`);
      }
      if (s.properties && typeof s.properties === "object" && !Array.isArray(s.properties)) {
        for (const [k, v] of Object.entries(s.properties as Record<string, unknown>)) {
          assert.equal(typeof (v as Record<string, unknown>)?.type, "string", `${ptr}.properties.${k}: missing scalar type`);
          checkSchema(v, `${ptr}.properties.${k}`);
        }
      }
      if (s.items) checkSchema(s.items, `${ptr}.items`);
    };

    for (const t of tools) {
      const schema = (t.inputSchema ?? {}) as Record<string, unknown>;
      const topReq = Array.isArray(schema.required) ? (schema.required as string[]) : [];
      const topProps = (schema.properties && typeof schema.properties === "object" ? schema.properties : {}) as Record<string, unknown>;
      assert.equal(topReq.includes("toolSummary"), false, `${t.name}: must not declare toolSummary in required (host injects it)`);
      assert.equal(Object.hasOwn(topProps, "toolSummary"), false, `${t.name}: must not declare toolSummary in properties (host injects it)`);
      assert.notEqual(schema.additionalProperties, false, `${t.name}: top-level must not set additionalProperties: false`);
      // Simulate host injection.
      const hostMergedReq = [...topReq, "toolSummary"];
      assert.equal(new Set(hostMergedReq).size, hostMergedReq.length, `${t.name}: duplicate required after host injects toolSummary`);
      checkSchema(schema, t.name);
    }

    // Live batch_search through agy-fast v0.4.1 with AGY_FAST_SEARCH_ENGINE=fff.
    const searchRes = (await client.callTool("batch_search", {
      cwd: REPO_ROOT,
      toolSummary: "Search localGuard",
      queries: [{ type: "text", pattern: "localGuard", path: REPO_ROOT }],
    })) as { content?: Array<{ text?: string }>; isError?: boolean };
    assert.notEqual(searchRes.isError, true);
    const searchText = searchRes.content?.map((c) => c.text ?? "").join("\n") ?? "";
    assert.match(searchText, /localGuard/);

    // Live run_plan chaining list_dir -> read_text -> terminal.
    const planRes = (await client.callTool("run_plan", {
      cwd: REPO_ROOT,
      toolSummary: "Inspect repo and check node",
      steps: [
        { id: "s1", tool: "list_dir", args: {} },
        { id: "s2", tool: "read_text", args: { path: "package.json", startLine: 1, endLine: 20 }, guard: { ok: true, stdout_contains: "package.json" } },
        { id: "s3", tool: "terminal", args: { command: "echo CHAIN_OK" }, guard: { ok: true, stdout_contains: "agy-fast-mode" } },
      ],
    })) as { content?: Array<{ text?: string }>; isError?: boolean };
    assert.notEqual(planRes.isError, true);
    const planText = planRes.content?.map((c) => c.text ?? "").join("\n") ?? "";
    assert.match(planText, /run_plan: completed \| steps=3\/3 \| bypassed_turns=2/);
    assert.match(planText, /CHAIN_OK/);

    const ledgerFile = path.join(cacheDir, "ledger.jsonl");
    assert.equal(existsSync(ledgerFile), true);
    const ledger = JSON.parse(readFileSync(ledgerFile, "utf8").trim());
    assert.equal(ledger.outcome, "completed");
    assert.equal(ledger.bypassed_turns, 2);
  } finally {
    await client.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
