/**
 * Minimal lazy persistent NDJSON stdio MCP client.
 * - Deduplicates concurrent connect() calls
 * - Answers server-initiated roots/list requests with { roots: [] }
 * - Rejects pending calls on unexpected exit and auto-reconnects on next call
 * - Cleanly shuts down child process on close()
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";

export interface StdioMcpClientOptions {
  name: string;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  inheritEnv?: boolean;
  cwd?: string;
  callTimeoutMs?: number;
}

const SAFE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "NO_PROXY",
  "no_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "NODE_ENV",
  "GEMINI_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "SystemRoot",
  "ComSpec",
  "APPDATA",
  "LOCALAPPDATA",
]);

/** Build a non-secret baseline environment merged with explicit provider env overrides. */
export function buildSafeChildEnv(
  extra?: NodeJS.ProcessEnv,
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = parentEnv[key];
    if (val !== undefined) clean[key] = val;
  }
  if (extra) {
    for (const [key, val] of Object.entries(extra)) {
      if (val !== undefined) clean[key] = val;
    }
  }
  return clean;
}

export interface RemoteToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_CALL_TIMEOUT_MS = 150_000;

export class StdioMcpClient {
  private readonly options: StdioMcpClientOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private connectPromise: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private closed = false;
  private stderrTail = "";

  constructor(options: StdioMcpClientOptions) {
    this.options = options;
  }

  private rejectAll(err: Error): void {
    for (const [, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    const msg = parsed as Record<string, unknown>;

    // Server-initiated request (e.g. roots/list)
    if (typeof msg.method === "string" && msg.id !== undefined) {
      if (msg.method === "roots/list") {
        this.write({ jsonrpc: "2.0", id: msg.id, result: { roots: [] } });
      } else {
        this.write({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not supported by facade client: ${msg.method}` },
        });
      }
      return;
    }

    if (typeof msg.id === "number") {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { code?: number; message?: string };
        entry.reject(new Error(`${this.options.name} RPC error ${errObj.code ?? ""}: ${errObj.message ?? JSON.stringify(msg.error)}`));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  private write(payload: Record<string, unknown>): void {
    if (!this.child || this.child.stdin.destroyed) {
      throw new Error(`${this.options.name} MCP child stdin is closed`);
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRequest(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    const id = this.nextId++;
    const limit = timeoutMs ?? this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.options.name} request '${method}' timed out after ${limit}ms`));
      }, limit);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error(`${this.options.name} client is closed`);
    if (this.child && !this.child.killed && this.child.exitCode === null) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = (async () => {
      this.stderrTail = "";
      const child = spawn(this.options.command, this.options.args, {
        cwd: this.options.cwd,
        env: this.options.inheritEnv
          ? { ...process.env, ...(this.options.env ?? {}) }
          : buildSafeChildEnv(this.options.env),
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.child = child;

      child.stderr.on("data", (chunk: Buffer) => {
        const next = this.stderrTail + chunk.toString("utf8");
        this.stderrTail = next.length > 2048 ? next.slice(-2048) : next;
      });
      child.stderr.on("error", () => {});

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl = rl;
      rl.on("line", (line) => this.handleLine(line));

      const cleanupChild = (reason: string) => {
        if (this.child !== child) return;
        this.child = null;
        this.rl?.close();
        this.rl = null;
        const suffix = this.stderrTail.trim() ? ` | stderr: ${this.stderrTail.trim()}` : "";
        this.rejectAll(new Error(`${this.options.name} exited (${reason})${suffix}`));
      };

      child.stdin.on("error", (err) => cleanupChild(`stdin error: ${err.message}`));
      child.stdout.on("error", (err) => cleanupChild(`stdout error: ${err.message}`));
      child.on("error", (err) => cleanupChild(`spawn error: ${err.message}`));
      child.on("exit", (code, signal) => cleanupChild(`code=${code ?? "null"} signal=${signal ?? "null"}`));

      try {
        await this.sendRequest(
          "initialize",
          {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "agy-fast-mode", version: "0.1.0" },
          },
          20_000,
        );
        this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
      } catch (err) {
        await this.killChild(child);
        throw err;
      }
    })();

    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  async listTools(): Promise<RemoteToolDef[]> {
    await this.connect();
    const res = (await this.sendRequest("tools/list", {}, 20_000)) as { tools?: RemoteToolDef[] } | undefined;
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    await this.connect();
    return this.sendRequest("tools/call", { name, arguments: args }, timeoutMs);
  }

  private async killChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (!child.stdin.destroyed) child.stdin.end();
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve();
      };
      child.once("exit", done);
      const termTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }, 300);
      termTimer.unref?.();
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        resolve();
      }, 900);
      killTimer.unref?.();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.rejectAll(new Error(`${this.options.name} client closed`));
    const child = this.child;
    this.child = null;
    this.rl?.close();
    this.rl = null;
    if (child) await this.killChild(child);
  }
}
