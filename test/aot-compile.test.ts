import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  readCompileManifest,
  resolveAcceleratedCommand,
  resolveExternalJsEntry,
  sha256File,
} from "../src/aot.ts";
import { probeAotBun } from "../src/compile-cli.ts";
import { ToolRegistry } from "../src/registry.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const ROOT_BUNDLE = path.join(REPO_ROOT, "dist", "mcp-server.mjs");
const COMPILE_BUNDLE = path.join(REPO_ROOT, "dist", "compile.mjs");
const AFT_AGY_BUNDLE = path.join(REPO_ROOT, "plugins", "aft-agy", "dist", "aft-agy.mjs");

function findHostAotBun(): string | null {
  const envBun = (process.env.AGY_FAST_AOT_BUN ?? "").trim();
  if (envBun && probeAotBun(envBun)) return envBun;
  const piBoltCache = path.join(os.homedir(), ".pi-bolt", "cache");
  if (existsSync(piBoltCache)) {
    const candidate = path.join(
      piBoltCache,
      "48718e9f3f6cb736-pi-bolt-runtime-linux-x64.tar.gz.unpacked",
      "pi-bolt-runtime-linux-x64",
      "bun",
    );
    if (existsSync(candidate) && probeAotBun(candidate)) return candidate;
  }
  return probeAotBun("bun")?.path ?? null;
}

function rpcSession(
  cmd: string,
  args: string[],
  requests: Array<Record<string, unknown>>,
  { cwd = REPO_ROOT, env = process.env, timeoutMs = 20_000 } = {},
): Promise<{ ok: boolean; responses: Record<number, Record<string, unknown>>; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const responses: Record<number, Record<string, unknown>> = {};
    let buf = "";
    let stderr = "";
    const wantIds = new Set(requests.filter((r) => typeof r.id === "number").map((r) => r.id as number));
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      resolve({ ok: false, responses, stderr, error: `timeout after ${timeoutMs}ms` });
    }, timeoutMs);

    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (typeof msg.id === "number") responses[msg.id] = msg;
          if ([...wantIds].every((id) => id in responses)) {
            clearTimeout(timer);
            child.stdin.end();
            resolve({ ok: true, responses, stderr });
            return;
          }
        } catch {
          /* ignore */
        }
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, responses, stderr, error: err.message });
    });
    for (const r of requests) {
      child.stdin.write(`${JSON.stringify(r)}\n`);
    }
  });
}

