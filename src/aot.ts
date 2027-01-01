/**
 * Shared AOT manifest, path resolution, and transparent launch acceleration helpers.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface CompiledTargetEntry {
  entryPath: string;
  sourceHash: string;
  aotPath: string;
  allowCodeFromDisk: boolean;
  compiledAt: string;
  sizeBytes: number;
  buildMs: number;
}

export interface CompileManifest {
  version: 1;
  enabled: boolean;
  runtimePath: string;
  runtimeVersion: string;
  excluded: string[];
  targets: Record<string, CompiledTargetEntry>;
}

export interface ResolvedJsEntry {
  entryPath: string;
  trailingArgs: string[];
}

export interface AcceleratedCommandResult {
  command: string;
  args: string[];
  accelerated: boolean;
  reason?: string;
}

const JS_TS_EXTS = new Set([".mjs", ".js", ".cjs", ".ts", ".mts", ".cts"]);
const JS_RUNNERS = new Set(["node", "bun"]);

export function resolveGeminiHome(): string {
  return (process.env.GEMINI_HOME ?? "").trim() || path.join(os.homedir(), ".gemini");
}

export function resolveCacheDir(explicit?: string): string {
  const override = (explicit ?? process.env.AGY_FAST_MODE_CACHE_DIR ?? "").trim();
  if (override) return override;
  return path.join(resolveGeminiHome(), "cache", "agy-fast-mode");
}

export function resolveCompileManifestPath(cacheDir?: string): string {
  return path.join(resolveCacheDir(cacheDir), "compile.json");
}

export function resolveHubEnvPath(cacheDir?: string): string {
  return path.join(resolveCacheDir(cacheDir), "hub.env");
}

export function resolvePluginRoot(fallbackImportMetaUrl?: string): string {
  const explicit = (process.env.AGY_FAST_MODE_PLUGIN_ROOT ?? "").trim();
  if (explicit) return path.resolve(explicit);

  if (fallbackImportMetaUrl && !fallbackImportMetaUrl.includes("$bunfs")) {
    try {
      return path.resolve(path.dirname(fileURLToPath(fallbackImportMetaUrl)), "..");
    } catch {
      /* fall through to execPath / default */
    }
  }

  const execDir = path.dirname(path.resolve(process.execPath));
  for (const candidate of [execDir, path.dirname(execDir)]) {
    if (!candidate.includes("$bunfs") && existsSync(path.join(candidate, "providers.json"))) {
      return candidate;
    }
  }

  return path.join(resolveGeminiHome(), "config", "plugins", "agy-fast-mode");
}

export function sha256File(filePath: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

export function readCompileManifest(cacheDir?: string): CompileManifest | null {
  const manifestPath = resolveCompileManifestPath(cacheDir);
  if (!existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<CompileManifest>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      typeof parsed.enabled !== "boolean" ||
      typeof parsed.runtimePath !== "string" ||
      !parsed.targets ||
      typeof parsed.targets !== "object" ||
      Array.isArray(parsed.targets)
    ) {
      return null;
    }
    return {
      version: 1,
      enabled: parsed.enabled,
      runtimePath: parsed.runtimePath,
      runtimeVersion: typeof parsed.runtimeVersion === "string" ? parsed.runtimeVersion : "",
      excluded: Array.isArray(parsed.excluded) ? parsed.excluded.filter((x) => typeof x === "string") : [],
      targets: parsed.targets as Record<string, CompiledTargetEntry>,
    };
  } catch {
    return null;
  }
}

export function isAotDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const val = (env.AGY_FAST_MODE_DISABLE_AOT ?? "").trim().toLowerCase();
  return val === "1" || val === "true";
}

export function resolveExternalJsEntry(
  command: string,
  args: string[],
  cwd?: string,
): ResolvedJsEntry | null {
  const runner = path.basename(command).toLowerCase().replace(/\.exe$/, "");
  if (!JS_RUNNERS.has(runner)) return null;
  if (!Array.isArray(args) || args.length === 0) return null;
  const first = args[0];
  if (typeof first !== "string" || first.length === 0 || first.startsWith("-")) return null;

  const entryPath = path.isAbsolute(first) ? first : path.resolve(cwd || process.cwd(), first);
  const ext = path.extname(entryPath).toLowerCase();
  if (!JS_TS_EXTS.has(ext)) return null;

  try {
    if (!existsSync(entryPath) || !statSync(entryPath).isFile()) return null;
  } catch {
    return null;
  }

  return { entryPath, trailingArgs: args.slice(1) };
}

export function resolveAcceleratedCommand(
  providerName: string,
  command: string,
  args: string[],
  options?: { cacheDir?: string; cwd?: string },
): AcceleratedCommandResult {
  const fallback = (reason: string): AcceleratedCommandResult => ({
    command,
    args,
    accelerated: false,
    reason,
  });

  if (isAotDisabledByEnv()) return fallback("disabled_by_env");

  const manifest = readCompileManifest(options?.cacheDir);
  if (!manifest || !manifest.enabled) return fallback("not_enabled");
  if (manifest.excluded.includes(providerName)) return fallback("excluded");

  const target = Object.hasOwn(manifest.targets, providerName) ? manifest.targets[providerName] : undefined;
  if (!target) return fallback("not_compiled");

  if (!manifest.runtimePath || !target.aotPath || !existsSync(manifest.runtimePath) || !existsSync(target.aotPath)) {
    return fallback("artifact_missing");
  }

  const entry = resolveExternalJsEntry(command, args, options?.cwd);
  if (!entry || path.resolve(entry.entryPath) !== path.resolve(target.entryPath)) {
    return fallback("entry_mismatch");
  }

  const currentHash = sha256File(entry.entryPath);
  if (!currentHash || currentHash !== target.sourceHash) {
    return fallback("stale_hash");
  }

  return {
    command: manifest.runtimePath,
    args: [`--aot-program-file=${target.aotPath}`, ...entry.trailingArgs],
    accelerated: true,
  };
}
