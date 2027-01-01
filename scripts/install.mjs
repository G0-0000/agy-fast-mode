#!/usr/bin/env node
/**
 * Production installer for agy-fast-mode.
 * - Builds dist/mcp-server.mjs with bun (unless --no-build)
 * - Copies runtime artifacts to <GEMINI_HOME>/config/plugins/agy-fast-mode (or --target)
 * - Preserves existing production mcp_config.json and providers.json (unless --reset-config, with .bak backup)
 * - Optionally disables agy-fast and enables agy-fast-mode in <GEMINI_HOME>/config/config.json (--disable-agy-fast)
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

function hasFlag(flag) {
  return args.includes(flag);
}

function getOpt(flag) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function timestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function atomicCopy(src, dest) {
  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  copyFileSync(src, tmp);
  renameSync(tmp, dest);
}

function atomicWriteJson(dest, obj) {
  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  renameSync(tmp, dest);
}

const geminiHome = (process.env.GEMINI_HOME || "").trim() || path.join(os.homedir(), ".gemini");
const targetDir = path.resolve(getOpt("--target") || path.join(geminiHome, "config", "plugins", "agy-fast-mode"));
const noBuild = hasFlag("--no-build");
const resetConfig = hasFlag("--reset-config");
const disableAgyFast = hasFlag("--disable-agy-fast");
const enableAot = hasFlag("--aot");
const ts = timestamp();

// 1. Build bundle(s) in working repo.
const aftAgyDir = path.join(REPO_ROOT, "plugins", "aft-agy");
const aftAgyEntry = path.join(aftAgyDir, "src", "server.ts");
const aftAgyBundle = path.join(aftAgyDir, "dist", "aft-agy.mjs");
if (!noBuild) {
  execFileSync("bun", ["build", "src/server.ts", "--target=node", "--outfile=dist/mcp-server.mjs"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  execFileSync("bun", ["build", "src/compile-cli.ts", "--target=node", "--outfile=dist/compile.mjs"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  if (existsSync(aftAgyEntry)) {
    execFileSync("bun", ["build", "src/server.ts", "--target=node", "--outfile=dist/aft-agy.mjs"], {
      cwd: aftAgyDir,
      stdio: "inherit",
    });
  }
}

const distBundle = path.join(REPO_ROOT, "dist", "mcp-server.mjs");
if (!existsSync(distBundle)) {
  throw new Error(`Built bundle missing: ${distBundle}`);
}
const distCompileBundle = path.join(REPO_ROOT, "dist", "compile.mjs");
if (!existsSync(distCompileBundle)) {
  throw new Error(`Built compile CLI missing: ${distCompileBundle}`);
}

// 2. Copy runtime artifacts into production plugin dir.
mkdirSync(targetDir, { recursive: true });
const runtimeFiles = [
  ["plugin.json", "plugin.json"],
  ["hooks.json", "hooks.json"],
  ["rules/AGENTS.md", "rules/AGENTS.md"],
  ["dist/mcp-server.mjs", "dist/mcp-server.mjs"],
  ["dist/compile.mjs", "dist/compile.mjs"],
  ["scripts/run-mcp.sh", "dist/run-mcp.sh"],
];
if (existsSync(aftAgyBundle)) {
  runtimeFiles.push(["plugins/aft-agy/dist/aft-agy.mjs", "plugins/aft-agy/dist/aft-agy.mjs"]);
}

const updated = [];
for (const [srcRel, destRel] of runtimeFiles) {
  const destPath = path.join(targetDir, destRel);
  atomicCopy(path.join(REPO_ROOT, srcRel), destPath);
  if (destRel === "dist/run-mcp.sh") {
    chmodSync(destPath, 0o755);
  }
  updated.push(destRel);
}

// 3. Preserve production configs unless missing or --reset-config.
const configs = [
  ["mcp_config.default.json", "mcp_config.json"],
  ["providers.default.json", "providers.json"],
];
const preserved = [];
const initialized = [];
for (const [srcRel, destRel] of configs) {
  const destPath = path.join(targetDir, destRel);
  const srcPath = path.join(REPO_ROOT, srcRel);
  if (existsSync(destPath) && !resetConfig) {
    preserved.push(destRel);
    continue;
  }
  if (existsSync(destPath) && resetConfig) {
    const bakPath = `${destPath}.bak-${ts}`;
    copyFileSync(destPath, bakPath);
  }
  atomicCopy(srcPath, destPath);
  initialized.push(destRel);
}

// 4. Optional AOT compilation step.
let aotCompiled = false;
if (enableAot) {
  execFileSync(process.execPath, [path.join(targetDir, "dist", "compile.mjs"), "--target", targetDir], {
    stdio: "inherit",
  });
  aotCompiled = true;
}

// 5. Optional cutover in <GEMINI_HOME>/config/config.json.
let configCutover = null;
if (disableAgyFast) {
  const configPath = path.join(geminiHome, "config", "config.json");
  if (!existsSync(configPath)) {
    throw new Error(`Antigravity config not found: ${configPath}`);
  }
  const bakPath = `${configPath}.bak-${ts}`;
  copyFileSync(configPath, bakPath);
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  if (!cfg.plugins || typeof cfg.plugins !== "object") cfg.plugins = {};
  cfg.plugins["agy-fast"] = { ...(cfg.plugins["agy-fast"] || {}), enabled: false };
  cfg.plugins["agy-fast-mode"] = { ...(cfg.plugins["agy-fast-mode"] || {}), enabled: true };
  atomicWriteJson(configPath, cfg);
  configCutover = { configPath, backupPath: bakPath };
}

console.log(
  JSON.stringify(
    {
      targetDir,
      updated,
      initialized,
      preserved,
      aotCompiled,
      configCutover,
    },
    null,
    2,
  ),
);
