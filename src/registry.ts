/**
 * Unified ToolProvider registry supporting built-in tools, agy-fast bridge,
 * and optional external MCP stdio providers configured in providers.json.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeMcpToolResult } from "./receipt.ts";
import { sanitizeSchemaForHost } from "./schema.ts";
import type { ToolExposeMode, ToolSpec } from "./types.ts";
import { createAgyFastBridge } from "./providers/agy-fast-bridge.ts";
import { createFsReadonlyTools } from "./providers/fs-readonly.ts";
import { createJevClassifyTool, isJevConfigured } from "./providers/jev-classify.ts";
import { StdioMcpClient } from "./providers/mcp-client.ts";
import { createTerminalTool, killAllActiveTerminals } from "./providers/terminal.ts";

export interface ExternalProviderConfig {
  name: string;
  enabled?: boolean;
  type: "mcp-stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  expose?: ToolExposeMode;
  toolPrefix?: string;
  readOnly?: boolean;
}

interface ProvidersFile {
  providers?: ExternalProviderConfig[];
}

export function resolveProvidersPath(): string {
  const explicit = (process.env.AGY_FAST_MODE_PROVIDERS ?? "").trim();
  if (explicit) return explicit;
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(selfDir, "..", "providers.json");
}

function loadExternalProviderConfigs(): ExternalProviderConfig[] {
  const filePath = resolveProvidersPath();
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as ProvidersFile;
    if (!Array.isArray(parsed.providers)) return [];
    return parsed.providers.filter(
      (p) => p && p.enabled !== false && p.type === "mcp-stdio" && typeof p.name === "string" && typeof p.command === "string",
    );
  } catch (err) {
    process.stderr.write(`[agy-fast-mode] failed to read providers.json: ${err instanceof Error ? err.message : String(err)}\n`);
    return [];
  }
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolSpec>();
  private readonly closers: Array<() => Promise<void>> = [];
  private initPromise: Promise<void> | null = null;
  private initialized = false;
  private readonly includeBridge: boolean;
  private readonly includeExternal: boolean;

  constructor(options?: { includeBridge?: boolean; includeExternal?: boolean; includeJev?: boolean }) {
    this.includeBridge = options?.includeBridge ?? true;
    this.includeExternal = options?.includeExternal ?? true;

    // Register local built-in plan_only tools immediately.
    this.register(createTerminalTool());
    for (const tool of createFsReadonlyTools()) {
      this.register(tool);
    }
    if (options?.includeJev ?? isJevConfigured()) {
      this.register(createJevClassifyTool());
    }
  }

  register(spec: ToolSpec): void {
    this.tools.set(spec.name, spec);
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      if (this.includeBridge) {
        const bridge = createAgyFastBridge();
        try {
          const bridgeTools = await bridge.loadTools();
          this.closers.push(() => bridge.close());
          for (const t of bridgeTools) {
            if (this.tools.has(t.name)) {
              process.stderr.write(`[agy-fast-mode] bridge tool '${t.name}' skipped: collides with existing built-in tool\n`);
              continue;
            }
            this.register({
              ...t,
              inputSchema: t.expose === "eager" ? sanitizeSchemaForHost(t.inputSchema) : t.inputSchema,
            });
          }
        } catch (err) {
          await bridge.close().catch(() => {});
          process.stderr.write(
            `[agy-fast-mode] agy-fast bridge failed to load (continuing with local tools): ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }

      if (this.includeExternal) {
        for (const cfg of loadExternalProviderConfigs()) {
          const client = new StdioMcpClient({
            name: cfg.name,
            command: cfg.command,
            args: Array.isArray(cfg.args) ? cfg.args : [],
            env: cfg.env,
            cwd: cfg.cwd,
          });
          try {
            const remoteTools = await client.listTools();
            this.closers.push(() => client.close());
            const prefix = cfg.toolPrefix ?? `${cfg.name}_`;
            const expose: ToolExposeMode = cfg.expose === "eager" ? "eager" : "plan_only";
            const readOnly = cfg.readOnly === true;
            for (const rt of remoteTools) {
              const localName = `${prefix}${rt.name}`;
              if (this.tools.has(localName)) continue;
              this.register({
                name: localName,
                description: rt.description ?? "",
                inputSchema: expose === "eager"
                  ? sanitizeSchemaForHost(rt.inputSchema)
                  : (rt.inputSchema ?? { type: "object" }),
                expose,
                readOnly,
                execute: async (args) => {
                  const res = await client.callTool(rt.name, args);
                  return normalizeMcpToolResult(res);
                },
              });
            }
          } catch (err) {
            await client.close().catch(() => {});
            process.stderr.write(
              `[agy-fast-mode] external provider '${cfg.name}' failed to load: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          }
        }
      }

      this.initialized = true;
    })();

    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  getTool(name: string): ToolSpec | undefined {
    return this.tools.get(name);
  }

  getEagerTools(): ToolSpec[] {
    const out: ToolSpec[] = [];
    for (const tool of this.tools.values()) {
      if (tool.expose === "eager") out.push(tool);
    }
    return out;
  }

  listAllToolNames(): string[] {
    return [...this.tools.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  async closeAll(): Promise<void> {
    killAllActiveTerminals();
    const list = this.closers.splice(0, this.closers.length);
    await Promise.allSettled(list.map((fn) => fn()));
  }
}
