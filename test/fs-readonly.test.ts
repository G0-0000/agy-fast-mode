import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createFsReadonlyTools } from "../src/providers/fs-readonly.ts";
import type { ExecContext } from "../src/types.ts";

test("read_text slices lines and rejects binary/missing files", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-fs-"));
  const ctx: ExecContext = { cwd: dir, readOnlyMode: true, cacheDir: dir };
  const tools = Object.fromEntries(createFsReadonlyTools().map((t) => [t.name, t]));
  try {
    writeFileSync(path.join(dir, "sample.txt"), "one\ntwo\nthree\nfour\n", "utf8");
    writeFileSync(path.join(dir, "bin.dat"), Buffer.from([0x41, 0x00, 0x42]));

    const slice = await tools.read_text.execute({ path: "sample.txt", startLine: 2, endLine: 3 }, ctx);
    assert.equal(slice.ok, true);
    assert.match(slice.stdout, /2: two\n3: three/);

    const missing = await tools.read_text.execute({ path: "nope.txt" }, ctx);
    assert.equal(missing.ok, false);
    assert.match(missing.stderr ?? "", /not found/);

    const bin = await tools.read_text.execute({ path: "bin.dat" }, ctx);
    assert.equal(bin.ok, false);
    assert.match(bin.stderr ?? "", /binary/);

    const hugePath = path.join(dir, "huge.log");
    writeFileSync(hugePath, "");
    truncateSync(hugePath, 11 * 1024 * 1024);
    const huge = await tools.read_text.execute({ path: "huge.log" }, ctx);
    assert.equal(huge.ok, false);
    assert.match(huge.stderr ?? "", /too large/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("list_dir sorts deterministically and returns json string[]", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-ld-"));
  const ctx: ExecContext = { cwd: dir, readOnlyMode: true, cacheDir: dir };
  const tools = Object.fromEntries(createFsReadonlyTools().map((t) => [t.name, t]));
  try {
    writeFileSync(path.join(dir, "b.txt"), "b");
    writeFileSync(path.join(dir, "a.txt"), "a");
    writeFileSync(path.join(dir, ".hidden"), "h");
    mkdirSync(path.join(dir, "sub"));

    const res = await tools.list_dir.execute({}, ctx);
    assert.equal(res.ok, true);
    assert.deepEqual(res.json, ["a.txt", "b.txt", "sub/"]);

    const withHidden = await tools.list_dir.execute({ showHidden: true }, ctx);
    assert.deepEqual(withHidden.json, [".hidden", "a.txt", "b.txt", "sub/"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