test("resolveExternalJsEntry accepts JS/TS entries with trailing args and rejects non-JS or flag-prefixed invocations", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "afm-entry-"));
  try {
    const mjsFile = path.join(tmpDir, "srv.mjs");
    const tsFile = path.join(tmpDir, "srv.ts");
    writeFileSync(mjsFile, "export {};\n", "utf8");
    writeFileSync(tsFile, "export {};\n", "utf8");

    assert.deepEqual(resolveExternalJsEntry("node", [mjsFile]), {
      entryPath: mjsFile,
      trailingArgs: [],
    });
    assert.deepEqual(resolveExternalJsEntry("bun", ["srv.ts", "--stdio", "extra"], tmpDir), {
      entryPath: tsFile,
      trailingArgs: ["--stdio", "extra"],
    });
    assert.equal(resolveExternalJsEntry("python3", [mjsFile]), null);
    assert.equal(resolveExternalJsEntry("node", ["-e", "console.log(1)"]), null);
    assert.equal(resolveExternalJsEntry("node", ["-r", "dotenv/config", mjsFile]), null);
    assert.equal(resolveExternalJsEntry("node", [path.join(tmpDir, "missing.mjs")]), null);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resolveAcceleratedCommand accelerates valid manifest entries and falls back cleanly on all invalid states", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "afm-accel-"));
  const cacheDir = path.join(tmpDir, "cache");
  mkdirSync(cacheDir, { recursive: true });
  const prevDisable = process.env.AGY_FAST_MODE_DISABLE_AOT;
  delete process.env.AGY_FAST_MODE_DISABLE_AOT;

  try {
    const entryPath = path.join(tmpDir, "provider.mjs");
    const runtimePath = path.join(cacheDir, "bun-aot");
    const aotPath = path.join(cacheDir, "provider.aot");
    writeFileSync(entryPath, "console.log('v1');\n", "utf8");
    writeFileSync(runtimePath, "#!/bin/sh\n", "utf8");
    chmodSync(runtimePath, 0o755);
    writeFileSync(aotPath, "aot-bytes", "utf8");

    const hash = sha256File(entryPath);
    assert.ok(hash);
    const writeManifest = (overrides: Record<string, unknown> = {}) => {
      writeFileSync(
        path.join(cacheDir, "compile.json"),
        JSON.stringify({
          version: 1,
          enabled: true,
          runtimePath,
          runtimeVersion: "1.5.1",
          excluded: [],
          targets: {
            demo: {
              entryPath,
              sourceHash: hash,
              aotPath,
              allowCodeFromDisk: false,
              compiledAt: new Date().toISOString(),
              sizeBytes: 9,
              buildMs: 100,
            },
          },
          ...overrides,
        }),
        "utf8",
      );
    };

    writeManifest();
    assert.deepEqual(resolveAcceleratedCommand("demo", "node", [entryPath, "--stdio"], { cacheDir }), {
      command: runtimePath,
      args: [`--aot-program-file=${aotPath}`, "--stdio"],
      accelerated: true,
    });

    // Disabled by env
    process.env.AGY_FAST_MODE_DISABLE_AOT = "1";
    const envFallback = resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir });
    assert.equal(envFallback.accelerated, false);
    assert.equal(envFallback.reason, "disabled_by_env");
    delete process.env.AGY_FAST_MODE_DISABLE_AOT;

    // enabled: false
    writeManifest({ enabled: false });
    assert.equal(resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir }).reason, "not_enabled");

    // excluded
    writeManifest({ excluded: ["demo"] });
    assert.equal(resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir }).reason, "excluded");

    // missing .aot artifact
    writeManifest();
    rmSync(aotPath);
    assert.equal(resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir }).reason, "artifact_missing");
    writeFileSync(aotPath, "aot-bytes", "utf8");

    // stale hash after source modification
    appendFileSync(entryPath, "// modified\n", "utf8");
    assert.equal(resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir }).reason, "stale_hash");
  } finally {
    if (prevDisable === undefined) delete process.env.AGY_FAST_MODE_DISABLE_AOT;
    else process.env.AGY_FAST_MODE_DISABLE_AOT = prevDisable;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("run-mcp.sh falls back to node, honors hub.env when fresh, and skips stale .aot", { skip: process.platform === "win32" }, async () => {
  assert.equal(existsSync(ROOT_BUNDLE), true, `Missing ${ROOT_BUNDLE}; run npm run build first`);
  const tmpTarget = mkdtempSync(path.join(os.tmpdir(), "afm-launcher-"));
  const tmpCache = mkdtempSync(path.join(os.tmpdir(), "afm-launcher-cache-"));
  try {
    execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "install.mjs"), "--no-build", "--target", tmpTarget], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
    const launcher = path.join(tmpTarget, "dist", "run-mcp.sh");
    const mjsPath = path.join(tmpTarget, "dist", "mcp-server.mjs");
    assert.equal(existsSync(path.join(tmpTarget, "dist", "compile.mjs")), true);
    assert.equal(existsSync(launcher), true);
    assert.equal((statSync(launcher).mode & 0o111) !== 0, true, "run-mcp.sh must be executable");

    const baseEnv = {
      ...process.env,
      AGY_FAST_MODE_CACHE_DIR: tmpCache,
      AGY_FAST_MODE_DISABLE_BRIDGE: "1",
    };

    // 1. Without hub.env -> falls back to node
    const initRes = await rpcSession("/bin/sh", [launcher], [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    ], { env: baseEnv });
    assert.equal(initRes.ok, true, initRes.stderr || initRes.error);
    assert.equal((initRes.responses[1]?.result as { serverInfo?: { name?: string } })?.serverInfo?.name, "agy-fast-mode");

    // 2. With fresh hub.env pointing to a fake runtime -> invokes runtime and exports AGY_FAST_MODE_PLUGIN_ROOT
    const fakeRuntime = path.join(tmpCache, "fake-bun-aot");
    const fakeAot = path.join(tmpCache, "hub.aot");
    writeFileSync(
      fakeRuntime,
      '#!/bin/sh\nprintf \'{"jsonrpc":"2.0","id":1,"result":{"runtime":"fake","root":"%s","arg":"%s"}}\\n\' "$AGY_FAST_MODE_PLUGIN_ROOT" "$1"\n',
      "utf8",
    );
    chmodSync(fakeRuntime, 0o755);
    writeFileSync(fakeAot, "fake", "utf8");
    const future = new Date(Date.now() + 60_000);
    utimesSync(fakeAot, future, future);
    writeFileSync(
      path.join(tmpCache, "hub.env"),
      `AOT_RUNTIME=${fakeRuntime}\nAOT_PROGRAM=${fakeAot}\nAOT_SOURCE=${mjsPath}\n`,
      "utf8",
    );

    const fakeRes = await rpcSession("/bin/sh", [launcher], [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    ], { env: baseEnv });
    assert.equal(fakeRes.ok, true, fakeRes.stderr || fakeRes.error);
    const result = fakeRes.responses[1]?.result as { runtime?: string; root?: string; arg?: string };
    assert.equal(result.runtime, "fake");
    assert.equal(result.root, tmpTarget);
    assert.equal(result.arg, `--aot-program-file=${fakeAot}`);

    // 3. Stale .aot (older than mcp-server.mjs) -> falls back to node
    const past = new Date(Date.now() - 60_000);
    utimesSync(fakeAot, past, past);
    const staleRes = await rpcSession("/bin/sh", [launcher], [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    ], { env: baseEnv });
    assert.equal(staleRes.ok, true, staleRes.stderr || staleRes.error);
    assert.equal((staleRes.responses[1]?.result as { serverInfo?: { name?: string } })?.serverInfo?.name, "agy-fast-mode");
  } finally {
    rmSync(tmpTarget, { recursive: true, force: true });
    rmSync(tmpCache, { recursive: true, force: true });
  }
});

