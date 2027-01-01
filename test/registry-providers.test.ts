import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeRunPlan } from "../src/planner.ts";
import { StdioMcpClient } from "../src/providers/mcp-client.ts";
import { ToolRegistry } from "../src/registry.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const ROOT_BUNDLE = path.join(REPO_ROOT, "dist", "mcp-server.mjs");
const AFT_AGY_BUNDLE = path.join(REPO_ROOT, "plugins", "aft-agy", "dist", "aft-agy.mjs");

test("ToolRegistry supports tool-level include, exclude, and per-tool overrides via providers.json", async () => {
  assert.equal(existsSync(AFT_AGY_BUNDLE), true, `Missing ${AFT_AGY_BUNDLE}; build plugins/aft-agy first`);
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "afm-prov-test-"));
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "afm-prov-cache-"));
  const xdgConfig = path.join(tmpDir, "xdg-config");
  const xdgData = path.join(tmpDir, "xdg-data");
  const xdgCache = path.join(tmpDir, "xdg-cache");
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgData, { recursive: true });
  mkdirSync(xdgCache, { recursive: true });
  const providersPath = path.join(tmpDir, "providers.json");
  const sampleFile = path.join(tmpDir, "hello.ts");
  writeFileSync(sampleFile, "export function greet(name: string) { return `hi ${name}`; }\n", "utf8");

  writeFileSync(
    providersPath,
    JSON.stringify({
      providers: [
        {
          name: "aft",
          enabled: true,
          type: "mcp-stdio",
          command: process.execPath,
          args: [AFT_AGY_BUNDLE],
          cwd: tmpDir,
          env: {
            XDG_CONFIG_HOME: xdgConfig,
            XDG_DATA_HOME: xdgData,
            XDG_CACHE_HOME: xdgCache,
            AFT_AGY_EDIT_MODE: "hashline",
            AFT_AGY_OUTSIDE_PROJECT: "refuse",
            AFT_AGY_DISABLE_INDEXES: "1",
          },
          expose: "plan_only",
          toolPrefix: "aft_",
          callTimeoutMs: 60_000,
          include: ["read", "aft_outline", "aft_zoom", "edit"],
          exclude: ["edit"],
          tools: {
            aft_outline: { name: "aft_outline", expose: "eager", readOnly: true, timeoutMs: 45_000 },
            aft_zoom: { name: "aft_zoom", expose: "plan_only", readOnly: true },
            read: { readOnly: true },
          },
        },
      ],
    }),
    "utf8",
  );

  const registry = new ToolRegistry({
    includeBridge: false,
    includeExternal: true,
    includeJev: false,
    providersPath,
  });

  try {
    await registry.ensureInitialized();
    const allNames = registry.listAllToolNames();
    assert.equal(allNames.includes("aft_outline"), true);
    assert.equal(allNames.includes("aft_zoom"), true);
    assert.equal(allNames.includes("aft_read"), true);
    assert.equal(allNames.includes("aft_edit"), false, "exclude must override include");
    assert.equal(allNames.includes("aft_bash"), false, "unlisted tool must be filtered out by include");

    const eagerNames = registry.getEagerTools().map((t) => t.name);
    assert.deepEqual(eagerNames, ["aft_outline"]);
    assert.equal(registry.getTool("aft_read")?.readOnly, true);
    assert.equal(registry.getTool("aft_zoom")?.readOnly, true);

    const plan = await executeRunPlan(
      {
        cwd: tmpDir,
        steps: [
          { id: "o1", tool: "aft_outline", args: { target: "hello.ts", cwd: tmpDir } },
          {
            id: "z1",
            tool: "aft_zoom",
            args: { batch: [{ target: "hello.ts", symbols: ["greet"] }], cwd: tmpDir },
            guard: { ok: true, stdout_contains: "greet" },
          },
        ],
      },
      registry,
      { cwd: tmpDir, readOnlyMode: true, cacheDir },
    );

    assert.equal(plan.outcome, "completed", plan.text);
    assert.equal(plan.steps_executed, 2);
    assert.match(plan.text, /hi \$\{name\}/);
  } finally {
    await registry.closeAll();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("install.mjs copies plugins/aft-agy bundle into target without touching production", () => {
  assert.equal(existsSync(AFT_AGY_BUNDLE), true, `Missing ${AFT_AGY_BUNDLE}; build plugins/aft-agy first`);
  const targetDir = mkdtempSync(path.join(os.tmpdir(), "afm-install-test-"));
  try {
    execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "install.mjs"), "--no-build", "--target", targetDir], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
    assert.equal(existsSync(path.join(targetDir, "dist", "mcp-server.mjs")), true);
    assert.equal(existsSync(path.join(targetDir, "plugins", "aft-agy", "dist", "aft-agy.mjs")), true);
    assert.equal(existsSync(path.join(targetDir, "providers.json")), true);
  } finally {
    rmSync(targetDir, { recursive: true, force: true });
  }
});

