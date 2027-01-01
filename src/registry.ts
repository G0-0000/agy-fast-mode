/**
 * Unified ToolProvider registry supporting built-in tools, agy-fast bridge,
 * and optional external MCP stdio providers configured in providers.json.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveAcceleratedCommand, resolvePluginRoot } from "./aot.ts";
import { normalizeMcpToolResult } from "./receipt.ts";
import { sanitizeSchemaForHost } from "./schema.ts";
import type { ToolExposeMode, ToolSpec } from "./types.ts";
import { createAgyFastBridge } from "./providers/agy-fast-bridge.ts";
import { createFsReadonlyTools } from "./providers/fs-readonly.ts";
import { createJevClassifyTool, isJevConfigured } from "./providers/jev-classify.ts";
import { StdioMcpClient } from "./providers/mcp-client.ts";
import { createTerminalTool, killAllActiveTerminals } from "./providers/terminal.ts";

export interface ExternalToolOverride {
  expose?: ToolExposeMode;
  readOnly?: boolean;
  name?: string;
  timeoutMs?: number;
}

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
  callTimeoutMs?: number;
  include?: string[];
  exclude?: string[];
  tools?: Record<string, ExternalToolOverride>;
}

interface ProvidersFile {
  providers?: ExternalProviderConfig[];
}

export function resolveProvidersPath(explicitPath?: string): string {
  const explicit = (explicitPath ?? process.env.AGY_FAST_MODE_PROVIDERS ?? "").trim();
  if (explicit) return explicit;
  return path.join(resolvePluginRoot(import.meta.url), "providers.json");
}

function loadExternalProviderConfigs(providersPath?: string): ExternalProviderConfig[] {
  const filePath = resolveProvidersPath(providersPath);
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
  private readonly providersPath?: string;
  private readonly cacheDir?: string;

  constructor(options?: {
    includeBridge?: boolean;
    includeExternal?: boolean;
    includeJev?: boolean;
    providersPath?: string;
    cacheDir?: string;
  }) {
    this.includeBridge = options?.includeBridge ?? true;
    this.includeExternal = options?.includeExternal ?? true;
    this.providersPath = options?.providersPath;
    this.cacheDir = options?.cacheDir;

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
        for (const cfg of loadExternalProviderConfigs(this.providersPath)) {
          const rawArgs = Array.isArray(cfg.args) ? cfg.args : [];
          let activeClient: StdioMcpClient | null = null;
          try {
            const launch = resolveAcceleratedCommand(cfg.name, cfg.command, rawArgs, {
              cacheDir: this.cacheDir,
              cwd: cfg.cwd,
            });
            const makeClient = (command: string, args: string[]) =>
              new StdioMcpClient({
                name: cfg.name,
                command,
                args,
                env: cfg.env,
                cwd: cfg.cwd,
                callTimeoutMs:
                  typeof cfg.callTimeoutMs === "number" && cfg.callTimeoutMs > 0 ? cfg.callTimeoutMs : undefined,
              });

            activeClient = makeClient(launch.command, launch.args);
            let remoteTools;
            try {
              remoteTools = await activeClient.listTools();
            } catch (aotErr) {
              if (!launch.accelerated) throw aotErr;
              await activeClient.close().catch(() => {});
              process.stderr.write(
                `[agy-fast-mode] AOT launch failed for '${cfg.name}', falling back to original command: ${aotErr instanceof Error ? aotErr.message : String(aotErr)}\n`,
              );
              activeClient = makeClient(cfg.command, rawArgs);
              remoteTools = await activeClient.listTools();
            }

            const boundClient = activeClient;
            this.closers.push(() => boundClient.close());
            const prefix = cfg.toolPrefix ?? `${cfg.name}_`;
            const defaultExpose: ToolExposeMode = cfg.expose === "eager" ? "eager" : "plan_only";
            const defaultReadOnly = cfg.readOnly === true;
            const includeSet = Array.isArray(cfg.include) ? new Set(cfg.include) : null;
            const excludeSet = Array.isArray(cfg.exclude) ? new Set(cfg.exclude) : null;
            const overrides = cfg.tools && typeof cfg.tools === "object" ? cfg.tools : {};
            for (const rt of remoteTools) {
              if (includeSet && !includeSet.has(rt.name)) continue;
              if (excludeSet && excludeSet.has(rt.name)) continue;
              const override = Object.hasOwn(overrides, rt.name) ? overrides[rt.name] : undefined;
              const localName = typeof override?.name === "string" && override.name.trim().length > 0
                ? override.name.trim()
                : `${prefix}${rt.name}`;
              if (this.tools.has(localName)) {
                process.stderr.write(
                  `[agy-fast-mode] external tool '${cfg.name}:${rt.name}' as '${localName}' skipped: collides with existing tool\n`,
                );
                continue;
              }
              const expose: ToolExposeMode =
                override?.expose === "eager" || override?.expose === "plan_only"
                  ? override.expose
                  : defaultExpose;
              const readOnly = typeof override?.readOnly === "boolean" ? override.readOnly : defaultReadOnly;
              const toolTimeoutMs = typeof override?.timeoutMs === "number" && override.timeoutMs > 0
                ? override.timeoutMs
                : undefined;
              this.register({
                name: localName,
                description: rt.description ?? "",
                inputSchema: expose === "eager"
                  ? sanitizeSchemaForHost(rt.inputSchema)
                  : (rt.inputSchema ?? { type: "object" }),
                expose,
                readOnly,
                execute: async (args) => {
                  const res = await boundClient.callTool(rt.name, args, toolTimeoutMs);
                  return normalizeMcpToolResult(res);
                },
              });
            }
          } catch (err) {
            await activeClient?.close().catch(() => {});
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
