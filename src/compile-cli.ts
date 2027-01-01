/**
 * Pi-Bolt-style AOT compiler CLI for agy-fast-mode hub and external JS/TS MCP providers.
 * Uses a content-addressed isolated copy of an AOT-capable bun binary
 * (--compile --aot --no-compile-runtime).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  hashSourceGraph,
  isExecutableFile,
  isRegularFile,
  readCompileManifest,
  resolveCacheDir,
  resolveCompileManifestPath,
  resolveExternalJsEntry,
  resolveGeminiHome,
  resolveHubEnvPath,
  resolvePluginRoot,
  sha256File,
  type CompiledTargetEntry,
  type CompileManifest,
} from "./aot.ts";

export interface DiscoveredTarget {
  name: string;
  kind: "hub" | "provider";
  entryPath: string;
  allowCodeFromDisk: boolean;
}

export interface SkippedTarget {
  name: string;
  reason: string;
}

export interface DiscoveryResult {
  targets: DiscoveredTarget[];
  skipped: SkippedTarget[];
}

export interface RuntimeProbe {
  path: string;
  version: string;
}

interface IsolatedRuntime extends RuntimeProbe {
  hash: string;
}

interface ProvidersConfigFile {
  providers?: Array<{
    name?: string;
    enabled?: boolean;
    type?: string;
    command?: string;
    args?: string[];
    cwd?: string;
  }>;
}

function sanitizeName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned : "target";
}

function targetAotFilename(name: string): string {
  const hash12 = createHash("sha256").update(name).digest("hex").slice(0, 12);
  return `${sanitizeName(name)}-${hash12}.aot`;
}

function atomicWriteText(dest: string, content: string): void {
  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, dest);
}

function atomicWriteJson(dest: string, obj: unknown): void {
  atomicWriteText(dest, `${JSON.stringify(obj, null, 2)}\n`);
}

function parseListOpt(raw: string, flag: string): string[] {
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) {
    throw new Error(`Option ${flag} requires at least one comma-separated target name.`);
  }
  return items;
}

function needsAllowCodeFromDisk(entryPath: string): boolean {
  try {
    const source = readFileSync(entryPath, "utf8");
    return /\bimport\s*\(|\bcreateRequire\s*\(|\brequire\s*\(|\bnew\s+Worker\s*\(/.test(source);
  } catch {
    return false;
  }
}

export function discoverTargets(targetDir: string): DiscoveryResult {
  const resolvedRoot = path.resolve(targetDir);
  const targets: DiscoveredTarget[] = [];
  const skipped: SkippedTarget[] = [];

  const hubEntry = path.join(resolvedRoot, "dist", "mcp-server.mjs");
  if (isRegularFile(hubEntry)) {
    targets.push({
      name: "hub",
      kind: "hub",
      entryPath: hubEntry,
      allowCodeFromDisk: false,
    });
  } else {
    skipped.push({ name: "hub", reason: "dist/mcp-server.mjs not found" });
  }

  const seenProviderNames = new Set<string>();
  const providersPath = path.join(resolvedRoot, "providers.json");
  if (existsSync(providersPath)) {
    try {
      const parsed = JSON.parse(readFileSync(providersPath, "utf8")) as ProvidersConfigFile;
      if (Array.isArray(parsed.providers)) {
        for (const p of parsed.providers) {
          if (!p || typeof p.name !== "string" || p.name.length === 0) continue;
          if (p.enabled === false) {
            skipped.push({ name: p.name, reason: "disabled" });
            continue;
          }
          if (p.type !== "mcp-stdio" || typeof p.command !== "string") {
            skipped.push({ name: p.name, reason: "unsupported_provider_type" });
            continue;
          }
          if (p.name === "hub") {
            skipped.push({ name: p.name, reason: "reserved_name" });
            continue;
          }
          if (seenProviderNames.has(p.name)) {
            skipped.push({ name: p.name, reason: "duplicate_name" });
            continue;
          }
          const resolved = resolveExternalJsEntry(p.command, Array.isArray(p.args) ? p.args : [], p.cwd);
          if (!resolved) {
            skipped.push({ name: p.name, reason: "non_js_or_inline" });
            continue;
          }
          seenProviderNames.add(p.name);
          targets.push({
            name: p.name,
            kind: "provider",
            entryPath: resolved.entryPath,
            allowCodeFromDisk: needsAllowCodeFromDisk(resolved.entryPath),
          });
        }
      }
    } catch (err) {
      skipped.push({
        name: "providers.json",
        reason: `invalid_json: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return { targets, skipped };
}

function resolveExecutablePath(candidate: string): string | null {
  if (!candidate) return null;
  if (candidate.includes("/") || candidate.includes("\\")) {
    const abs = path.resolve(candidate);
    return isExecutableFile(abs) ? abs : null;
  }
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", [candidate], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
    const first = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (!first) return null;
    const abs = path.resolve(first);
    return isExecutableFile(abs) ? abs : null;
  } catch {
    return null;
  }
}

export function probeAotBun(candidate: string): RuntimeProbe | null {
  const absPath = resolveExecutablePath(candidate);
  if (!absPath) return null;
  try {
    const help = execFileSync(absPath, ["build", "--help"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    });
    if (!help.includes("--aot") || !help.includes("--no-compile-runtime")) {
      return null;
    }
    const version = execFileSync(absPath, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    }).trim();
    return { path: absPath, version };
  } catch {
    return null;
  }
}

export function findPiBoltCachedRuntimes(): string[] {
  const cacheRoot = path.join(os.homedir(), ".pi-bolt", "cache");
  if (!existsSync(cacheRoot)) return [];
  const found: Array<{ file: string; mtimeMs: number }> = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth === 0 && !ent.name.includes("pi-bolt-runtime")) continue;
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name === "bun") {
        try {
          found.push({ file: full, mtimeMs: statSync(full).mtimeMs });
        } catch {
          /* ignore */
        }
      }
    }
  };

  walk(cacheRoot, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.map((x) => x.file);
}

