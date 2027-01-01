import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  hashSourceGraph,
  readCompileManifest,
  resolveAcceleratedCommand,
  resolveExternalJsEntry,
  sha256File,
} from "../src/aot.ts";
import {
  discoverTargets,
  findPiBoltCachedRuntimes,
  parseCompileArgs,
  probeAotBun,
  runCompileCli,
} from "../src/compile-cli.ts";
import { resolveBridgeNodeCommand } from "../src/providers/agy-fast-bridge.ts";
import { ToolRegistry } from "../src/registry.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const ROOT_BUNDLE = path.join(REPO_ROOT, "dist", "mcp-server.mjs");
const COMPILE_BUNDLE = path.join(REPO_ROOT, "dist", "compile.mjs");
const AFT_AGY_BUNDLE = path.join(REPO_ROOT, "plugins", "aft-agy", "dist", "aft-agy.mjs");

function findHostAotBun(): string | null {
  const envBun = (process.env.AGY_FAST_AOT_BUN ?? "").trim();
  if (envBun) {
    const probed = probeAotBun(envBun);
    if (probed) return probed.path;
  }
  for (const cand of findPiBoltCachedRuntimes()) {
    const probed = probeAotBun(cand);
    if (probed) return probed.path;
  }
  return probeAotBun("bun")?.path ?? null;
}

function makeFakeBun(dir: string, tag: string, extraBuildBody = ""): string {
  const file = path.join(dir, `fake-bun-${tag}`);
  writeFileSync(
    file,
    `#!/bin/sh
if [ "$1" = "build" ] && [ "$2" = "--help" ]; then
  echo "  --aot  --no-compile-runtime"
  exit 0
fi
if [ "$1" = "--version" ]; then
  echo "1.5.1-${tag}"
  exit 0
fi
if [ "$1" = "build" ]; then
  ENTRY="$2"
  ${extraBuildBody}
  for last; do :; done
  printf '%s:%s' "${tag}" "$ENTRY" > "$last"
  exit 0
fi
exit 1
`,
    "utf8",
  );
  chmodSync(file, 0o755);
  return file;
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

    const hash = sha256File(entryPath)!;
    const runtimeHash = "rt-hash-1";
    const writeManifest = (overrides: Record<string, unknown> = {}, targetOverrides: Record<string, unknown> = {}) => {
      writeFileSync(
        path.join(cacheDir, "compile.json"),
        JSON.stringify({
          version: 1,
          enabled: true,
          runtimePath,
          runtimeVersion: "1.5.1",
          runtimeHash,
          excluded: [],
          targets: {
            demo: {
              entryPath,
              sourceHash: hash,
              aotPath,
              runtimeHash,
              allowCodeFromDisk: false,
              compiledAt: new Date().toISOString(),
              sizeBytes: 9,
              buildMs: 100,
              ...targetOverrides,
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

    // Disabled by env (case-insensitive + trimmed)
    process.env.AGY_FAST_MODE_DISABLE_AOT = " TRUE ";
    assert.equal(resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir }).reason, "disabled_by_env");
    delete process.env.AGY_FAST_MODE_DISABLE_AOT;

    // enabled: false / excluded / not_compiled / entry_mismatch
    writeManifest({ enabled: false });
    assert.equal(resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir }).reason, "not_enabled");
    writeManifest({ excluded: ["demo"] });
    assert.equal(resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir }).reason, "excluded");
    writeManifest();
    assert.equal(resolveAcceleratedCommand("unknown", "node", [entryPath], { cacheDir }).reason, "not_compiled");
    assert.equal(resolveAcceleratedCommand("demo", "node", [path.join(tmpDir, "other.mjs")], { cacheDir }).reason, "entry_mismatch");

    // runtimeHash mismatch (P1-1)
    writeManifest({}, { runtimeHash: "rt-hash-old" });
    assert.equal(resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir }).reason, "runtime_mismatch");

    // non-executable runtime (P2-8)
    writeManifest();
    chmodSync(runtimePath, 0o644);
    assert.equal(resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir }).reason, "artifact_missing");
    chmodSync(runtimePath, 0o755);

    // missing .aot artifact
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

