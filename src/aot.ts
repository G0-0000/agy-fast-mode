/**
 * Shared AOT manifest, path resolution, source graph hashing, and transparent launch helpers.
 */
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface CompiledTargetEntry {
  entryPath: string;
  sourceHash: string;
  aotPath: string;
  runtimeHash: string;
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
  runtimeHash: string;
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
const RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const TS_EXT_MAP: Record<string, string[]> = {
  ".js": [".ts", ".tsx", ".mts", ".cts"],
  ".mjs": [".mts", ".ts"],
  ".cjs": [".cts", ".ts"],
  ".jsx": [".tsx"],
};
const JS_RUNNERS = new Set(["node", "bun"]);
const MAX_SOURCE_GRAPH_FILES = 200;
const RELATIVE_IMPORT_RE =
  /(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["'](\.\.?\/[^"']+)["']|\b(?:require|import)\s*\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g;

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

export function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isExecutableFile(filePath: string): boolean {
  if (!isRegularFile(filePath)) return false;
  if (process.platform === "win32") return true;
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function sha256File(filePath: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

function resolveLocalImport(fromFile: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base];
  const ext = path.extname(base).toLowerCase();
  const mappedExts = TS_EXT_MAP[ext];
  if (mappedExts) {
    const stem = base.slice(0, -ext.length);
    for (const mapped of mappedExts) candidates.push(`${stem}${mapped}`);
  }
  for (const resolveExt of RESOLVE_EXTS) candidates.push(`${base}${resolveExt}`);
  for (const resolveExt of RESOLVE_EXTS) candidates.push(path.join(base, `index${resolveExt}`));
  for (const cand of candidates) {
    if (isRegularFile(cand)) return path.resolve(cand);
  }
  return null;
}

/**
 * Hash an entry file together with its bounded relative static import/require closure.
 * For single-file bundles (1 file), returns sha256File(entryPath) directly.
 */
export function hashSourceGraph(entryPath: string): string | null {
  const start = path.resolve(entryPath);
  if (!isRegularFile(start)) return null;

  const visited = new Set<string>([start]);
  const queue: string[] = [start];

  while (queue.length > 0 && visited.size <= MAX_SOURCE_GRAPH_FILES) {
    const current = queue.shift()!;
    let source: string;
    try {
      source = readFileSync(current, "utf8");
    } catch {
      return null;
    }
    RELATIVE_IMPORT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = RELATIVE_IMPORT_RE.exec(source)) !== null) {
      const spec = match[1] || match[2];
      if (!spec) continue;
      const resolved = resolveLocalImport(current, spec);
      if (resolved && !visited.has(resolved)) {
        visited.add(resolved);
        queue.push(resolved);
        if (visited.size > MAX_SOURCE_GRAPH_FILES) break;
      }
    }
  }

  if (visited.size === 1) {
    return sha256File(start);
  }

  const entryDir = path.dirname(start);
  const sorted = [...visited].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const digest = createHash("sha256");
  for (const file of sorted) {
    const fileHash = sha256File(file);
    if (!fileHash) return null;
    const rel = path.relative(entryDir, file).replace(/\\/g, "/");
    digest.update(`${rel}\0${fileHash}\n`);
  }
  return digest.digest("hex");
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === "string" && val.length > 0;
}

export function isValidCompiledTargetEntry(val: unknown): val is CompiledTargetEntry {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const obj = val as Record<string, unknown>;
  return (
    isNonEmptyString(obj.entryPath) &&
    isNonEmptyString(obj.sourceHash) &&
    isNonEmptyString(obj.aotPath) &&
    isNonEmptyString(obj.runtimeHash) &&
    typeof obj.allowCodeFromDisk === "boolean"
  );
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
      typeof parsed.runtimeHash !== "string" ||
      !parsed.targets ||
      typeof parsed.targets !== "object" ||
      Array.isArray(parsed.targets)
    ) {
      return null;
    }
    const cleanTargets: Record<string, CompiledTargetEntry> = {};
    for (const [name, entry] of Object.entries(parsed.targets)) {
      if (isValidCompiledTargetEntry(entry)) {
        cleanTargets[name] = entry;
      }
    }
    return {
      version: 1,
      enabled: parsed.enabled,
      runtimePath: parsed.runtimePath,
      runtimeVersion: typeof parsed.runtimeVersion === "string" ? parsed.runtimeVersion : "",
      runtimeHash: parsed.runtimeHash,
      excluded: Array.isArray(parsed.excluded) ? parsed.excluded.filter((x) => typeof x === "string") : [],
      targets: cleanTargets,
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

  if (!isRegularFile(entryPath)) return null;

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
  if (!target || !isValidCompiledTargetEntry(target)) return fallback("not_compiled");

  // ponytail: pair content-addressed runtimePath with runtimeHash comparison instead of re-hashing ~150 MB binary on every startup
  if (!manifest.runtimeHash || target.runtimeHash !== manifest.runtimeHash) {
    return fallback("runtime_mismatch");
  }

  if (!isExecutableFile(manifest.runtimePath) || !isRegularFile(target.aotPath)) {
    return fallback("artifact_missing");
  }

  const entry = resolveExternalJsEntry(command, args, options?.cwd);
  if (!entry || path.resolve(entry.entryPath) !== path.resolve(target.entryPath)) {
    return fallback("entry_mismatch");
  }

  const currentHash = hashSourceGraph(entry.entryPath);
  if (!currentHash || currentHash !== target.sourceHash) {
    return fallback("stale_hash");
  }

  return {
    command: manifest.runtimePath,
    args: [`--aot-program-file=${target.aotPath}`, ...entry.trailingArgs],
    accelerated: true,
  };
}