function findIsolatedCachedRuntimes(runtimeDir: string): string[] {
  if (!existsSync(runtimeDir)) return [];
  const found: Array<{ file: string; mtimeMs: number }> = [];
  try {
    for (const ent of readdirSync(runtimeDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.startsWith("bun-aot")) continue;
      const full = path.join(runtimeDir, ent.name);
      try {
        found.push({ file: full, mtimeMs: statSync(full).mtimeMs });
      } catch {
        /* ignore */
      }
    }
  } catch {
    return [];
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.map((x) => x.file);
}

function ensureAotRuntime(cacheDir: string, explicitRuntime?: string): IsolatedRuntime {
  const runtimeDir = path.join(cacheDir, "runtime");
  const candidates: string[] = [];
  if (explicitRuntime?.trim()) candidates.push(explicitRuntime.trim());
  const envBun = (process.env.AGY_FAST_AOT_BUN ?? "").trim();
  if (envBun) candidates.push(envBun);
  candidates.push(...findIsolatedCachedRuntimes(runtimeDir));
  candidates.push(...findPiBoltCachedRuntimes());
  candidates.push("bun");

  const seen = new Set<string>();
  let matched: RuntimeProbe | null = null;
  for (const cand of candidates) {
    const resolved = resolveExecutablePath(cand);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    const probe = probeAotBun(resolved);
    if (probe) {
      matched = probe;
      break;
    }
  }

  if (!matched) {
    throw new Error(
      "No AOT-capable bun runtime found (requires `bun build --aot --no-compile-runtime`). Pass --runtime <path> or set AGY_FAST_AOT_BUN.",
    );
  }

  const hash = sha256File(matched.path);
  if (!hash) {
    throw new Error(`Failed to hash AOT runtime binary: ${matched.path}`);
  }

  const ext = process.platform === "win32" ? ".exe" : "";
  const isolatedPath = path.join(runtimeDir, `bun-aot-${hash.slice(0, 12)}${ext}`);
  if (path.resolve(matched.path) === path.resolve(isolatedPath)) {
    return { path: isolatedPath, version: matched.version, hash };
  }

  const dstHash = isExecutableFile(isolatedPath) ? sha256File(isolatedPath) : null;
  if (dstHash !== hash) {
    mkdirSync(runtimeDir, { recursive: true });
    const tmp = `${isolatedPath}.tmp-${process.pid}`;
    copyFileSync(matched.path, tmp);
    chmodSync(tmp, 0o755);
    renameSync(tmp, isolatedPath);
  }

  return { path: isolatedPath, version: matched.version, hash };
}

function syncHubEnv(cacheDir: string, manifest: CompileManifest): boolean {
  const hubEnvPath = resolveHubEnvPath(cacheDir);
  const hub = manifest.targets.hub;
  if (
    manifest.enabled &&
    hub &&
    !manifest.excluded.includes("hub") &&
    hub.runtimeHash === manifest.runtimeHash &&
    isExecutableFile(manifest.runtimePath) &&
    isRegularFile(hub.aotPath)
  ) {
    const content = [
      `AOT_RUNTIME=${manifest.runtimePath}`,
      `AOT_PROGRAM=${hub.aotPath}`,
      `AOT_SOURCE=${hub.entryPath}`,
      "",
    ].join("\n");
    atomicWriteText(hubEnvPath, content);
    return true;
  }
  if (existsSync(hubEnvPath)) {
    rmSync(hubEnvPath, { force: true });
  }
  return false;
}

function computeTargetStatus(
  target: DiscoveredTarget,
  manifest: CompileManifest | null,
): "fresh" | "stale" | "missing" | "excluded" | "not_compiled" | "disabled" {
  if (!manifest) return "not_compiled";
  if (manifest.excluded.includes(target.name)) return "excluded";
  if (!manifest.enabled) return "disabled";
  const entry = Object.hasOwn(manifest.targets, target.name) ? manifest.targets[target.name] : undefined;
  if (!entry) return "not_compiled";
  if (entry.runtimeHash !== manifest.runtimeHash) return "stale";
  if (!isExecutableFile(manifest.runtimePath) || !isRegularFile(entry.aotPath)) return "missing";
  if (path.resolve(entry.entryPath) !== path.resolve(target.entryPath)) return "stale";
  const curHash = hashSourceGraph(target.entryPath);
  if (!curHash || curHash !== entry.sourceHash) return "stale";
  return "fresh";
}

function compileOneTarget(
  runtime: IsolatedRuntime,
  cacheDir: string,
  target: DiscoveredTarget,
): CompiledTargetEntry {
  const outDir = path.join(cacheDir, "aot");
  mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, targetAotFilename(target.name));
  const tmpOut = `${outPath}.tmp-${process.pid}`;

  const beforeHash = hashSourceGraph(target.entryPath);
  if (!beforeHash) {
    throw new Error(`Failed to hash source before compile: ${target.entryPath}`);
  }

  const args = [
    "build",
    target.entryPath,
    "--compile",
    "--aot",
    "--no-compile-runtime",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    ...(target.allowCodeFromDisk ? ["--aot-allow-code-from-disk"] : []),
    "--outfile",
    tmpOut,
  ];
  const t0 = performance.now();
  try {
    execFileSync(runtime.path, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 180_000,
    });
    const afterHash = hashSourceGraph(target.entryPath);
    if (!afterHash || afterHash !== beforeHash) {
      throw new Error(`Source changed during compilation (TOCTOU): ${target.entryPath}`);
    }
    renameSync(tmpOut, outPath);
    const buildMs = Math.round(performance.now() - t0);
    const sizeBytes = statSync(outPath).size;
    return {
      entryPath: target.entryPath,
      sourceHash: afterHash,
      aotPath: outPath,
      runtimeHash: runtime.hash,
      allowCodeFromDisk: target.allowCodeFromDisk,
      compiledAt: new Date().toISOString(),
      sizeBytes,
      buildMs,
    };
  } catch (err) {
    rmSync(tmpOut, { force: true });
    throw err;
  }
}

