/**
 * Bridge provider wrapping existing agy-fast dist/mcp-server.mjs over lazy stdio MCP.
 * Keeps fff in-memory index warm across calls and enhances apply_edits description
 * with a concise anti-error hint for models that otherwise wrap args in `input`.
 */
import os from "node:os";
import path from "node:path";
import { normalizeMcpToolResult } from "../receipt.ts";
import type { ToolSpec } from "../types.ts";
import { StdioMcpClient } from "./mcp-client.ts";

const READ_ONLY_TOOLS = new Set(["batch_search", "quick_outline", "read_slices"]);

const DESCRIPTION_NOTES: Record<string, string> = {
  apply_edits: " Pass top-level edits/cwd/toolSummary directly (never wrap in input); overwrite is boolean.",
};

export interface AgyFastBridge {
  client: StdioMcpClient;
  loadTools: () => Promise<ToolSpec[]>;
  close: () => Promise<void>;
}

export function resolveAgyFastServerPath(): string {
  const envPath = (process.env.AGY_FAST_SERVER_PATH ?? "").trim();
  if (envPath) return envPath;
  const geminiHome = (process.env.GEMINI_HOME ?? "").trim() || path.join(os.homedir(), ".gemini");
  return path.join(geminiHome, "config", "plugins", "agy-fast", "dist", "mcp-server.mjs");
}

export function resolveBridgeNodeCommand(
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = (env.AGY_FAST_NODE_BIN ?? "").trim();
  if (override) return override;
  const runner = path.basename(execPath).toLowerCase().replace(/\.exe$/, "");
  return runner === "node" ? execPath : "node";
}

export function createAgyFastBridge(): AgyFastBridge {
  const serverPath = resolveAgyFastServerPath();
  const childEnv: NodeJS.ProcessEnv = {};
  if (process.env.AGY_FAST_SEARCH_ENGINE) {
    childEnv.AGY_FAST_SEARCH_ENGINE = process.env.AGY_FAST_SEARCH_ENGINE;
  }
  if (process.env.AGY_FAST_FFF_MODULE) {
    childEnv.AGY_FAST_FFF_MODULE = process.env.AGY_FAST_FFF_MODULE;
  }
  if (process.env.AGY_FAST_CACHE_DIR) {
    childEnv.AGY_FAST_CACHE_DIR = process.env.AGY_FAST_CACHE_DIR;
  }
  if (process.env.AGY_FAST_ALLOW_OUTSIDE_CWD) {
    childEnv.AGY_FAST_ALLOW_OUTSIDE_CWD = process.env.AGY_FAST_ALLOW_OUTSIDE_CWD;
  }

  const client = new StdioMcpClient({
    name: "agy-fast",
    command: resolveBridgeNodeCommand(),
    args: [serverPath],
    env: childEnv,
    callTimeoutMs: 150_000,
  });

  const loadTools = async (): Promise<ToolSpec[]> => {
    const remoteTools = await client.listTools();
    return remoteTools.map((rt) => {
      const note = DESCRIPTION_NOTES[rt.name] ?? "";
      return {
        name: rt.name,
        description: `${rt.description ?? ""}${note}`.trim(),
        inputSchema: rt.inputSchema ?? { type: "object" },
        expose: "eager",
        readOnly: READ_ONLY_TOOLS.has(rt.name),
        execute: async (args) => {
          const res = await client.callTool(rt.name, args);
          return normalizeMcpToolResult(res);
        },
      };
    });
  };

  return {
    client,
    loadTools,
    close: () => client.close(),
  };
}
