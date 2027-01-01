import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StdioMcpClient } from "../../../src/providers/mcp-client.ts";
import {
  AftSessionClient,
  buildConfigTiersForRoot,
  isWithinRoot,
  loadUserSettings,
  type ConfigTier,
} from "../src/bridge.ts";
import { createAftTools, type AftClientLike } from "../src/tools.ts";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const BUNDLE = path.join(PLUGIN_ROOT, "dist", "aft-agy.mjs");

function checkSchemaHygiene(node: unknown, ptr: string): void {
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  const s = node as Record<string, unknown>;
  if (s.type !== undefined) {
    assert.equal(typeof s.type, "string", `${ptr}: type must be scalar string`);
  }
  if (Array.isArray(s.required)) {
    const req = s.required as string[];
    assert.equal(new Set(req).size, req.length, `${ptr}: duplicate entries in required`);
  }
  if (s.properties && typeof s.properties === "object" && !Array.isArray(s.properties)) {
    for (const [k, v] of Object.entries(s.properties as Record<string, unknown>)) {
      assert.equal(typeof (v as Record<string, unknown>)?.type, "string", `${ptr}.properties.${k}: missing scalar type`);
      checkSchemaHygiene(v, `${ptr}.properties.${k}`);
    }
  }
  if (s.items) checkSchemaHygiene(s.items, `${ptr}.items`);
}

function makeIsolatedXdg(baseDir: string): Record<string, string> {
  const xdgConfig = path.join(baseDir, "xdg-config");
  const xdgData = path.join(baseDir, "xdg-data");
  const xdgCache = path.join(baseDir, "xdg-cache");
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgData, { recursive: true });
  mkdirSync(xdgCache, { recursive: true });
  return {
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
  };
}

test("tool schemas satisfy Antigravity hygiene in both hashline and default modes", () => {
  for (const mode of ["hashline", "default"] as const) {
    for (const revisionReads of [false, true]) {
      const tools = createAftTools(mode, { revisionReads });
      assert.ok(tools.length >= 15);
      for (const t of tools) {
        const schema = t.inputSchema;
        const topReq = Array.isArray(schema.required) ? (schema.required as string[]) : [];
        const topProps = (schema.properties && typeof schema.properties === "object" ? schema.properties : {}) as Record<string, unknown>;
        assert.equal(topReq.includes("toolSummary"), false, `${mode}:${t.name} must not require toolSummary`);
        assert.equal(Object.hasOwn(topProps, "toolSummary"), false, `${mode}:${t.name} must not declare toolSummary`);
        assert.notEqual(schema.additionalProperties, false, `${mode}:${t.name} must not set top-level additionalProperties: false`);
        checkSchemaHygiene(schema, `${mode}:${t.name}`);

        if (t.name === "read" || t.name === "aft_outline" || t.name === "aft_zoom") {
          assert.equal(Object.hasOwn(topProps, "ref"), revisionReads, `${mode}:${t.name} ref gating mismatch`);
        }
        if (t.name === "aft_callgraph") {
          const opSchema = topProps.op as { enum?: string[] };
          assert.equal(opSchema.enum?.includes("trace_to_symbol"), true);
        }
      }
    }
  }
});