interface ParsedMcpConfig {
  mcpServers?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

function validateWireMcpConfig(targetDir: string): { mcpConfigPath: string; parsed: ParsedMcpConfig } {
  if (process.platform === "win32") {
    throw new Error("--wire-mcp is currently supported on POSIX platforms only (uses /bin/sh dist/run-mcp.sh).");
  }
  const mcpConfigPath = path.join(targetDir, "mcp_config.json");
  if (!isRegularFile(mcpConfigPath)) {
    throw new Error(`mcp_config.json not found: ${mcpConfigPath}`);
  }
  const launcherPath = path.join(targetDir, "dist", "run-mcp.sh");
  if (!isRegularFile(launcherPath)) {
    throw new Error(`Launcher script not found: ${launcherPath}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(mcpConfigPath, "utf8"));
  } catch (err) {
    throw new Error(`Invalid JSON in ${mcpConfigPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Expected JSON object in ${mcpConfigPath}`);
  }
  return { mcpConfigPath, parsed: raw as ParsedMcpConfig };
}

function isAlreadyWiredFast(fastCfg: Record<string, unknown>): boolean {
  const args = fastCfg.args;
  return (
    fastCfg.command === "/bin/sh" &&
    Array.isArray(args) &&
    args.length === 1 &&
    args[0] === "${PLUGIN_ROOT}/dist/run-mcp.sh"
  );
}

function wireMcpConfig(targetDir: string): {
  mcpConfigPath: string;
  backupPath: string | null;
  alreadyWired: boolean;
} {
  const { mcpConfigPath, parsed } = validateWireMcpConfig(targetDir);
  if (!parsed.mcpServers || typeof parsed.mcpServers !== "object" || Array.isArray(parsed.mcpServers)) {
    parsed.mcpServers = {};
  }
  const existingFast =
    parsed.mcpServers.fast && typeof parsed.mcpServers.fast === "object" && !Array.isArray(parsed.mcpServers.fast)
      ? parsed.mcpServers.fast
      : {};

  if (isAlreadyWiredFast(existingFast)) {
    return { mcpConfigPath, backupPath: null, alreadyWired: true };
  }

  const backupPath = `${mcpConfigPath}.bak-before-aot`;
  let createdBackup: string | null = null;
  try {
    copyFileSync(mcpConfigPath, backupPath, fsConstants.COPYFILE_EXCL);
    createdBackup = backupPath;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      throw err;
    }
    createdBackup = backupPath;
  }

  parsed.mcpServers.fast = {
    ...existingFast,
    command: "/bin/sh",
    args: ["${PLUGIN_ROOT}/dist/run-mcp.sh"],
  };
  atomicWriteJson(mcpConfigPath, parsed);
  return { mcpConfigPath, backupPath: createdBackup, alreadyWired: false };
}

function commitManifestWithOptionalWire(
  cacheDir: string,
  manifestPath: string,
  nextManifest: CompileManifest,
  targetDir: string,
  shouldWire: boolean,
): {
  hubEnvActive: boolean;
  mcpWire: { mcpConfigPath: string; backupPath: string | null; alreadyWired: boolean } | null;
} {
  const hubEnvPath = resolveHubEnvPath(cacheDir);
  const prevManifest = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null;
  const prevHubEnv = existsSync(hubEnvPath) ? readFileSync(hubEnvPath, "utf8") : null;

  atomicWriteJson(manifestPath, nextManifest);
  const hubEnvActive = syncHubEnv(cacheDir, nextManifest);

  let mcpWire: { mcpConfigPath: string; backupPath: string | null; alreadyWired: boolean } | null = null;
  if (shouldWire) {
    try {
      mcpWire = wireMcpConfig(targetDir);
    } catch (err) {
      if (prevManifest !== null) atomicWriteText(manifestPath, prevManifest);
      else rmSync(manifestPath, { force: true });
      if (prevHubEnv !== null) atomicWriteText(hubEnvPath, prevHubEnv);
      else rmSync(hubEnvPath, { force: true });
      throw err;
    }
  }
  return { hubEnvActive, mcpWire };
}

function formatHelp(): string {
  return `Usage: agy-fast-mode compile [options]

Note: compiling alone accelerates external providers via ToolRegistry.
      To accelerate the hub process itself, pass --wire-mcp once.
      When compiling a non-default --target, pass a separate --cache-dir
      to avoid overwriting the default production manifest.

Options:
  --target DIR       Plugin directory containing dist/mcp-server.mjs and providers.json
  --prod             Use <GEMINI_HOME>/config/plugins/agy-fast-mode as target
  --cache-dir DIR    Cache directory for compile.json, hub.env, runtime/, and aot/
  --runtime PATH     Explicit path to an AOT-capable bun binary
  --list             List discovered compilable/skipped targets and stop
  --status           Show compile.json state and per-target hash status
  --only a,b         Compile only the named targets (keeps compatible compiled entries)
  --exclude a,b      Persist exclusions and remove their compiled entries
  --include a,b      Remove names from persisted exclusions
  --no-exclude       Clear persisted exclusions
  --off              Disable AOT (enabled=false) and remove hub.env
  --wire-mcp         Back up mcp_config.json (once) and switch mcpServers.fast to /bin/sh dist/run-mcp.sh
  -h, --help         Show this help
`;
}

export interface CompileCliOptions {
  targetDir: string;
  cacheDir: string;
  runtime?: string;
  list: boolean;
  status: boolean;
  only: string[];
  exclude: string[];
  include: string[];
  noExclude: boolean;
  off: boolean;
  wireMcp: boolean;
  help: boolean;
}

export function parseCompileArgs(argv: string[]): CompileCliOptions {
  let explicitTarget: string | undefined;
  let explicitCacheDir: string | undefined;
  let runtime: string | undefined;
  let isProd = false;
  let list = false;
  let status = false;
  let only: string[] = [];
  let exclude: string[] = [];
  let include: string[] = [];
  let noExclude = false;
  let off = false;
  let wireMcp = false;
  let help = false;

  const takeValue = (flag: string, idx: number): string => {
    const val = argv[idx + 1];
    if (val === undefined || val.length === 0 || val.startsWith("-")) {
      throw new Error(`Option ${flag} requires a value.`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--target":
        explicitTarget = takeValue(arg, i++);
        break;
      case "--cache-dir":
        explicitCacheDir = takeValue(arg, i++);
        break;
      case "--runtime":
        runtime = takeValue(arg, i++);
        break;
      case "--only":
        only = parseListOpt(takeValue(arg, i++), arg);
        break;
      case "--exclude":
        exclude = parseListOpt(takeValue(arg, i++), arg);
        break;
      case "--include":
        include = parseListOpt(takeValue(arg, i++), arg);
        break;
      case "--prod":
        isProd = true;
        break;
      case "--list":
        list = true;
        break;
      case "--status":
        status = true;
        break;
      case "--no-exclude":
        noExclude = true;
        break;
      case "--off":
        off = true;
        break;
      case "--wire-mcp":
        wireMcp = true;
        break;
      case "-h":
      case "--help":
        help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (explicitTarget !== undefined && isProd) {
    throw new Error("Options --target and --prod cannot be used together.");
  }

  const modeCount = (list ? 1 : 0) + (status ? 1 : 0) + (off ? 1 : 0);
  if (modeCount > 1) {
    throw new Error("Options --list, --status, and --off are mutually exclusive.");
  }

  const hasBuildFlags =
    only.length > 0 || exclude.length > 0 || include.length > 0 || noExclude || wireMcp;
  if ((list || status) && hasBuildFlags) {
    throw new Error("Options --list and --status cannot be combined with compile or --wire-mcp flags.");
  }
  if (off && (hasBuildFlags || runtime !== undefined)) {
    throw new Error("Option --off cannot be combined with compile, --runtime, or --wire-mcp flags.");
  }

  const targetDir = explicitTarget
    ? path.resolve(explicitTarget)
    : isProd
      ? path.join(resolveGeminiHome(), "config", "plugins", "agy-fast-mode")
      : resolvePluginRoot(import.meta.url);

  return {
    targetDir,
    cacheDir: path.resolve(explicitCacheDir || resolveCacheDir()),
    runtime,
    list,
    status,
    only,
    exclude,
    include,
    noExclude,
    off,
    wireMcp,
    help,
  };
}

export function runCompileCli(argv: string[]): { exitCode: number; output: Record<string, unknown> } {
  const opts = parseCompileArgs(argv);
  if (opts.help) {
    return { exitCode: 0, output: { help: formatHelp() } };
  }

  const discovery = discoverTargets(opts.targetDir);
  const manifestPath = resolveCompileManifestPath(opts.cacheDir);
  const existing = readCompileManifest(opts.cacheDir);

  if (opts.list) {
    return {
      exitCode: 0,
      output: {
        targetDir: opts.targetDir,
        cacheDir: opts.cacheDir,
        targets: discovery.targets.map((t) => ({
          ...t,
          status: computeTargetStatus(t, existing),
        })),
        skipped: discovery.skipped,
      },
    };
  }

  if (opts.status) {
    return {
      exitCode: 0,
      output: {
        targetDir: opts.targetDir,
        cacheDir: opts.cacheDir,
        manifestPath,
        enabled: existing?.enabled ?? false,
        runtimePath: existing?.runtimePath ?? null,
        runtimeVersion: existing?.runtimeVersion ?? null,
        runtimeHash: existing?.runtimeHash ?? null,
        excluded: existing?.excluded ?? [],
        targets: discovery.targets.map((t) => ({
          name: t.name,
          kind: t.kind,
          entryPath: t.entryPath,
          status: computeTargetStatus(t, existing),
          entry: Object.hasOwn(existing?.targets ?? {}, t.name) ? (existing?.targets[t.name] ?? null) : null,
        })),
        skipped: discovery.skipped,
      },
    };
  }

  if (opts.off) {
    const next: CompileManifest = {
      version: 1,
      enabled: false,
      runtimePath: existing?.runtimePath ?? "",
      runtimeVersion: existing?.runtimeVersion ?? "",
      runtimeHash: existing?.runtimeHash ?? "",
      excluded: existing?.excluded ?? [],
      targets: existing?.targets ?? {},
    };
    atomicWriteJson(manifestPath, next);
    const hubEnvActive = syncHubEnv(opts.cacheDir, next);
    return {
      exitCode: 0,
      output: {
        action: "off",
        manifestPath,
        enabled: false,
        hubEnvActive,
      },
    };
  }

  // Validate --wire-mcp BEFORE compiling or writing manifest/hub.env (P2-1).
  if (opts.wireMcp) {
    validateWireMcpConfig(opts.targetDir);
  }

  const excludedSet = new Set<string>(opts.noExclude ? [] : (existing?.excluded ?? []));
  for (const name of opts.exclude) excludedSet.add(name);
  for (const name of opts.include) excludedSet.delete(name);

  // Validate --only names BEFORE touching manifest or hub.env (P2-3).
  const discoveredByName = new Map(discovery.targets.map((t) => [t.name, t]));
  const onlySet = opts.only.length > 0 ? new Set(opts.only) : null;
  if (onlySet) {
    const invalid = [...onlySet].filter((name) => !discoveredByName.has(name) || excludedSet.has(name));
    if (invalid.length > 0) {
      return {
        exitCode: 1,
        output: {
          error: `Requested --only target(s) not available or excluded: ${invalid.join(", ")}`,
          unknownOrExcluded: invalid,
        },
      };
    }
  }

  const selected = discovery.targets.filter((t) => {
    if (excludedSet.has(t.name)) return false;
    if (onlySet && !onlySet.has(t.name)) return false;
    return true;
  });

  if (selected.length === 0) {
    const exclusionsChanged = opts.exclude.length > 0 || opts.include.length > 0 || opts.noExclude;
    if (exclusionsChanged && existing) {
      const prunedTargets = { ...existing.targets };
      for (const name of opts.exclude) {
        const removed = prunedTargets[name];
        if (removed?.aotPath && existsSync(removed.aotPath)) {
          rmSync(removed.aotPath, { force: true });
        }
        delete prunedTargets[name];
      }
      const next: CompileManifest = {
        ...existing,
        excluded: [...excludedSet].sort(),
        targets: prunedTargets,
      };
      const { hubEnvActive, mcpWire } = commitManifestWithOptionalWire(
        opts.cacheDir,
        manifestPath,
        next,
        opts.targetDir,
        opts.wireMcp,
      );
      return {
        exitCode: 0,
        output: {
          targetDir: opts.targetDir,
          cacheDir: opts.cacheDir,
          manifestPath,
          enabled: next.enabled,
          hubEnvActive,
          excluded: next.excluded,
          compiled: [],
          failed: [],
          skipped: discovery.skipped,
          mcpWire,
        },
      };
    }
    const mcpWire = opts.wireMcp ? wireMcpConfig(opts.targetDir) : null;
    return {
      exitCode: onlySet ? 1 : 0,
      output: {
        targetDir: opts.targetDir,
        cacheDir: opts.cacheDir,
        manifestPath,
        enabled: existing?.enabled ?? false,
        hubEnvActive: existsSync(resolveHubEnvPath(opts.cacheDir)),
        excluded: [...excludedSet].sort(),
        compiled: [],
        failed: [],
        skipped: discovery.skipped,
        mcpWire,
      },
    };
  }

  const runtime = ensureAotRuntime(opts.cacheDir, opts.runtime);

  // Inherit only targets built by the SAME runtime hash (P1-1).
  const nextTargets: Record<string, CompiledTargetEntry> = {};
  if (existing) {
    for (const [name, entry] of Object.entries(existing.targets)) {
      if (entry.runtimeHash === runtime.hash) {
        nextTargets[name] = entry;
      }
    }
  }
  for (const name of opts.exclude) {
    const removed = nextTargets[name];
    if (removed?.aotPath && existsSync(removed.aotPath)) {
      rmSync(removed.aotPath, { force: true });
    }
    delete nextTargets[name];
  }

  const compiled: Array<{ name: string; aotPath: string; sizeBytes: number; buildMs: number; allowCodeFromDisk: boolean }> = [];
  const failed: Array<{ name: string; error: string }> = [];

  for (const target of selected) {
    try {
      const entry = compileOneTarget(runtime, opts.cacheDir, target);
      nextTargets[target.name] = entry;
      compiled.push({
        name: target.name,
        aotPath: entry.aotPath,
        sizeBytes: entry.sizeBytes,
        buildMs: entry.buildMs,
        allowCodeFromDisk: entry.allowCodeFromDisk,
      });
    } catch (err) {
      const errObj = err as { stderr?: string; message?: string };
      const detail = (errObj.stderr || errObj.message || String(err)).trim().slice(0, 1200);
      failed.push({ name: target.name, error: detail });
      delete nextTargets[target.name];
    }
  }

  const manifest: CompileManifest = {
    version: 1,
    enabled: compiled.length > 0 || Object.keys(nextTargets).length > 0 ? true : (existing?.enabled ?? false),
    runtimePath: runtime.path,
    runtimeVersion: runtime.version,
    runtimeHash: runtime.hash,
    excluded: [...excludedSet].sort(),
    targets: nextTargets,
  };
  const { hubEnvActive, mcpWire } = commitManifestWithOptionalWire(
    opts.cacheDir,
    manifestPath,
    manifest,
    opts.targetDir,
    opts.wireMcp,
  );

  const hubFailed = failed.some((f) => f.name === "hub");
  const explicitOnlyFailed = onlySet !== null && failed.some((f) => onlySet.has(f.name));
  const exitCode = hubFailed || explicitOnlyFailed || (selected.length > 0 && compiled.length === 0) ? 1 : 0;

  return {
    exitCode,
    output: {
      targetDir: opts.targetDir,
      cacheDir: opts.cacheDir,
      manifestPath,
      runtimePath: runtime.path,
      runtimeVersion: runtime.version,
      runtimeHash: runtime.hash,
      enabled: manifest.enabled,
      hubEnvActive,
      excluded: manifest.excluded,
      compiled,
      failed,
      skipped: discovery.skipped,
      mcpWire,
    },
  };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    if (import.meta.url === pathToFileURL(path.resolve(entry)).href) return true;
  } catch {
    /* ignore */
  }
  const base = path.basename(entry);
  return base === "compile.mjs" || base === "compile-cli.ts";
}

if (isMainModule()) {
  try {
    const res = runCompileCli(process.argv.slice(2));
    if (typeof res.output.help === "string") {
      process.stdout.write(res.output.help);
    } else {
      process.stdout.write(`${JSON.stringify(res.output, null, 2)}\n`);
    }
    process.exit(res.exitCode);
  } catch (err) {
    process.stderr.write(`[agy-fast-mode compile] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
