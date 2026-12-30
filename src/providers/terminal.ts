/**
 * Closed-receipt terminal provider for run_plan.
 * Ported from jlon/pi-harnessmm src/terminal.ts:
 * - Separate stdout and stderr pipes (never merged)
 * - Secret environment variable scrubbing
 * - Process-group killTree on timeout / abort / shutdown
 * - Tail-preserving 96 KiB cap for guard evaluation
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { MAX_GUARD_BYTES, truncateTailBytes, tryParseJson } from "../receipt.ts";
import type { ExecContext, ToolSpec, UnifiedReceipt } from "../types.ts";

export const DEFAULT_TIMEOUT_SEC = 60;
export const MAX_TIMEOUT_SEC = 180;

const SECRET_ENV_NAME = /(?:key|password|secret|token|credential|passwd)/i;
const activePids = new Set<number>();

export function scrubbedEnvironment(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !SECRET_ENV_NAME.test(key)) {
      clean[key] = value;
    }
  }
  return clean;
}

function killTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref?.();
      killer.on("error", () => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already exited */
        }
      });
      return;
    } catch {
      /* fall through to direct kill */
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      /* fall through to direct kill */
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already exited */
  }
}

export function killAllActiveTerminals(): void {
  for (const pid of activePids) {
    killTree(pid);
  }
  activePids.clear();
}

export interface TerminalRequest {
  command: string;
  cwd?: string;
  timeout_sec?: number;
}

export async function runTerminal(
  request: TerminalRequest,
  options: { cwd: string; signal?: AbortSignal; shell?: string },
): Promise<UnifiedReceipt> {
  const cwd = request.cwd ? path.resolve(options.cwd, request.cwd) : options.cwd;
  if (!existsSync(cwd)) {
    return {
      ok: false,
      return_code: 1,
      stdout: "",
      stderr: `working directory does not exist: ${cwd}`,
    };
  }

  const rawTimeout = request.timeout_sec ?? DEFAULT_TIMEOUT_SEC;
  const timeoutSec = Math.max(1, Math.min(MAX_TIMEOUT_SEC, rawTimeout));
  const shell = options.shell ?? (process.platform === "win32" ? "cmd.exe" : "/bin/bash");
  const shellArgs = process.platform === "win32" ? ["/c", request.command] : ["-c", request.command];

  const child = spawn(shell, shellArgs, {
    cwd,
    env: scrubbedEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  if (child.pid !== undefined) activePids.add(child.pid);

  // Rolling tail buffer keeps slightly above MAX_GUARD_BYTES so trailing lines (e.g. PASS) survive.
  const keepLimit = MAX_GUARD_BYTES * 2;
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  let outLen = 0;
  let errLen = 0;
  let outTruncated = false;
  let errTruncated = false;

  const pushRolling = (chunks: Buffer[], chunk: Buffer, curLen: number): { len: number; truncated: boolean } => {
    chunks.push(chunk);
    let nextLen = curLen + chunk.length;
    let truncated = false;
    while (nextLen > keepLimit && chunks.length > 1) {
      const dropped = chunks.shift();
      if (dropped) nextLen -= dropped.length;
      truncated = true;
    }
    return { len: nextLen, truncated };
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    const r = pushRolling(outChunks, chunk, outLen);
    outLen = r.len;
    if (r.truncated) outTruncated = true;
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const r = pushRolling(errChunks, chunk, errLen);
    errLen = r.len;
    if (r.truncated) errTruncated = true;
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid !== undefined) killTree(child.pid);
  }, timeoutSec * 1000);
  timer.unref?.();

  const onAbort = () => {
    if (child.pid !== undefined) killTree(child.pid);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const exitCode = await new Promise<number>((resolve) => {
    let settled = false;
    let exitFallback: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (exitFallback) clearTimeout(exitFallback);
      resolve(code);
    };
    child.on("error", (err) => {
      errChunks.push(Buffer.from(String(err), "utf8"));
      finish(127);
    });
    child.on("close", (code) => {
      finish(code ?? (timedOut ? 124 : 1));
    });
    child.on("exit", (code) => {
      if (timedOut || options.signal?.aborted) {
        exitFallback = setTimeout(() => finish(code ?? (timedOut ? 124 : 1)), 200);
        exitFallback.unref?.();
      }
    });
  });

  clearTimeout(timer);
  options.signal?.removeEventListener("abort", onAbort);
  if (child.pid !== undefined) activePids.delete(child.pid);

  const rawOut = Buffer.concat(outChunks).toString("utf8");
  const rawErr = Buffer.concat(errChunks).toString("utf8");
  const outCapped = truncateTailBytes(rawOut, MAX_GUARD_BYTES);
  const errCapped = truncateTailBytes(rawErr, MAX_GUARD_BYTES);

  const stdout = outTruncated && !outCapped.truncated ? `[truncated head]\n${outCapped.text}` : outCapped.text;
  const stderrBody = errTruncated && !errCapped.truncated ? `[truncated head]\n${errCapped.text}` : errCapped.text;
  const rc = timedOut ? 124 : exitCode;
  const parsed = tryParseJson(stdout);

  const receipt: UnifiedReceipt = {
    ok: rc === 0,
    return_code: rc,
    stdout,
    stderr: stderrBody.length > 0 ? stderrBody : null,
  };
  if (timedOut) {
    receipt.stderr = receipt.stderr ? `${receipt.stderr}\n[timed out after ${timeoutSec}s]` : `[timed out after ${timeoutSec}s]`;
  }
  if (parsed.ok) receipt.json = parsed.value;
  return receipt;
}

export function createTerminalTool(): ToolSpec {
  return {
    name: "terminal",
    description: "Execute a shell command with separate stdout/stderr, secret env scrubbing, and hard timeout (plan_only).",
    expose: "plan_only",
    readOnly: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: { type: "string", minLength: 1, description: "Shell command to execute" },
        cwd: { type: "string", minLength: 1, description: "Working directory (defaults to plan cwd)" },
        timeout_sec: { type: "integer", minimum: 1, maximum: MAX_TIMEOUT_SEC, description: "Timeout in seconds (default 60, max 180)" },
      },
    },
    execute: async (args: Record<string, unknown>, ctx: ExecContext) => {
      return runTerminal(
        {
          command: String(args.command),
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          timeout_sec: typeof args.timeout_sec === "number" ? args.timeout_sec : undefined,
        },
        { cwd: ctx.cwd, signal: ctx.signal },
      );
    },
  };
}
