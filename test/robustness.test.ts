import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { buildSafeChildEnv, StdioMcpClient } from "../src/providers/mcp-client.ts";
import { sanitizeSchemaForHost } from "../src/schema.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BUNDLE = path.join(REPO_ROOT, "dist", "mcp-server.mjs");

test("buildSafeChildEnv excludes secrets and preserves safe baseline", () => {
  const env = buildSafeChildEnv(
    { CUSTOM_FLAG: "1" },
    {
      PATH: "/usr/bin",
      HOME: "/tmp/home",
      AGY_FAST_JEV_API_KEY: "top-secret-jev",
      OPENAI_API_KEY: "top-secret-openai",
      DB_PASSWORD: "secret",
    },
  );
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/tmp/home");
  assert.equal(env.CUSTOM_FLAG, "1");
  assert.equal(env.AGY_FAST_JEV_API_KEY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.DB_PASSWORD, undefined);
});

test("sanitizeSchemaForHost removes toolSummary, folds union types, and deduplicates required", () => {
  const cleaned = sanitizeSchemaForHost({
    type: "object",
    additionalProperties: false,
    required: ["toolSummary", "a", "a"],
    properties: {
      toolSummary: { type: "string" },
      a: { type: ["string", "null"] },
      b: { description: "untyped" },
    },
  });
  assert.equal(cleaned.additionalProperties, undefined);
  assert.deepEqual(cleaned.required, ["a"]);
  const props = cleaned.properties as Record<string, Record<string, unknown>>;
  assert.equal(Object.hasOwn(props, "toolSummary"), false);
  assert.equal(props.a.type, "string");
  assert.equal(props.b.type, "string");
});

test("StdioMcpClient ignores JSON null lines and does not leak parent secrets", async () => {
  const mockServer = `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write("null\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } }) + "\\n");
      } else if (msg.method === "tools/list") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo_env", inputSchema: { type: "object" } }] } }) + "\\n");
      } else if (msg.method === "tools/call") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ hasSecret: Boolean(process.env.AGY_FAST_JEV_API_KEY), hasExplicit: process.env.EXPLICIT_OK === "yes" }) }] } }) + "\\n");
      }
    });
  `;
  const prevSecret = process.env.AGY_FAST_JEV_API_KEY;
  process.env.AGY_FAST_JEV_API_KEY = "must-not-leak";
  const client = new StdioMcpClient({
    name: "mock-null",
    command: process.execPath,
    args: ["-e", mockServer],
    env: { EXPLICIT_OK: "yes" },
    callTimeoutMs: 5_000,
  });
  try {
    const tools = await client.listTools();
    assert.equal(tools[0].name, "echo_env");
    const res = (await client.callTool("echo_env", {})) as { content: Array<{ text: string }> };
    const parsed = JSON.parse(res.content[0].text) as { hasSecret: boolean; hasExplicit: boolean };
    assert.equal(parsed.hasSecret, false);
    assert.equal(parsed.hasExplicit, true);
  } finally {
    await client.close();
    if (prevSecret === undefined) delete process.env.AGY_FAST_JEV_API_KEY;
    else process.env.AGY_FAST_JEV_API_KEY = prevSecret;
  }
});

test("server handles NDJSON null / missing method and fails soft when bridge is missing", async () => {
  assert.equal(existsSync(BUNDLE), true, `Missing bundle ${BUNDLE}; run npm run build first`);
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "afm-rob-"));
  const child = spawn(process.execPath, [BUNDLE], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      AGY_FAST_MODE_CACHE_DIR: cacheDir,
      AGY_FAST_SERVER_PATH: "/nonexistent/agy-fast-missing.mjs",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  rl.on("line", (line) => {
    lines.push(JSON.parse(line) as Record<string, unknown>);
    waiters.shift()?.();
  });
  const nextMsg = async (): Promise<Record<string, unknown>> => {
    if (lines.length > 0) return lines.shift()!;
    await new Promise<void>((resolve) => waiters.push(resolve));
    return lines.shift()!;
  };

  try {
    child.stdin.write("null\n");
    const rNull = await nextMsg();
    assert.equal((rNull.error as { code?: number })?.code, -32600);

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1 }) + "\n");
    const rNoMethod = await nextMsg();
    assert.equal(rNoMethod.id, 1);
    assert.equal((rNoMethod.error as { code?: number })?.code, -32600);

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    const rList = await nextMsg();
    const tools = (rList.result as { tools: Array<{ name: string }> }).tools;
    assert.deepEqual(tools.map((t) => t.name), ["run_plan"]);
  } finally {
    rl.close();
    child.stdin.end();
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
