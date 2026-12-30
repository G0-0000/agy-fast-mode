import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runTerminal } from "../src/providers/terminal.ts";

test("terminal separates stdout and stderr and parses json stdout", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-term-"));
  try {
    const rec = await runTerminal(
      { command: `printf '{"ok":true,"n":42}' && printf 'warn-line' >&2` },
      { cwd: dir },
    );
    assert.equal(rec.ok, true);
    assert.equal(rec.return_code, 0);
    assert.equal(rec.stderr, "warn-line");
    assert.deepEqual(rec.json, { ok: true, n: 42 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("terminal scrubs secret env vars while preserving PATH", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-term-env-"));
  const prevKey = process.env.MY_API_KEY;
  const prevPwd = process.env.DB_PASSWORD;
  const prevTok = process.env.AUTH_TOKEN;
  process.env.MY_API_KEY = "super-secret-1";
  process.env.DB_PASSWORD = "super-secret-2";
  process.env.AUTH_TOKEN = "super-secret-3";
  try {
    const rec = await runTerminal(
      { command: `printf "K=%s|P=%s|T=%s|HAS_PATH=%s" "$MY_API_KEY" "$DB_PASSWORD" "$AUTH_TOKEN" "\${PATH:+yes}"` },
      { cwd: dir },
    );
    assert.equal(rec.ok, true);
    assert.equal(rec.stdout, "K=|P=|T=|HAS_PATH=yes");
  } finally {
    if (prevKey === undefined) delete process.env.MY_API_KEY;
    else process.env.MY_API_KEY = prevKey;
    if (prevPwd === undefined) delete process.env.DB_PASSWORD;
    else process.env.DB_PASSWORD = prevPwd;
    if (prevTok === undefined) delete process.env.AUTH_TOKEN;
    else process.env.AUTH_TOKEN = prevTok;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("terminal enforces timeout and returns 124", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-term-to-"));
  try {
    const rec = await runTerminal({ command: "sleep 10", timeout_sec: 1 }, { cwd: dir });
    assert.equal(rec.ok, false);
    assert.equal(rec.return_code, 124);
    assert.match(rec.stderr ?? "", /timed out/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("terminal reports missing cwd cleanly", async () => {
  const rec = await runTerminal({ command: "echo hi", cwd: "/nonexistent/afm-missing-dir-xyz" }, { cwd: os.tmpdir() });
  assert.equal(rec.ok, false);
  assert.equal(rec.return_code, 1);
  assert.match(rec.stderr ?? "", /does not exist/);
});

test("terminal resolves relative cwd against plan cwd", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afm-term-rel-"));
  const sub = path.join(dir, "sub");
  mkdirSync(sub);
  try {
    const rec = await runTerminal({ command: "pwd", cwd: "sub" }, { cwd: dir });
    assert.equal(rec.ok, true);
    assert.equal(rec.stdout.trim(), sub);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