test("buildConfigTiersForRoot preserves ConfigTier[] array shape and per-project isolation", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aft-agy-tiers-"));
  try {
    const userPath = path.join(tmpDir, "user-aft.jsonc");
    const projectPath = path.join(tmpDir, "proj", ".cortexkit", "aft.jsonc");
    const fakeTiers: ConfigTier[] = [
      {
        tier: "user",
        source: userPath,
        doc: `{ // comment\n "semantic": { "backend": "openai_compatible", "base_url": "http://localhost:8084/v1" }, "edit_mode": "default", }`,
      },
      {
        tier: "project",
        source: projectPath,
        doc: JSON.stringify({ disabled_tools: ["aft_move"] }),
      },
    ];
    const built = buildConfigTiersForRoot({
      mod: {
        resolveCortexKitUserConfigReadPath: () => userPath,
        resolveProjectConfigReadPath: () => projectPath,
        readConfigTiers: () => fakeTiers,
      },
      projectRoot: path.join(tmpDir, "proj"),
      editMode: "hashline",
      outsideProject: "ask_to_change",
      disabledTools: undefined,
      disableIndexes: true,
    });

    assert.equal(Array.isArray(built.tiers), true);
    assert.equal(built.tiers.length, 2);
    assert.equal(built.tiers.filter((t) => t.tier === "user").length, 1);
    assert.equal(built.tiers[1].tier, "project");
    assert.equal(built.tiers[1].source, projectPath);
    const mergedUser = JSON.parse(built.tiers[0].doc) as Record<string, unknown>;
    assert.equal(mergedUser.edit_mode, "hashline");
    assert.deepEqual(mergedUser.disabled_tools, []);
    assert.deepEqual(mergedUser.file_access, { outside_project: "ask_to_change" });
    assert.deepEqual(mergedUser.indexes, { trigram: false, semantic: false, callgraph: false });
    assert.deepEqual(mergedUser.semantic, { backend: "openai_compatible", base_url: "http://localhost:8084/v1" });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("loadUserSettings accepts ask_to_change, AFT_AGY_ENABLE_ALL=true, and AFT_AGY_REVISION_READS", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aft-agy-settings-"));
  const saved = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    AFT_AGY_ENABLE_ALL: process.env.AFT_AGY_ENABLE_ALL,
    AFT_AGY_OUTSIDE_PROJECT: process.env.AFT_AGY_OUTSIDE_PROJECT,
    AFT_AGY_REVISION_READS: process.env.AFT_AGY_REVISION_READS,
  };
  try {
    const cfgDir = path.join(tmpDir, "cortexkit");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      path.join(cfgDir, "aft.jsonc"),
      JSON.stringify({
        file_access: { outside_project: "ask_to_change" },
        disabled_tools: ["aft_delete"],
        revision_reads: false,
      }),
      "utf8",
    );
    process.env.XDG_CONFIG_HOME = tmpDir;
    delete process.env.AFT_AGY_OUTSIDE_PROJECT;
    process.env.AFT_AGY_ENABLE_ALL = "true";
    process.env.AFT_AGY_REVISION_READS = "true";

    const s = loadUserSettings();
    assert.equal(s.outsideProject, "ask_to_change");
    assert.deepEqual(s.disabledTools, []);
    assert.equal(s.revisionReads, true);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("hashline edit runs preflight and blocks outside-project targets", async () => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const client = new AftSessionClient({ editMode: "hashline", outsideProject: "ask" });
  const fake: AftClientLike = {
    editMode: "hashline",
    assertPathAllowed: (p, root, access) => client.assertPathAllowed(p, root, access),
    callTool: async (_root, cmd, rawArgs) => {
      calls.push({ cmd, args: rawArgs });
      if (cmd === "hashline_preflight") {
        return { success: true, affected_paths: ["/etc/passwd"], mv_destinations: [] };
      }
      return { success: true, text: "edited" };
    },
  };

  const editTool = createAftTools("hashline").find((t) => t.name === "edit")!;
  await assert.rejects(
    () => editTool.execute({ patch: "[/etc/passwd#DEAD]\nPUT 1:\n+b" }, fake, "/tmp/demo-root"),
    /outside project root/i,
  );
  assert.deepEqual(calls.map((c) => c.cmd), ["hashline_preflight"]);
});

test("wire mapping for aft_search, aft_callgraph, and default edit", async () => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const fake: AftClientLike = {
    editMode: "default",
    assertPathAllowed: () => {},
    callTool: async (_root, cmd, rawArgs) => {
      calls.push({ cmd, args: rawArgs });
      return { success: true, text: "ok" };
    },
  };
  const tools = createAftTools("default");
  const byName = new Map(tools.map((t) => [t.name, t]));

  await byName.get("aft_search")!.execute({ query: "auth token", topK: 5, includeTests: false }, fake, "/repo");
  await byName.get("aft_callgraph")!.execute(
    { op: "trace_to_symbol", path: "a.ts", symbol: "foo", toPath: "b.ts", toSymbol: "bar", depth: 2 },
    fake,
    "/repo",
  );
  await byName.get("edit")!.execute(
    { path: "a.ts", edits: [{ oldString: "1", newString: "2" }] },
    fake,
    "/repo",
  );

  assert.deepEqual(calls, [
    { cmd: "search", args: { query: "auth token", topK: 5, includeTests: false } },
    { cmd: "callgraph", args: { op: "trace_to_symbol", filePath: "a.ts", symbol: "foo", toFile: "b.ts", toSymbol: "bar", depth: 2 } },
    { cmd: "edit", args: { path: "a.ts", edits: [{ oldString: "1", newString: "2" }] } },
  ]);
});