test("corrupt compile.json entries never crash resolveAcceleratedCommand or ToolRegistry (P1-3)", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "afm-corrupt-"));
  const cacheDir = path.join(tmpDir, "cache");
  mkdirSync(cacheDir, { recursive: true });
  const entryPath = path.join(tmpDir, "entry.mjs");
  writeFileSync(entryPath, "export {};\n", "utf8");

  try {
    writeFileSync(
      path.join(cacheDir, "compile.json"),
      JSON.stringify({
        version: 1,
        enabled: true,
        runtimePath: "/bin/true",
        runtimeHash: "abc",
        excluded: [],
        targets: {
          demo: null,
          bad: { entryPath: 123, aotPath: null },
        },
      }),
      "utf8",
    );
    assert.equal(resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir }).reason, "not_compiled");
    assert.equal(resolveAcceleratedCommand("bad", "node", [entryPath], { cacheDir }).reason, "not_compiled");

    // Invalid JSON manifest also fails soft
    writeFileSync(path.join(cacheDir, "compile.json"), "{not-json", "utf8");
    assert.equal(readCompileManifest(cacheDir), null);

    // ToolRegistry still exposes built-in tools even with corrupt manifest
    const providersPath = path.join(tmpDir, "providers.json");
    writeFileSync(
      providersPath,
      JSON.stringify({ providers: [{ name: "demo", enabled: true, type: "mcp-stdio", command: "node", args: [entryPath] }] }),
      "utf8",
    );
    const registry = new ToolRegistry({
      includeBridge: false,
      includeExternal: true,
      includeJev: false,
      providersPath,
      cacheDir,
    });
    try {
      await registry.ensureInitialized();
      assert.equal(registry.listAllToolNames().includes("terminal"), true);
    } finally {
      await registry.closeAll();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runtime swap drops stale runtime targets and uses content-addressed runtime paths (P1-1)", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "afm-p1-1-"));
  const target = path.join(root, "target");
  const cache = path.join(root, "cache");
  mkdirSync(path.join(target, "dist"), { recursive: true });
  writeFileSync(path.join(target, "dist", "mcp-server.mjs"), "console.log('hub');\n", "utf8");
  writeFileSync(path.join(target, "p1.mjs"), "console.log('p1');\n", "utf8");
  writeFileSync(path.join(target, "p2.mjs"), "console.log('p2');\n", "utf8");
  writeFileSync(
    path.join(target, "providers.json"),
    JSON.stringify({
      providers: [
        { name: "p1", enabled: true, type: "mcp-stdio", command: "node", args: [path.join(target, "p1.mjs")] },
        { name: "p2", enabled: true, type: "mcp-stdio", command: "node", args: [path.join(target, "p2.mjs")] },
      ],
    }),
    "utf8",
  );
  try {
    const r1 = makeFakeBun(root, "r1");
    const r2 = makeFakeBun(root, "r2");
    const first = runCompileCli(["--target", target, "--cache-dir", cache, "--runtime", r1]);
    assert.equal(first.exitCode, 0);
    const firstManifest = readCompileManifest(cache)!;
    assert.ok(firstManifest.targets.p1 && firstManifest.targets.p2 && firstManifest.targets.hub);

    const second = runCompileCli(["--target", target, "--cache-dir", cache, "--runtime", r2, "--only", "p1"]);
    assert.equal(second.exitCode, 0);
    const secondManifest = readCompileManifest(cache)!;
    assert.notEqual(secondManifest.runtimePath, firstManifest.runtimePath);
    assert.ok(secondManifest.targets.p1);
    assert.equal(secondManifest.targets.p2, undefined, "old runtime target p2 must be dropped");
    assert.equal(secondManifest.targets.hub, undefined, "old runtime target hub must be dropped");
    assert.equal(existsSync(path.join(cache, "hub.env")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("compileOneTarget rejects mid-build source changes (TOCTOU, P1-2)", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "afm-p1-2-"));
  const target = path.join(root, "target");
  const cache = path.join(root, "cache");
  mkdirSync(path.join(target, "dist"), { recursive: true });
  const hubEntry = path.join(target, "dist", "mcp-server.mjs");
  writeFileSync(hubEntry, "console.log('v1');\n", "utf8");
  try {
    const mutatingBun = makeFakeBun(root, "toctou", 'printf "\\n// mutated\\n" >> "$ENTRY"');
    const res = runCompileCli(["--target", target, "--cache-dir", cache, "--runtime", mutatingBun]);
    assert.equal(res.exitCode, 1);
    const failed = res.output.failed as Array<{ name: string; error: string }>;
    assert.equal(failed.length, 1);
    assert.match(failed[0].error, /TOCTOU/);
    const manifest = readCompileManifest(cache)!;
    assert.equal(manifest.targets.hub, undefined);
    assert.equal(existsSync(path.join(cache, "hub.env")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--wire-mcp preserves original backup, is idempotent, and validates before writing manifest (P1-4, P2-1)", {
  skip: process.platform === "win32",
}, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "afm-wire-"));
  const target = path.join(root, "target");
  const cache = path.join(root, "cache");
  mkdirSync(path.join(target, "dist"), { recursive: true });
  writeFileSync(path.join(target, "dist", "mcp-server.mjs"), "console.log('hub');\n", "utf8");
  writeFileSync(path.join(target, "dist", "run-mcp.sh"), "#!/bin/sh\n", "utf8");
  chmodSync(path.join(target, "dist", "run-mcp.sh"), 0o755);
  const fakeBun = makeFakeBun(root, "w1");
  const mcpConfigPath = path.join(target, "mcp_config.json");
  const backupPath = `${mcpConfigPath}.bak-before-aot`;

  try {
    // Bad JSON must fail BEFORE writing compile.json or hub.env or backup (P2-1)
    writeFileSync(mcpConfigPath, "{bad", "utf8");
    assert.throws(() => runCompileCli(["--target", target, "--cache-dir", cache, "--runtime", fakeBun, "--wire-mcp"]));
    assert.equal(existsSync(path.join(cache, "compile.json")), false);
    assert.equal(existsSync(path.join(cache, "hub.env")), false);
    assert.equal(existsSync(backupPath), false);

    // Valid mcp_config.json: first run writes backup and preserves tools/env
    const original = JSON.stringify(
      {
        mcpServers: {
          fast: {
            command: "node",
            args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"],
            tools: { run_plan: { eager: true } },
            env: { FOO: "bar" },
          },
        },
      },
      null,
      2,
    );
    writeFileSync(mcpConfigPath, original, "utf8");
    const r1 = runCompileCli(["--target", target, "--cache-dir", cache, "--runtime", fakeBun, "--wire-mcp"]);
    assert.equal(r1.exitCode, 0);
    assert.equal(readFileSync(backupPath, "utf8"), original);
    const updated = JSON.parse(readFileSync(mcpConfigPath, "utf8")) as {
      mcpServers: { fast: { command: string; args: string[]; tools: unknown; env: unknown } };
    };
    assert.equal(updated.mcpServers.fast.command, "/bin/sh");
    assert.deepEqual(updated.mcpServers.fast.args, ["${PLUGIN_ROOT}/dist/run-mcp.sh"]);
    assert.deepEqual(updated.mcpServers.fast.tools, { run_plan: { eager: true } });
    assert.deepEqual(updated.mcpServers.fast.env, { FOO: "bar" });

    // Second run is idempotent and never overwrites original backup (P1-4)
    const r2 = runCompileCli(["--target", target, "--cache-dir", cache, "--runtime", fakeBun, "--wire-mcp"]);
    assert.equal(r2.exitCode, 0);
    assert.equal((r2.output.mcpWire as { alreadyWired: boolean }).alreadyWired, true);
    assert.equal(readFileSync(backupPath, "utf8"), original);

    // P2-A: mid-build deletion of mcp_config.json rolls back compile.json and hub.env to prior contents
    const prevManifestText = readFileSync(path.join(cache, "compile.json"), "utf8");
    const prevHubEnvText = readFileSync(path.join(cache, "hub.env"), "utf8");
    const deleterBun = makeFakeBun(root, "delcfg", `rm -f "${mcpConfigPath}"`);
    assert.throws(() => runCompileCli(["--target", target, "--cache-dir", cache, "--runtime", deleterBun, "--wire-mcp"]));
    assert.equal(readFileSync(path.join(cache, "compile.json"), "utf8"), prevManifestText);
    assert.equal(readFileSync(path.join(cache, "hub.env"), "utf8"), prevHubEnvText);

    // Fresh cache rollback deletes newly written manifest and hub.env
    const freshCache = path.join(root, "fresh-cache");
    writeFileSync(mcpConfigPath, original, "utf8");
    assert.throws(() => runCompileCli(["--target", target, "--cache-dir", freshCache, "--runtime", deleterBun, "--wire-mcp"]));
    assert.equal(existsSync(path.join(freshCache, "compile.json")), false);
    assert.equal(existsSync(path.join(freshCache, "hub.env")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("zero selected targets still applies --wire-mcp instead of silently skipping (P2-B)", {
  skip: process.platform === "win32",
}, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "afm-p2b-"));
  const target = path.join(root, "target");
  const cache = path.join(root, "cache");
  mkdirSync(path.join(target, "dist"), { recursive: true });
  writeFileSync(path.join(target, "dist", "mcp-server.mjs"), "console.log('hub');\n", "utf8");
  writeFileSync(path.join(target, "dist", "run-mcp.sh"), "#!/bin/sh\n", "utf8");
  chmodSync(path.join(target, "dist", "run-mcp.sh"), 0o755);
  const mcpConfigPath = path.join(target, "mcp_config.json");
  const original = JSON.stringify({ mcpServers: { fast: { command: "node", args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"] } } });
  writeFileSync(mcpConfigPath, original, "utf8");
  const fakeBun = makeFakeBun(root, "p2b");

  try {
    const res = runCompileCli(["--target", target, "--cache-dir", cache, "--runtime", fakeBun, "--exclude", "hub", "--wire-mcp"]);
    assert.equal(res.exitCode, 0);
    assert.equal((res.output.mcpWire as { alreadyWired: boolean } | null)?.alreadyWired, false);
    assert.equal(readFileSync(`${mcpConfigPath}.bak-before-aot`, "utf8"), original);
    const updated = JSON.parse(readFileSync(mcpConfigPath, "utf8")) as { mcpServers: { fast: { command: string; args: string[] } } };
    assert.equal(updated.mcpServers.fast.command, "/bin/sh");
    assert.deepEqual(updated.mcpServers.fast.args, ["${PLUGIN_ROOT}/dist/run-mcp.sh"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseCompileArgs rejects bad/missing/conflicting flags and --only ghost preserves --off (P2-2, P2-3)", () => {
  assert.throws(() => parseCompileArgs(["--only"]));
  assert.throws(() => parseCompileArgs(["--target", "--prod"]));
  assert.throws(() => parseCompileArgs(["--unknown-flag"]));
  assert.throws(() => parseCompileArgs(["--off", "--wire-mcp"]));
  assert.throws(() => parseCompileArgs(["--list", "--only", "hub"]));
  assert.throws(() => parseCompileArgs(["--target", "/a", "--prod"]));

  const root = mkdtempSync(path.join(os.tmpdir(), "afm-p2-3-"));
  const target = path.join(root, "target");
  const cache = path.join(root, "cache");
  mkdirSync(path.join(target, "dist"), { recursive: true });
  writeFileSync(path.join(target, "dist", "mcp-server.mjs"), "console.log('hub');\n", "utf8");
  try {
    const fakeBun = makeFakeBun(root, "p23");
    assert.equal(runCompileCli(["--target", target, "--cache-dir", cache, "--runtime", fakeBun]).exitCode, 0);
    assert.equal(runCompileCli(["--off", "--target", target, "--cache-dir", cache]).exitCode, 0);
    const ghost = runCompileCli(["--only", "ghost", "--target", target, "--cache-dir", cache, "--runtime", fakeBun]);
    assert.equal(ghost.exitCode, 1);
    assert.equal(readCompileManifest(cache)?.enabled, false);
    assert.equal(existsSync(path.join(cache, "hub.env")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bare --runtime bun resolves via PATH, sanitized names avoid collisions, and allowCodeFromDisk detects require/Worker (P2-4, P2-5, P2-9)", {
  skip: process.platform === "win32",
}, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "afm-p2-459-"));
  const binDir = path.join(root, "bin");
  const target = path.join(root, "target");
  const cache = path.join(root, "cache");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(path.join(target, "dist"), { recursive: true });
  writeFileSync(path.join(target, "dist", "mcp-server.mjs"), "console.log('hub');\n", "utf8");
  const fakeInPath = path.join(binDir, "bun");
  const made = makeFakeBun(binDir, "pathbun");
  writeFileSync(fakeInPath, readFileSync(made, "utf8"), "utf8");
  chmodSync(fakeInPath, 0o755);

  const pA = path.join(target, "a.mjs");
  const pB = path.join(target, "b.mjs");
  const pC = path.join(target, "c.mjs");
  writeFileSync(pA, 'const x = require("./dep.js");\n', "utf8");
  writeFileSync(pB, 'const w = new Worker("./worker.js");\n', "utf8");
  writeFileSync(pC, "export {};\n", "utf8");
  writeFileSync(
    path.join(target, "providers.json"),
    JSON.stringify({
      providers: [
        { name: "a/b", enabled: true, type: "mcp-stdio", command: "node", args: [pA] },
        { name: "a_b", enabled: true, type: "mcp-stdio", command: "node", args: [pB] },
        { name: "a/b", enabled: true, type: "mcp-stdio", command: "node", args: [pC] },
      ],
    }),
    "utf8",
  );

  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir}:${prevPath ?? ""}`;
  try {
    const disc = discoverTargets(target);
    assert.equal(disc.targets.find((t) => t.name === "a/b")?.allowCodeFromDisk, true);
    assert.equal(disc.targets.find((t) => t.name === "a_b")?.allowCodeFromDisk, true);
    assert.equal(disc.skipped.some((s) => s.name === "a/b" && s.reason === "duplicate_name"), true);

    const res = runCompileCli(["--target", target, "--cache-dir", cache, "--runtime", "bun"]);
    assert.equal(res.exitCode, 0);
    const manifest = readCompileManifest(cache)!;
    assert.notEqual(manifest.targets["a/b"].aotPath, manifest.targets["a_b"].aotPath);
    const aotFiles = readdirSync(path.join(cache, "aot"));
    assert.equal(aotFiles.length, 3);
  } finally {
    process.env.PATH = prevPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("hashSourceGraph invalidates compiled entry when relative dependency changes (P2-7)", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "afm-graph-"));
  const cacheDir = path.join(tmpDir, "cache");
  mkdirSync(cacheDir, { recursive: true });
  const libPath = path.join(tmpDir, "lib.mjs");
  const entryPath = path.join(tmpDir, "entry.mjs");
  const runtimePath = path.join(cacheDir, "bun-aot");
  const aotPath = path.join(cacheDir, "entry.aot");

  try {
    writeFileSync(libPath, "export const v = 1;\n", "utf8");
    writeFileSync(entryPath, 'import { v } from "./lib.mjs";\nconsole.log(v);\n', "utf8");
    writeFileSync(runtimePath, "#!/bin/sh\n", "utf8");
    chmodSync(runtimePath, 0o755);
    writeFileSync(aotPath, "aot", "utf8");
    const graphHash = hashSourceGraph(entryPath)!;
    writeFileSync(
      path.join(cacheDir, "compile.json"),
      JSON.stringify({
        version: 1,
        enabled: true,
        runtimePath,
        runtimeVersion: "1.5.1",
        runtimeHash: "rh",
        excluded: [],
        targets: {
          demo: {
            entryPath,
            sourceHash: graphHash,
            aotPath,
            runtimeHash: "rh",
            allowCodeFromDisk: false,
            compiledAt: new Date().toISOString(),
            sizeBytes: 3,
            buildMs: 1,
          },
        },
      }),
      "utf8",
    );

    assert.equal(resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir }).accelerated, true);
    writeFileSync(libPath, "export const v = 2;\n", "utf8");
    assert.equal(resolveAcceleratedCommand("demo", "node", [entryPath], { cacheDir }).reason, "stale_hash");

    // P2-C: TS .js -> .ts mapping and literal dynamic import()
    const tsLib = path.join(tmpDir, "tslib.ts");
    const tsEntry = path.join(tmpDir, "entry.ts");
    writeFileSync(tsLib, "export const x = 1;\n", "utf8");
    writeFileSync(tsEntry, 'import { x } from "./tslib.js";\nconsole.log(x);\n', "utf8");
    const tsHash1 = hashSourceGraph(tsEntry);
    assert.notEqual(tsHash1, sha256File(tsEntry));
    writeFileSync(tsLib, "export const x = 2;\n", "utf8");
    assert.notEqual(hashSourceGraph(tsEntry), tsHash1);

    const dynDep = path.join(tmpDir, "dyn.mjs");
    const dynEntry = path.join(tmpDir, "dyn-entry.mjs");
    writeFileSync(dynDep, "export const d = 1;\n", "utf8");
    writeFileSync(dynEntry, 'const mod = await import("./dyn.mjs");\nconsole.log(mod.d);\n', "utf8");
    const dynHash1 = hashSourceGraph(dynEntry);
    assert.notEqual(dynHash1, sha256File(dynEntry));
    writeFileSync(dynDep, "export const d = 2;\n", "utf8");
    assert.notEqual(hashSourceGraph(dynEntry), dynHash1);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ToolRegistry falls back to original node provider when AOT launch fails (P2-8) and bridge uses node", async () => {
  assert.equal(resolveBridgeNodeCommand("/usr/bin/node", {}), "/usr/bin/node");
  assert.equal(resolveBridgeNodeCommand("/tmp/bun-aot-1234", {}), "node");
  assert.equal(resolveBridgeNodeCommand("/tmp/bun-aot-1234", { AGY_FAST_NODE_BIN: "/custom/node" }), "/custom/node");

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "afm-retry-"));
  const cacheDir = path.join(tmpDir, "cache");
  mkdirSync(cacheDir, { recursive: true });
  const providerPath = path.join(tmpDir, "echo-mcp.mjs");
  const badRuntime = path.join(cacheDir, "bad-bun-aot");
  const fakeAot = path.join(cacheDir, "echo.aot");
  writeFileSync(
    providerPath,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1" } } }) + "\\n");
  else if (m.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping", description: "ok", inputSchema: { type: "object" } }] } }) + "\\n");
});
`,
    "utf8",
  );
  writeFileSync(badRuntime, "#!/bin/sh\nexit 1\n", "utf8");
  chmodSync(badRuntime, 0o755);
  writeFileSync(fakeAot, "broken", "utf8");
  writeFileSync(
    path.join(cacheDir, "compile.json"),
    JSON.stringify({
      version: 1,
      enabled: true,
      runtimePath: badRuntime,
      runtimeVersion: "1.5.1",
      runtimeHash: "rh",
      excluded: [],
      targets: {
        echo: {
          entryPath: providerPath,
          sourceHash: hashSourceGraph(providerPath),
          aotPath: fakeAot,
          runtimeHash: "rh",
          allowCodeFromDisk: false,
          compiledAt: new Date().toISOString(),
          sizeBytes: 6,
          buildMs: 1,
        },
      },
    }),
    "utf8",
  );
  const providersPath = path.join(tmpDir, "providers.json");
  writeFileSync(
    providersPath,
    JSON.stringify({
      providers: [{ name: "echo", enabled: true, type: "mcp-stdio", command: process.execPath, args: [providerPath], expose: "eager" }],
    }),
    "utf8",
  );

  const registry = new ToolRegistry({
    includeBridge: false,
    includeExternal: true,
    includeJev: false,
    providersPath,
    cacheDir,
  });
  try {
    await registry.ensureInitialized();
    assert.equal(registry.listAllToolNames().includes("echo_ping"), true);
  } finally {
    await registry.closeAll();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("run-mcp.sh direct shebang execution enforces strict mtime, -f, case-insensitive disable, and spaces (P2-6)", {
  skip: process.platform === "win32",
}, async () => {
  assert.equal(existsSync(ROOT_BUNDLE), true, `Missing ${ROOT_BUNDLE}; run npm run build first`);
  const baseTmp = mkdtempSync(path.join(os.tmpdir(), "afm launcher space "));
  const tmpTarget = path.join(baseTmp, "target dir");
  const tmpCache = path.join(baseTmp, "cache dir");
  mkdirSync(tmpCache, { recursive: true });
  try {
    execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "install.mjs"), "--no-build", "--target", tmpTarget], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
    const launcher = path.join(tmpTarget, "dist", "run-mcp.sh");
    const mjsPath = path.join(tmpTarget, "dist", "mcp-server.mjs");
    assert.equal(existsSync(path.join(tmpTarget, "dist", "compile.mjs")), true);
    assert.equal((statSync(launcher).mode & 0o111) !== 0, true);

    const baseEnv = {
      ...process.env,
      AGY_FAST_MODE_CACHE_DIR: tmpCache,
      AGY_FAST_MODE_DISABLE_BRIDGE: "1",
    };

    // 1. Direct shebang execution without hub.env -> node fallback
    const initRes = await rpcSession(launcher, [], [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    ], { env: baseEnv });
    assert.equal(initRes.ok, true, initRes.stderr || initRes.error);
    assert.equal((initRes.responses[1]?.result as { serverInfo?: { name?: string } })?.serverInfo?.name, "agy-fast-mode");

    // 2. Fresh hub.env -> invokes fake runtime and exports AGY_FAST_MODE_PLUGIN_ROOT
    const fakeRuntime = path.join(tmpCache, "fake bun aot");
    const fakeAot = path.join(tmpCache, "hub.aot");
    writeFileSync(
      fakeRuntime,
      '#!/bin/sh\nprintf \'{"jsonrpc":"2.0","id":1,"result":{"runtime":"fake","root":"%s","arg":"%s"}}\\n\' "$AGY_FAST_MODE_PLUGIN_ROOT" "$1"\n',
      "utf8",
    );
    chmodSync(fakeRuntime, 0o755);
    writeFileSync(fakeAot, "fake", "utf8");
    const mjsMtime = statSync(mjsPath).mtime;
    const future = new Date(mjsMtime.getTime() + 60_000);
    utimesSync(fakeAot, future, future);
    writeFileSync(
      path.join(tmpCache, "hub.env"),
      `AOT_RUNTIME=${fakeRuntime}\nAOT_PROGRAM=${fakeAot}\nAOT_SOURCE=${mjsPath}\n`,
      "utf8",
    );

    const fakeRes = await rpcSession(launcher, [], [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    ], { env: baseEnv });
    assert.equal(fakeRes.ok, true, fakeRes.stderr || fakeRes.error);
    const result = fakeRes.responses[1]?.result as { runtime?: string; root?: string; arg?: string };
    assert.equal(result.runtime, "fake");
    assert.equal(result.root, tmpTarget);
    assert.equal(result.arg, `--aot-program-file=${fakeAot}`);

    // 3. Case-insensitive AGY_FAST_MODE_DISABLE_AOT=TRUE -> falls back to node
    const disRes = await rpcSession(launcher, [], [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    ], { env: { ...baseEnv, AGY_FAST_MODE_DISABLE_AOT: " TRUE " } });
    assert.equal(disRes.ok, true, disRes.stderr || disRes.error);
    assert.equal((disRes.responses[1]?.result as { serverInfo?: { name?: string } })?.serverInfo?.name, "agy-fast-mode");

    // 4. Equal mtime (same whole second so both files share exact ns timestamp) -> falls back to node (strict -nt)
    const eqTime = new Date(Math.floor(mjsMtime.getTime() / 1000) * 1000);
    utimesSync(mjsPath, eqTime, eqTime);
    utimesSync(fakeAot, eqTime, eqTime);
    const eqRes = await rpcSession(launcher, [], [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    ], { env: baseEnv });
    assert.equal(eqRes.ok, true, eqRes.stderr || eqRes.error);
    assert.equal((eqRes.responses[1]?.result as { serverInfo?: { name?: string } })?.serverInfo?.name, "agy-fast-mode");

    // 5. Directory path as AOT_RUNTIME -> falls back to node (-f check)
    const dirRt = path.join(tmpCache, "dir-rt");
    mkdirSync(dirRt, { recursive: true });
    utimesSync(fakeAot, future, future);
    writeFileSync(
      path.join(tmpCache, "hub.env"),
      `AOT_RUNTIME=${dirRt}\nAOT_PROGRAM=${fakeAot}\nAOT_SOURCE=${mjsPath}\n`,
      "utf8",
    );
    const dirRes = await rpcSession(launcher, [], [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    ], { env: baseEnv });
    assert.equal(dirRes.ok, true, dirRes.stderr || dirRes.error);
    assert.equal((dirRes.responses[1]?.result as { serverInfo?: { name?: string } })?.serverInfo?.name, "agy-fast-mode");
  } finally {
    rmSync(baseTmp, { recursive: true, force: true });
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
      runtimeHash: string;
      compiled: Array<{ name: string; allowCodeFromDisk: boolean }>;
      failed: Array<{ name: string; error: string }>;
    };

    assert.equal(compileOut.enabled, true);
    assert.equal(compileOut.hubEnvActive, true);
    assert.equal(compileOut.failed.length, 0, JSON.stringify(compileOut.failed));
    assert.equal(existsSync(compileOut.runtimePath), true);
    assert.match(path.basename(compileOut.runtimePath), /^bun-aot-[0-9a-f]{12}$/);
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
      launcher,
      [],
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
      launcher,
      [],
      [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }],
      { env: e2eEnv },
    );
    assert.equal(offRes.ok, true, offRes.stderr || offRes.error);
    assert.equal(
      (offRes.responses[1]?.result as { serverInfo?: { name?: string } })?.serverInfo?.name,
      "agy-fast-mode",
    );

    const rawProv = readFileSync(path.join(tmpTarget, "providers.json"), "utf8");
    assert.equal(rawProv.includes("--aot-program-file"), false);
  } finally {
    rmSync(tmpTarget, { recursive: true, force: true });
    rmSync(tmpCache, { recursive: true, force: true });
  }
});

test("bridge-enabled AOT hub spawns agy-fast bridge using node instead of bun-aot", {
  skip: process.platform === "win32" || !findHostAotBun(),
}, async () => {
  assert.equal(existsSync(ROOT_BUNDLE), true);
  assert.equal(existsSync(COMPILE_BUNDLE), true);
  const aotBun = findHostAotBun()!;

  const tmpTarget = mkdtempSync(path.join(os.tmpdir(), "afm-aot-bridge-"));
  const tmpCache = mkdtempSync(path.join(os.tmpdir(), "afm-aot-bridge-cache-"));
  try {
    execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "install.mjs"), "--no-build", "--target", tmpTarget], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
    writeFileSync(path.join(tmpTarget, "providers.json"), JSON.stringify({ providers: [] }), "utf8");

    const fakeBridge = path.join(tmpTarget, "fake-agy-fast.mjs");
    writeFileSync(
      fakeBridge,
      `import path from "node:path";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake-agy-fast", version: "1" } } }) + "\\n");
  } else if (m.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "batch_search", description: "stub", inputSchema: { type: "object" } }] } }) + "\\n");
  } else if (m.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ execBase: path.basename(process.execPath) }) }] } }) + "\\n");
  }
});
`,
      "utf8",
    );

    execFileSync(
      process.execPath,
      [path.join(tmpTarget, "dist", "compile.mjs"), "--target", tmpTarget, "--cache-dir", tmpCache, "--runtime", aotBun, "--only", "hub"],
      { encoding: "utf8" },
    );

    const launcher = path.join(tmpTarget, "dist", "run-mcp.sh");
    const env = {
      ...process.env,
      AGY_FAST_MODE_CACHE_DIR: tmpCache,
      AGY_FAST_MODE_DISABLE_BRIDGE: "0",
      AGY_FAST_SERVER_PATH: fakeBridge,
    };
    const res = await rpcSession(
      launcher,
      [],
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "batch_search", arguments: {} } },
      ],
      { env },
    );
    assert.equal(res.ok, true, res.stderr || res.error);
    const tools = ((res.responses[2]?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    assert.equal(tools.includes("batch_search"), true, `expected batch_search, got ${tools.join(",")}`);
    const payload = JSON.parse(
      ((res.responses[3]?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? "{}"),
    ) as { execBase?: string };
    assert.equal(payload.execBase, "node");
  } finally {
    rmSync(tmpTarget, { recursive: true, force: true });
    rmSync(tmpCache, { recursive: true, force: true });
  }
});
