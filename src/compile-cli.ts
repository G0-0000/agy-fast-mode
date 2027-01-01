/**
 * Pi-Bolt-style AOT compiler CLI for agy-fast-mode hub and external JS/TS MCP providers.
 * Uses an isolated copy of an AOT-capable bun binary (--compile --aot --no-compile-runtime).
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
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

function timestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function sanitizeName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned : "target";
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

function parseListOpt(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function hasDynamicImportOrCreateRequire(entryPath: string): boolean {
  try {
    const source = readFileSync(entryPath, "utf8");
    return /\bimport\s*\(|\bcreateRequire\s*\(/.test(source);
  } catch {
    return false;
  }
}

export function discoverTargets(targetDir: string): DiscoveryResult {
  const resolvedRoot = path.resolve(targetDir);
  const targets: DiscoveredTarget[] = [];
  const skipped: SkippedTarget[] = [];

  const hubEntry = path.join(resolvedRoot, "dist", "mcp-server.mjs");
  if (existsSync(hubEntry) && statSync(hubEntry).isFile()) {
    targets.push({
      name: "hub",
      kind: "hub",
      entryPath: hubEntry,
      allowCodeFromDisk: false,
    });
  } else {
    skipped.push({ name: "hub", reason: "dist/mcp-server.mjs not found" });
  }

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
          const resolved = resolveExternalJsEntry(p.command, Array.isArray(p.args) ? p.args : [], p.cwd);
          if (!resolved) {
            skipped.push({ name: p.name, reason: "non_js_or_inline" });
            continue;
          }
          targets.push({
            name: p.name,
            kind: "provider",
            entryPath: resolved.entryPath,
            allowCodeFromDisk: hasDynamicImportOrCreateRequire(resolved.entryPath),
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

export function probeAotBun(candidate: string): RuntimeProbe | null {
  if (!candidate) return null;
  try {
    if (path.isAbsolute(candidate) && (!existsSync(candidate) || !statSync(candidate).isFile())) {
      return null;
    }
    const help = execFileSync(candidate, ["build", "--help"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    });
    if (!help.includes("--aot") || !help.includes("--no-compile-runtime")) {
      return null;
    }
    const version = execFileSync(candidate, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    }).trim();
    return { path: candidate, version };
  } catch {
    return null;
  }
}

function findPiBoltCachedRuntimes(): string[] {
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

function findBunOnPath(): string | null {
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", ["bun"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
    const first = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return first || null;
  } catch {
    return null;
  }
}

function ensureAotRuntime(cacheDir: string, explicitRuntime?: string): RuntimeProbe {
  const isolatedPath = path.join(cacheDir, "runtime", process.platform === "win32" ? "bun-aot.exe" : "bun-aot");
  const candidates: string[] = [];
  if (explicitRuntime?.trim()) candidates.push(explicitRuntime.trim());
  const envBun = (process.env.AGY_FAST_AOT_BUN ?? "").trim();
  if (envBun) candidates.push(envBun);
  candidates.push(isolatedPath);
  candidates.push(...findPiBoltCachedRuntimes());
  const pathBun = findBunOnPath();
  if (pathBun) candidates.push(pathBun);

  const seen = new Set<string>();
  let matched: RuntimeProbe | null = null;
  for (const cand of candidates) {
    const key = path.isAbsolute(cand) ? path.resolve(cand) : cand;
    if (seen.has(key)) continue;
    seen.add(key);
    const probe = probeAotBun(cand);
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

  const matchedResolved = path.isAbsolute(matched.path) ? path.resolve(matched.path) : matched.path;
  if (matchedResolved === path.resolve(isolatedPath)) {
    return { path: isolatedPath, version: matched.version };
  }

  const srcHash = sha256File(matchedResolved);
  const dstHash = existsSync(isolatedPath) ? sha256File(isolatedPath) : null;
  if (!srcHash || srcHash !== dstHash) {
    mkdirSync(path.dirname(isolatedPath), { recursive: true });
    const tmp = `${isolatedPath}.tmp-${process.pid}`;
    copyFileSync(matchedResolved, tmp);
    chmodSync(tmp, 0o755);
    renameSync(tmp, isolatedPath);
  }

  return { path: isolatedPath, version: matched.version };
}

function syncHubEnv(cacheDir: string, manifest: CompileManifest): boolean {
  const hubEnvPath = resolveHubEnvPath(cacheDir);
  const hub = manifest.targets.hub;
  if (
    manifest.enabled &&
    hub &&
    !manifest.excluded.includes("hub") &&
    existsSync(manifest.runtimePath) &&
    existsSync(hub.aotPath)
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
  const entry = manifest.targets[target.name];
  if (!entry) return "not_compiled";
  if (!existsSync(manifest.runtimePath) || !existsSync(entry.aotPath)) return "missing";
  if (path.resolve(entry.entryPath) !== path.resolve(target.entryPath)) return "stale";
  const curHash = sha256File(target.entryPath);
  if (!curHash || curHash !== entry.sourceHash) return "stale";
  return "fresh";
}

function compileOneTarget(
  runtimePath: string,
  cacheDir: string,
  target: DiscoveredTarget,
): CompiledTargetEntry {
  const outDir = path.join(cacheDir, "aot");
  mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${sanitizeName(target.name)}.aot`);
  const tmpOut = `${outPath}.tmp-${process.pid}`;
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
    execFileSync(runtimePath, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 180_000,
    });
    renameSync(tmpOut, outPath);
  } catch (err) {
    rmSync(tmpOut, { force: true });
    throw err;
  }
  const buildMs = Math.round(performance.now() - t0);
  const sourceHash = sha256File(target.entryPath);
  if (!sourceHash) {
    throw new Error(`Failed to hash source file: ${target.entryPath}`);
  }
  const sizeBytes = statSync(outPath).size;
  return {
    entryPath: target.entryPath,
    sourceHash,
    aotPath: outPath,
    allowCodeFromDisk: target.allowCodeFromDisk,
    compiledAt: new Date().toISOString(),
    sizeBytes,
    buildMs,
  };
}

function wireMcpConfig(targetDir: string): { mcpConfigPath: string; backupPath: string } {
  if (process.platform === "win32") {
    throw new Error("--wire-mcp is currently supported on POSIX platforms only (uses /bin/sh dist/run-mcp.sh).");
  }
  const mcpConfigPath = path.join(targetDir, "mcp_config.json");
  if (!existsSync(mcpConfigPath)) {
    throw new Error(`mcp_config.json not found: ${mcpConfigPath}`);
  }
  const launcherPath = path.join(targetDir, "dist", "run-mcp.sh");
  if (!existsSync(launcherPath)) {
    throw new Error(`Launcher script not found: ${launcherPath}`);
  }
  const backupPath = `${mcpConfigPath}.bak-${timestamp()}`;
  copyFileSync(mcpConfigPath, backupPath);
  const cfg = JSON.parse(readFileSync(mcpConfigPath, "utf8")) as {
    mcpServers?: Record<string, Record<string, unknown>>;
  };
  if (!cfg.mcpServers || typeof cfg.mcpServers !== "object") {
    cfg.mcpServers = {};
  }
  const existingFast =
    cfg.mcpServers.fast && typeof cfg.mcpServers.fast === "object" ? cfg.mcpServers.fast : {};
  cfg.mcpServers.fast = {
    ...existingFast,
    command: "/bin/sh",
    args: ["${PLUGIN_ROOT}/dist/run-mcp.sh"],
  };
  atomicWriteJson(mcpConfigPath, cfg);
  return { mcpConfigPath, backupPath };
}

function formatHelp(): string {
  return `Usage: agy-fast-mode compile [options]

Options:
  --target DIR       Plugin directory containing dist/mcp-server.mjs and providers.json
  --prod             Use <GEMINI_HOME>/config/plugins/agy-fast-mode as target
  --cache-dir DIR    Cache directory for compile.json, hub.env, runtime/, and aot/
  --runtime PATH     Explicit path to an AOT-capable bun binary
  --list             List discovered compilable/skipped targets and stop
  --status           Show compile.json state and per-target hash status
  --only a,b         Compile only the named targets (keeps other compiled entries)
  --exclude a,b      Persist exclusions and remove their compiled entries
  --include a,b      Remove names from persisted exclusions
  --no-exclude       Clear persisted exclusions
  --off              Disable AOT (enabled=false) and remove hub.env
  --wire-mcp         Back up mcp_config.json and switch mcpServers.fast to /bin/sh dist/run-mcp.sh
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
  const getOpt = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    if (idx === -1 || idx + 1 >= argv.length) return undefined;
    return argv[idx + 1];
  };
  const hasFlag = (flag: string): boolean => argv.includes(flag);

  const explicitTarget = getOpt("--target");
  const isProd = hasFlag("--prod");
  const targetDir = explicitTarget
    ? path.resolve(explicitTarget)
    : isProd
      ? path.join(resolveGeminiHome(), "config", "plugins", "agy-fast-mode")
      : resolvePluginRoot(import.meta.url);

  return {
    targetDir,
    cacheDir: path.resolve(getOpt("--cache-dir") || resolveCacheDir()),
    runtime: getOpt("--runtime"),
    list: hasFlag("--list"),
    status: hasFlag("--status"),
    only: parseListOpt(getOpt("--only")),
    exclude: parseListOpt(getOpt("--exclude")),
    include: parseListOpt(getOpt("--include")),
    noExclude: hasFlag("--no-exclude"),
    off: hasFlag("--off"),
    wireMcp: hasFlag("--wire-mcp"),
    help: hasFlag("--help") || hasFlag("-h"),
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
        excluded: existing?.excluded ?? [],
        targets: discovery.targets.map((t) => ({
          name: t.name,
          kind: t.kind,
          entryPath: t.entryPath,
          status: computeTargetStatus(t, existing),
          entry: existing?.targets[t.name] ?? null,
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

  const excludedSet = new Set<string>(opts.noExclude ? [] : (existing?.excluded ?? []));
  for (const name of opts.exclude) excludedSet.add(name);
  for (const name of opts.include) excludedSet.delete(name);

  const nextTargets: Record<string, CompiledTargetEntry> = { ...(existing?.targets ?? {}) };
  for (const name of opts.exclude) {
    const removed = nextTargets[name];
    if (removed?.aotPath && existsSync(removed.aotPath)) {
      rmSync(removed.aotPath, { force: true });
    }
    delete nextTargets[name];
  }

  const runtime = ensureAotRuntime(opts.cacheDir, opts.runtime);
  const onlySet = opts.only.length > 0 ? new Set(opts.only) : null;
  const selected = discovery.targets.filter((t) => {
    if (excludedSet.has(t.name)) return false;
    if (onlySet && !onlySet.has(t.name)) return false;
    return true;
  });

  const compiled: Array<{ name: string; aotPath: string; sizeBytes: number; buildMs: number; allowCodeFromDisk: boolean }> = [];
  const failed: Array<{ name: string; error: string }> = [];

  for (const target of selected) {
    try {
      const entry = compileOneTarget(runtime.path, opts.cacheDir, target);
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
    enabled: true,
    runtimePath: runtime.path,
    runtimeVersion: runtime.version,
    excluded: [...excludedSet].sort(),
    targets: nextTargets,
  };
  atomicWriteJson(manifestPath, manifest);
  const hubEnvActive = syncHubEnv(opts.cacheDir, manifest);

  let mcpWire: { mcpConfigPath: string; backupPath: string } | null = null;
  if (opts.wireMcp) {
    mcpWire = wireMcpConfig(opts.targetDir);
  }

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