test("end-to-end AOT compile, run-mcp.sh launch, stale detection, and --off fallback", {
  skip: process.platform === "win32" || !findHostAotBun(),
}, async () => {
  assert.equal(existsSync(ROOT_BUNDLE), true);
  assert.equal(existsSync(COMPILE_BUNDLE), true);
  assert.equal(existsSync(AFT_AGY_BUNDLE), true);
  const aotBun = findHostAotBun()!;

  const tmpTarget = mkdtempSync(path.join(os.tmpdir(), "afm-aot-e2e-"));
  const tmpCache = mkdtempSync(path.join(os.tmpdir(), "afm-aot-cache-"));
  const xdgConfig = path.join(tmpTarget, "xdg-config");
  const xdgData = path.join(tmpTarget, "xdg-data");
  const xdgCache = path.join(tmpTarget, "xdg-cache");
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgData, { recursive: true });
  mkdirSync(xdgCache, { recursive: true });

  try {
    execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "install.mjs"), "--no-build", "--target", tmpTarget], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });

    const installedAft = path.join(tmpTarget, "plugins", "aft-agy", "dist", "aft-agy.mjs");
    writeFileSync(
      path.join(tmpTarget, "providers.json"),
      JSON.stringify({
        providers: [
          {
            name: "aft",
            enabled: true,
            type: "mcp-stdio",
            command: "node",
            args: [installedAft],
            cwd: REPO_ROOT,
            env: {
              XDG_CONFIG_HOME: xdgConfig,
              XDG_DATA_HOME: xdgData,
              XDG_CACHE_HOME: xdgCache,
              AFT_AGY_DISABLE_INDEXES: "1",
              AFT_AGY_OUTSIDE_PROJECT: "ask_to_change",
            },
            expose: "eager",
            toolPrefix: "aft_",
            exclude: ["bash"],
          },
        ],
      }),
      "utf8",
    );

    const compileOut = JSON.parse(
      execFileSync(
        process.execPath,
        [path.join(tmpTarget, "dist", "compile.mjs"), "--target", tmpTarget, "--cache-dir", tmpCache, "--runtime", aotBun],
        { encoding: "utf8" },
      ),
    ) as {
      enabled: boolean;
      hubEnvActive: boolean;
      runtimePath: string;
      compiled: Array<{ name: string; allowCodeFromDisk: boolean }>;
      failed: Array<{ name: string; error: string }>;
    };

    assert.equal(compileOut.enabled, true);
    assert.equal(compileOut.hubEnvActive, true);
    assert.equal(compileOut.failed.length, 0, JSON.stringify(compileOut.failed));
    assert.equal(existsSync(path.join(tmpCache, "runtime", "bun-aot")), true);
    assert.equal(existsSync(path.join(tmpCache, "compile.json")), true);
    assert.equal(existsSync(path.join(tmpCache, "hub.env")), true);
    const compiledNames = compileOut.compiled.map((c) => c.name).sort();
    assert.deepEqual(compiledNames, ["aft", "hub"]);
    assert.equal(compileOut.compiled.find((c) => c.name === "aft")?.allowCodeFromDisk, true);

    // Run launcher WITHOUT AGY_FAST_MODE_PROVIDERS to verify $bunfs resolution via AGY_FAST_MODE_PLUGIN_ROOT
    const e2eEnv = { ...process.env, AGY_FAST_MODE_CACHE_DIR: tmpCache, AGY_FAST_MODE_DISABLE_BRIDGE: "1" };
    delete e2eEnv.AGY_FAST_MODE_PROVIDERS;
    const launcher = path.join(tmpTarget, "dist", "run-mcp.sh");
    const res = await rpcSession(
      "/bin/sh",
      [launcher],
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "run_plan",
            arguments: { cwd: REPO_ROOT, steps: [{ id: "ls1", tool: "list_dir", args: { path: REPO_ROOT } }] },
          },
        },
      ],
      { env: e2eEnv },
    );
    assert.equal(res.ok, true, res.stderr || res.error);
    const tools = ((res.responses[2]?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    assert.equal(tools.includes("run_plan"), true);
    assert.equal(tools.some((n) => n.startsWith("aft_")), true, `expected aft tools, got ${tools.join(",")}`);
    const planText = ((res.responses[3]?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? "");
    assert.match(planText, /AGENTS\.md/);

    // Mutate installed aft-agy.mjs -> --status must mark aft stale & ToolRegistry must fall back to node
    appendFileSync(installedAft, "\n// hash-bump\n", "utf8");
    const statusOut = JSON.parse(
      execFileSync(
        process.execPath,
        [path.join(tmpTarget, "dist", "compile.mjs"), "--status", "--target", tmpTarget, "--cache-dir", tmpCache],
        { encoding: "utf8" },
      ),
    ) as { targets: Array<{ name: string; status: string }> };
    assert.equal(statusOut.targets.find((t) => t.name === "aft")?.status, "stale");
    assert.equal(statusOut.targets.find((t) => t.name === "hub")?.status, "fresh");
    assert.equal(
      resolveAcceleratedCommand("aft", "node", [installedAft], { cacheDir: tmpCache }).reason,
      "stale_hash",
    );

    // Confirm ToolRegistry still initializes cleanly via fallback
    const registry = new ToolRegistry({
      includeBridge: false,
      includeExternal: true,
      includeJev: false,
      providersPath: path.join(tmpTarget, "providers.json"),
      cacheDir: tmpCache,
    });
    try {
      await registry.ensureInitialized();
      assert.equal(registry.listAllToolNames().some((n) => n.startsWith("aft_")), true);
    } finally {
      await registry.closeAll();
    }

    // --off removes hub.env and disables manifest; launcher falls back to node cleanly
    const offOut = JSON.parse(
      execFileSync(
        process.execPath,
        [path.join(tmpTarget, "dist", "compile.mjs"), "--off", "--target", tmpTarget, "--cache-dir", tmpCache],
        { encoding: "utf8" },
      ),
    ) as { enabled: boolean; hubEnvActive: boolean };
    assert.equal(offOut.enabled, false);
    assert.equal(offOut.hubEnvActive, false);
    assert.equal(existsSync(path.join(tmpCache, "hub.env")), false);
    assert.equal(readCompileManifest(tmpCache)?.enabled, false);

    const offRes = await rpcSession(
      "/bin/sh",
      [launcher],
      [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }],
      { env: e2eEnv },
    );
    assert.equal(offRes.ok, true, offRes.stderr || offRes.error);
    assert.equal(
      (offRes.responses[1]?.result as { serverInfo?: { name?: string } })?.serverInfo?.name,
      "agy-fast-mode",
    );

    // Verify original providers.json was never rewritten
    const rawProv = readFileSync(path.join(tmpTarget, "providers.json"), "utf8");
    assert.equal(rawProv.includes("--aot-program-file"), false);
  } finally {
    rmSync(tmpTarget, { recursive: true, force: true });
    rmSync(tmpCache, { recursive: true, force: true });
  }
});
