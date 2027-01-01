/**
 * agy-fast-mode unified MCP stdio server (NDJSON JSON-RPC 2.0).
 * Exposes agy-fast's 5 tools (lazily bridged for warm fff index) + run_plan,
 * plus any external provider tools marked expose: "eager" in providers.json.
 */
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { buildRunPlanSchema, executeRunPlan } from "./planner.ts";
import { formatForModel } from "./receipt.ts";
import { ToolRegistry } from "./registry.ts";

const SERVER_NAME = "agy-fast-mode";
const SERVER_VERSION = "0.1.0";

function resolveCacheDir(): string {
  const explicit = (process.env.AGY_FAST_MODE_CACHE_DIR ?? "").trim();
  if (explicit) return explicit;
  const geminiHome = (process.env.GEMINI_HOME ?? "").trim() || path.join(os.homedir(), ".gemini");
  return path.join(geminiHome, "cache", "agy-fast-mode");
}

const cacheDir = resolveCacheDir();
const readOnlyMode = process.env.AGY_FAST_MODE_READONLY === "1" || process.env.AGY_FAST_MODE_READONLY === "true";
const disableBridge =
  process.env.AGY_FAST_MODE_DISABLE_BRIDGE === "1" || process.env.AGY_FAST_MODE_DISABLE_BRIDGE === "true";
const registry = new ToolRegistry({ includeBridge: !disableBridge });

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id: unknown, result: unknown): void {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id: unknown, code: number, message: string): void {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleRequest(msg: Record<string, unknown>): Promise<void> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    sendError(null, -32600, "Invalid Request");
    return;
  }
  const id = msg.id;
  const method = msg.method;
  const params = (msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {}) as Record<string, unknown>;

  if (typeof method !== "string" || method.length === 0) {
    if (id !== undefined) {
      sendError(id, -32600, "Invalid Request: method must be a non-empty string");
    }
    return;
  }

  // Notifications have no id.
  if (id === undefined) return;

  try {
    if (method === "initialize") {
      const requestedVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
      sendResult(id, {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      await registry.ensureInitialized();
      const eager = registry.getEagerTools().map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
      eager.push({
        name: "run_plan",
        description:
          "Execute a deterministic, guarded multi-step DAG (HarnessMM-style) in one MCP call to skip round trips. Supports chained steps (after), closed-set guards (ok, return_code, stdout_contains, stdout_not_contains, stdout_equals, stderr_empty, json_equals), compact output, and internal tools (terminal, read_text, list_dir, plus all configured provider tools). Pass top-level fields directly (never wrap in input).",
        inputSchema: buildRunPlanSchema(registry.listAllToolNames()),
      });
      sendResult(id, { tools: eager });
      return;
    }

    if (method === "tools/call") {
      await registry.ensureInitialized();
      const toolName = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
      const cwd = typeof args.cwd === "string" && args.cwd.trim().length > 0 ? args.cwd.trim() : process.cwd();

      if (toolName === "run_plan") {
        const res = await executeRunPlan(args, registry, { cwd, readOnlyMode, cacheDir });
        const isError = res.outcome === "invalid" || res.outcome === "stopped";
        sendResult(id, {
          content: [{ type: "text", text: res.text }],
          ...(isError ? { isError: true } : {}),
        });
        return;
      }

      const tool = registry.getTool(toolName);
      if (!tool || tool.expose !== "eager") {
        sendError(id, -32602, `Unknown tool: ${toolName}`);
        return;
      }
      if (readOnlyMode && !tool.readOnly) {
        sendResult(id, {
          content: [{ type: "text", text: `Tool '${toolName}' is disabled in AGY_FAST_MODE_READONLY mode.` }],
          isError: true,
        });
        return;
      }

      let receipt;
      try {
        receipt = await tool.execute(args, { cwd, readOnlyMode, cacheDir });
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        sendResult(id, {
          content: [{ type: "text", text: `Tool '${toolName}' failed: ${errText}` }],
          isError: true,
        });
        return;
      }
      const rawOut = receipt.stdout || receipt.stderr || "";
      const formatted = formatForModel(rawOut, cacheDir, toolName);
      sendResult(id, {
        content: [{ type: "text", text: formatted.text }],
        ...(receipt.ok ? {} : { isError: true }),
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await registry.closeAll();
  process.exit(0);
}

process.on("SIGTERM", () => {
  void shutdown();
});
process.on("SIGINT", () => {
  void shutdown();
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendError(null, -32600, "Invalid Request");
    return;
  }
  void handleRequest(parsed as Record<string, unknown>).catch((err) => {
    sendError(null, -32603, err instanceof Error ? err.message : String(err));
  });
});
rl.on("close", () => {
  void shutdown();
});
