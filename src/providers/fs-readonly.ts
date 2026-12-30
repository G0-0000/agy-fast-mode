/**
 * Lightweight read-only filesystem providers for run_plan:
 * - read_text: numbered UTF-8 text slice reading
 * - list_dir: deterministic UTF-16 sorted directory listing (returns text + json string[])
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { MAX_GUARD_BYTES, truncateHeadBytes } from "../receipt.ts";
import type { ExecContext, ToolSpec, UnifiedReceipt } from "../types.ts";

const DEFAULT_READ_LINES = 400;
const DEFAULT_READ_CHARS = 32 * 1024;
const DEFAULT_LIST_ENTRIES = 200;

function resolveTarget(cwd: string, inputPath: string): string {
  return path.isAbsolute(inputPath) ? path.normalize(inputPath) : path.resolve(cwd, inputPath);
}

function failReceipt(message: string): UnifiedReceipt {
  return { ok: false, return_code: 1, stdout: "", stderr: message };
}

function readTextImpl(args: Record<string, unknown>, ctx: ExecContext): UnifiedReceipt {
  const rawPath = String(args.path ?? "");
  if (!rawPath) return failReceipt("path is required");
  const fullPath = resolveTarget(ctx.cwd, rawPath);
  if (!existsSync(fullPath)) return failReceipt(`file not found: ${fullPath}`);

  let st;
  try {
    st = statSync(fullPath);
  } catch (err) {
    return failReceipt(`stat failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (st.isDirectory()) return failReceipt(`path is a directory: ${fullPath}`);
  if (!st.isFile()) return failReceipt(`path is not a regular file: ${fullPath}`);

  let buf: Buffer;
  try {
    buf = readFileSync(fullPath);
  } catch (err) {
    return failReceipt(`read failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Binary sniff in first 4 KiB.
  const probe = buf.subarray(0, Math.min(buf.length, 4096));
  if (probe.includes(0)) return failReceipt(`binary file not supported by read_text: ${fullPath}`);

  const lines = buf.toString("utf8").split(/\r?\n/);
  const totalLines = lines.length;
  const startLine = typeof args.startLine === "number" ? Math.max(1, Math.floor(args.startLine)) : 1;
  const requestedEnd = typeof args.endLine === "number"
    ? Math.floor(args.endLine)
    : startLine + DEFAULT_READ_LINES - 1;
  const endLine = Math.min(totalLines, Math.max(startLine, requestedEnd));
  const maxChars = typeof args.maxChars === "number"
    ? Math.max(128, Math.min(MAX_GUARD_BYTES, Math.floor(args.maxChars)))
    : DEFAULT_READ_CHARS;

  if (startLine > totalLines) {
    return failReceipt(`startLine ${startLine} exceeds file length (${totalLines} lines): ${fullPath}`);
  }

  const out: string[] = [`${fullPath} (lines ${startLine}-${endLine} of ${totalLines})`];
  for (let i = startLine; i <= endLine; i++) {
    out.push(`${i}: ${lines[i - 1]}`);
  }
  let text = out.join("\n");
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n[truncated to ${maxChars} chars]`;
  }
  const capped = truncateHeadBytes(text, MAX_GUARD_BYTES);
  return {
    ok: true,
    return_code: 0,
    stdout: capped.truncated ? `${capped.text}\n[truncated]` : capped.text,
    stderr: null,
  };
}

function listDirImpl(args: Record<string, unknown>, ctx: ExecContext): UnifiedReceipt {
  const rawPath = typeof args.path === "string" && args.path.length > 0 ? args.path : ".";
  const fullPath = resolveTarget(ctx.cwd, rawPath);
  if (!existsSync(fullPath)) return failReceipt(`directory not found: ${fullPath}`);

  let st;
  try {
    st = statSync(fullPath);
  } catch (err) {
    return failReceipt(`stat failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!st.isDirectory()) return failReceipt(`path is not a directory: ${fullPath}`);

  const showHidden = args.showHidden === true;
  const maxEntries = typeof args.maxEntries === "number"
    ? Math.max(1, Math.min(1000, Math.floor(args.maxEntries)))
    : DEFAULT_LIST_ENTRIES;

  let dirents;
  try {
    dirents = readdirSync(fullPath, { withFileTypes: true });
  } catch (err) {
    return failReceipt(`readdir failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const entries = dirents
    .filter((d) => showHidden || !d.name.startsWith("."))
    .map((d) => (d.isDirectory() ? `${d.name}/` : d.name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const clipped = entries.slice(0, maxEntries);
  const more = entries.length > maxEntries ? `\n... (+${entries.length - maxEntries} more)` : "";
  return {
    ok: true,
    return_code: 0,
    stdout: `${clipped.join("\n")}${more}`,
    stderr: null,
    json: clipped,
  };
}

export function createFsReadonlyTools(): ToolSpec[] {
  return [
    {
      name: "read_text",
      description: "Read a UTF-8 text file with line numbers and optional range slicing (plan_only, read-only).",
      expose: "plan_only",
      readOnly: true,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["path"],
        properties: {
          path: { type: "string", minLength: 1, description: "File path (relative to cwd or absolute)" },
          startLine: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 },
          maxChars: { type: "integer", minimum: 128, maximum: MAX_GUARD_BYTES },
        },
      },
      execute: async (args, ctx) => readTextImpl(args, ctx),
    },
    {
      name: "list_dir",
      description: "List directory entries sorted deterministically; returns text and json string[] (plan_only, read-only).",
      expose: "plan_only",
      readOnly: true,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", description: "Directory path (defaults to cwd)" },
          maxEntries: { type: "integer", minimum: 1, maximum: 1000 },
          showHidden: { type: "boolean" },
        },
      },
      execute: async (args, ctx) => listDirImpl(args, ctx),
    },
  ];
}