test("outside_project policies and symlink-safe isWithinRoot enforce boundaries", () => {
  const base = mkdtempSync(path.join(os.tmpdir(), "aft-agy-perm-"));
  try {
    const root = path.join(base, "proj");
    const outsideDir = path.join(base, "outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const linkOut = path.join(root, "link_out");
    symlinkSync(outsideDir, linkOut);
    const danglingLink = path.join(root, "dangling_out");
    symlinkSync(path.join(outsideDir, "future-file.txt"), danglingLink);

    const inside = path.join(root, "a.ts");
    const dotDotPrefix = path.join(root, "..foo");
    const outside = path.join(outsideDir, "outside.ts");
    const escapedNew = path.join(linkOut, "new.txt");

    assert.equal(isWithinRoot(dotDotPrefix, root), true, "..foo inside root must be allowed");
    assert.equal(isWithinRoot(escapedNew, root), false, "non-existent file under symlink parent must be caught");
    assert.equal(isWithinRoot(danglingLink, root), false, "dangling symlink to outside must be caught");

    const allow = new AftSessionClient({ outsideProject: "allow" });
    const askToChange = new AftSessionClient({ outsideProject: "ask_to_change" });
    const refuse = new AftSessionClient({ outsideProject: "refuse" });
    const ask = new AftSessionClient({ outsideProject: "ask" });

    assert.doesNotThrow(() => allow.assertPathAllowed(outside, root, "write"));
    assert.doesNotThrow(() => askToChange.assertPathAllowed(outside, root, "read"));
    assert.throws(() => askToChange.assertPathAllowed(outside, root, "write"), /ask_to_change/);
    assert.doesNotThrow(() => refuse.assertPathAllowed(inside, root, "write"));
    assert.doesNotThrow(() => refuse.assertPathAllowed(dotDotPrefix, root, "write"));
    assert.doesNotThrow(() => ask.assertPathAllowed(inside, root, "write"));
    assert.throws(() => refuse.assertPathAllowed(escapedNew, root, "write"), /outside_project=refuse/);
    assert.throws(() => refuse.assertPathAllowed(danglingLink, root, "write"), /outside_project=refuse/);
    assert.throws(() => refuse.assertPathAllowed(outside, root, "write"), /outside_project=refuse/);
    assert.throws(() => ask.assertPathAllowed(outside, root, "write"), /cannot prompt for 'ask'/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("aft_safety previews undo and restore paths before running safety", async () => {
  const client = new AftSessionClient({ outsideProject: "refuse" });
  const sent: string[] = [];
  const fake: AftClientLike = {
    editMode: "default",
    assertPathAllowed: (p, root, access) => client.assertPathAllowed(p, root, access),
    sendCommand: async (_root, cmd) => {
      sent.push(cmd);
      return { success: true, paths: ["/etc/shadow"] };
    },
    callTool: async () => {
      throw new Error("safety must not be called when preview path is outside root");
    },
  };
  const safety = createAftTools("default").find((t) => t.name === "aft_safety")!;
  await assert.rejects(() => safety.execute({ op: "undo" }, fake, "/tmp/proj"), /outside_project=refuse/);
  await assert.rejects(() => safety.execute({ op: "restore", name: "cp1" }, fake, "/tmp/proj"), /outside_project=refuse/);
  assert.deepEqual(sent, ["undo_preview", "checkpoint_paths"]);
});

test("bash uses millisecond timeout via sendCommand, polls terminal statuses, and reports errors", async () => {
  const commands: Array<{ cmd: string; params: Record<string, unknown> }> = [];
  let statusIdx = 0;
  const replies: Array<Record<string, unknown>> = [
    { success: true, status: "starting", task_id: "t1" },
    { success: true, status: "running", task_id: "t1" },
    { success: true, status: "timed_out", task_id: "t1", output_preview: "partial", exit_code: null },
  ];
  const fake: AftClientLike = {
    editMode: "default",
    assertPathAllowed: () => {},
    callTool: async () => {
      throw new Error("bash must use sendCommand when available");
    },
    sendCommand: async (_root, cmd, params = {}) => {
      commands.push({ cmd, params });
      if (cmd === "bash") return replies[0];
      if (cmd === "bash_status") return replies[++statusIdx];
      return { success: true };
    },
  };

  const bash = createAftTools("default").find((t) => t.name === "bash")!;
  const res = await bash.execute({ command: "sleep 1", timeout: 5000 }, fake, "/repo");
  assert.equal(commands[0].cmd, "bash");
  assert.equal(commands[0].params.timeout, 5000);
  assert.equal(commands[1].cmd, "bash_status");
  assert.equal(commands[1].params.exit, undefined);
  assert.equal(commands[1].params.structured_output, true);
  assert.equal(res.isError, true, "timed_out with null exit_code must be marked isError");
  assert.match(res.text, /partial/);
  assert.match(res.text, /timed out/i);
});

test("subcConnectionFile fails loudly when missing instead of downgrading to standalone", async () => {
  const missing = path.join(os.tmpdir(), `aft-agy-missing-subc-${process.pid}-${Date.now()}.sock`);
  const client = new AftSessionClient({ subcConnectionFile: missing });
  try {
    await assert.rejects(() => client.ensurePool(), /subc|connection|missing|exist|ENOENT/i);
  } finally {
    await client.close();
  }
});

test("bundled aft-agy MCP server runs isolated full live workflow (including bash ms timeout, symlink guard, allow outside, and multi-project config)", async () => {
  assert.equal(existsSync(BUNDLE), true, `Missing bundle ${BUNDLE}; run npm run build in plugins/aft-agy`);
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "aft-agy-e2e-"));
  const tmpDir = path.join(baseDir, "proj-a");
  const projB = path.join(baseDir, "proj-b");
  const outsideDir = path.join(baseDir, "outside");
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(projB, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  symlinkSync(outsideDir, path.join(tmpDir, "link_out"));
  const xdgEnv = makeIsolatedXdg(baseDir);

  const client = new StdioMcpClient({
    name: "aft-agy-e2e",
    command: process.execPath,
    args: [BUNDLE],
    cwd: tmpDir,
    env: {
      ...xdgEnv,
      AFT_AGY_EDIT_MODE: "hashline",
      AFT_AGY_OUTSIDE_PROJECT: "refuse",
      AFT_AGY_DISABLE_INDEXES: "1",
    },
    callTimeoutMs: 60_000,
  });

  const callText = async (c: StdioMcpClient, name: string, args: Record<string, unknown>, cwd = tmpDir) => {
    const res = (await c.callTool(name, { cwd, ...args })) as {
      content?: Array<{ text?: string }>;
      isError?: boolean;
    };
    const text = res.content?.map((item) => item.text ?? "").join("\n") ?? "";
    return { text, isError: res.isError === true };
  };

  try {
    const listed = await client.listTools();
    const names = listed.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "aft_callgraph",
      "aft_conflicts",
      "aft_delete",
      "aft_move",
      "aft_outline",
      "aft_safety",
      "aft_search",
      "aft_zoom",
      "ast_grep_replace",
      "ast_grep_search",
      "bash",
      "edit",
      "grep",
      "read",
      "write",
    ]);

    // 1. Write file + checkpoint
    const writeRes = await callText(client, "write", {
      path: "math.ts",
      content: "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    });
    assert.equal(writeRes.isError, false, writeRes.text);

    const cpRes = await callText(client, "aft_safety", { op: "checkpoint", name: "before-edit", files: ["math.ts"] });
    assert.equal(cpRes.isError, false, cpRes.text);

    // 2. Read file with hashline #TAG header
    const readRes = await callText(client, "read", { path: "math.ts" });
    assert.equal(readRes.isError, false, readRes.text);
    const tagMatch = readRes.text.match(/\[[^\]#]+#([A-Za-z0-9]+)\]/);
    if (!tagMatch) assert.fail(`Expected hashline tag in read output:\n${readRes.text}`);
    const tag = tagMatch[1];

    // 3. Edit using hashline patch
    const patch = `[math.ts#${tag}]\nPUT 2:\n+  return a + b + 1;`;
    const editRes = await callText(client, "edit", { patch });
    assert.equal(editRes.isError, false, editRes.text);
    assert.match(readFileSync(path.join(tmpDir, "math.ts"), "utf8"), /a \+ b \+ 1/);

    // 4. Outline, zoom, grep
    const outlineRes = await callText(client, "aft_outline", { target: "math.ts" });
    assert.equal(outlineRes.isError, false, outlineRes.text);
    assert.match(outlineRes.text, /add/);

    const zoomRes = await callText(client, "aft_zoom", { batch: [{ target: "math.ts", symbols: ["add"] }] });
    assert.equal(zoomRes.isError, false, zoomRes.text);
    assert.match(zoomRes.text, /return a \+ b \+ 1/);

    const grepRes = await callText(client, "grep", { pattern: "return a \\+ b", path: "math.ts" });
    assert.equal(grepRes.isError, false, grepRes.text);
    assert.match(grepRes.text, /math\.ts/);

    // 5. AST grep search & replace
    const astSearchRes = await callText(client, "ast_grep_search", {
      pattern: "return $X + 1",
      lang: "typescript",
      paths: ["math.ts"],
    });
    assert.equal(astSearchRes.isError, false, astSearchRes.text);

    const astDryRes = await callText(client, "ast_grep_replace", {
      pattern: "return a + b + 1",
      rewrite: "return a + b + 2",
      lang: "typescript",
      paths: ["math.ts"],
      dryRun: true,
    });
    assert.equal(astDryRes.isError, false, astDryRes.text);
    assert.match(readFileSync(path.join(tmpDir, "math.ts"), "utf8"), /a \+ b \+ 1/);

    const astApplyRes = await callText(client, "ast_grep_replace", {
      pattern: "return a + b + 1",
      rewrite: "return a + b + 2",
      lang: "typescript",
      paths: ["math.ts"],
      dryRun: false,
    });
    assert.equal(astApplyRes.isError, false, astApplyRes.text);
    assert.match(readFileSync(path.join(tmpDir, "math.ts"), "utf8"), /a \+ b \+ 2/);

    // 6. Safety restore (exercises checkpoint_paths preview)
    const restoreRes = await callText(client, "aft_safety", { op: "restore", name: "before-edit" });
    assert.equal(restoreRes.isError, false, restoreRes.text);
    assert.doesNotMatch(readFileSync(path.join(tmpDir, "math.ts"), "utf8"), /\+ 2/);

    // 7. Move & delete (zero-config XDG defaults must allow both)
    const moveRes = await callText(client, "aft_move", { path: "math.ts", destination: "lib/math2.ts" });
    assert.equal(moveRes.isError, false, moveRes.text);
    assert.equal(existsSync(path.join(tmpDir, "lib", "math2.ts")), true);

    const delRes = await callText(client, "aft_delete", { files: ["lib/math2.ts"] });
    assert.equal(delRes.isError, false, delRes.text);
    assert.equal(existsSync(path.join(tmpDir, "lib", "math2.ts")), false);

    // 8. Foreground bash: default 60s ms timeout, non-zero exit, and short timeout
    const bashOk = await callText(client, "bash", { command: "sleep 0.25; echo AFT_BASH_OK" });
    assert.equal(bashOk.isError, false, bashOk.text);
    assert.match(bashOk.text, /AFT_BASH_OK/);

    const bashErr = await callText(client, "bash", { command: "exit 42" });
    assert.equal(bashErr.isError, true, bashErr.text);
    assert.match(bashErr.text, /42/);

    const bashTimeout = await callText(client, "bash", { command: "sleep 5", timeout: 300 });
    assert.equal(bashTimeout.isError, true, bashTimeout.text);

    // 9. Conflicts
    writeFileSync(path.join(tmpDir, "extra.txt"), "ok\n", "utf8");
    const conflictsRes = await callText(client, "aft_conflicts", {});
    assert.equal(typeof conflictsRes.text, "string");

    // 10. Outside-project refusal enforced end-to-end (direct + symlink parent escape)
    const outsideRes = await callText(client, "read", { path: "/etc/hosts" });
    assert.equal(outsideRes.isError, true);
    assert.match(outsideRes.text, /outside project root/i);

    const symlinkWriteRes = await callText(client, "write", { path: "link_out/pwn.txt", content: "nope" });
    assert.equal(symlinkWriteRes.isError, true, symlinkWriteRes.text);
    assert.equal(existsSync(path.join(outsideDir, "pwn.txt")), false);

    // 11. Multi-project config loader: proj-b disables aft_move via .cortexkit/aft.jsonc
    mkdirSync(path.join(projB, ".cortexkit"), { recursive: true });
    writeFileSync(
      path.join(projB, ".cortexkit", "aft.jsonc"),
      JSON.stringify({ disabled_tools: ["aft_move"] }),
      "utf8",
    );
    writeFileSync(path.join(projB, "x.ts"), "export const x = 1;\n", "utf8");
    const projBMove = await callText(client, "aft_move", { path: "x.ts", destination: "y.ts" }, projB);
    assert.equal(projBMove.isError, true, projBMove.text);
    assert.match(projBMove.text, /disabled/i);

    // 12. Allow policy end-to-end: writing outside project root succeeds
    const allowClient = new StdioMcpClient({
      name: "aft-agy-allow",
      command: process.execPath,
      args: [BUNDLE],
      cwd: tmpDir,
      env: {
        ...xdgEnv,
        AFT_AGY_EDIT_MODE: "hashline",
        AFT_AGY_OUTSIDE_PROJECT: "allow",
        AFT_AGY_DISABLE_INDEXES: "1",
      },
      callTimeoutMs: 30_000,
    });
    try {
      const outsideTarget = path.join(outsideDir, "allowed.txt");
      const allowWrite = await callText(allowClient, "write", { path: outsideTarget, content: "ok-outside\n" }, tmpDir);
      assert.equal(allowWrite.isError, false, allowWrite.text);
      assert.equal(readFileSync(outsideTarget, "utf8"), "ok-outside\n");
    } finally {
      await allowClient.close();
    }
  } finally {
    await client.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