test("AGY_FAST_MODE_DISABLE_BRIDGE=1 exposes only run_plan and configured provider tools", async () => {
  assert.equal(existsSync(ROOT_BUNDLE), true, `Missing ${ROOT_BUNDLE}; run npm run build first`);
  assert.equal(existsSync(AFT_AGY_BUNDLE), true, `Missing ${AFT_AGY_BUNDLE}; run npm run build first`);
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "afm-nobridge-"));
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "afm-nobridge-cache-"));
  const xdgConfig = path.join(tmpDir, "xdg-config");
  const xdgData = path.join(tmpDir, "xdg-data");
  const xdgCache = path.join(tmpDir, "xdg-cache");
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgData, { recursive: true });
  mkdirSync(xdgCache, { recursive: true });
  const providersPath = path.join(tmpDir, "providers.json");

  writeFileSync(
    providersPath,
    JSON.stringify({
      providers: [
        {
          name: "aft",
          enabled: true,
          type: "mcp-stdio",
          command: process.execPath,
          args: [AFT_AGY_BUNDLE],
          cwd: tmpDir,
          env: {
            XDG_CONFIG_HOME: xdgConfig,
            XDG_DATA_HOME: xdgData,
            XDG_CACHE_HOME: xdgCache,
            AFT_AGY_OUTSIDE_PROJECT: "ask_to_change",
            AFT_AGY_DISABLE_INDEXES: "1",
          },
          expose: "eager",
          toolPrefix: "aft_",
          exclude: ["bash"],
          tools: {
            aft_search: { name: "aft_search", expose: "eager", readOnly: true },
            read: { name: "aft_read", expose: "eager", readOnly: true },
            aft_delete: { name: "aft_delete", expose: "eager", readOnly: false },
            aft_move: { name: "aft_move", expose: "eager", readOnly: false },
          },
        },
      ],
    }),
    "utf8",
  );

  const client = new StdioMcpClient({
    name: "afm-nobridge",
    command: process.execPath,
    args: [ROOT_BUNDLE],
    cwd: tmpDir,
    env: {
      AGY_FAST_MODE_DISABLE_BRIDGE: "1",
      AGY_FAST_MODE_PROVIDERS: providersPath,
      AGY_FAST_MODE_CACHE_DIR: cacheDir,
    },
    callTimeoutMs: 30_000,
  });

  try {
    const names = (await client.listTools()).map((t) => t.name);
    assert.equal(names.includes("run_plan"), true);
    assert.equal(names.includes("aft_search"), true);
    assert.equal(names.includes("aft_read"), true);
    assert.equal(names.includes("aft_delete"), true);
    assert.equal(names.includes("aft_move"), true);
    for (const forbidden of [
      "batch_search",
      "quick_outline",
      "read_slices",
      "apply_edits",
      "run_checks",
      "aft_bash",
      "aft_aft_delete",
      "aft_aft_move",
    ]) {
      assert.equal(names.includes(forbidden), false, `unexpected tool exposed: ${forbidden}`);
    }
  } finally {
    await client.close();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
