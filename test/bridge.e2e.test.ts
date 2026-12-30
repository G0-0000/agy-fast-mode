import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StdioMcpClient } from "../src/providers/mcp-client.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BUNDLE = path.join(REPO_ROOT, "dist", "mcp-server.mjs");

test("bundled MCP facade bridges agy-fast (fff) + run_plan and exits cleanly", async () => {
  assert.equal(existsSync(BUNDLE), true, `Missing bundle ${BUNDLE}; run npm run build first`);
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "afm-e2e-cache-"));
  const client = new StdioMcpClient({
    name: "e2e",
    command: process.execPath,
    args: [BUNDLE],
    env: {
      AGY_FAST_MODE_CACHE_DIR: cacheDir,
      AGY_FAST_SERVER_PATH: "/home/g0/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs",
      AGY_FAST_SEARCH_ENGINE: "fff",
      AGY_FAST_FFF_MODULE: "/home/g0/.pi/agent/npm/node_modules/@ff-labs/fff-node/dist/index.js",
    },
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
