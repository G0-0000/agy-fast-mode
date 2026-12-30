/**
 * UnifiedReceipt normalization, dual-view truncation, and spill-on-overflow.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { UnifiedReceipt } from "./types.ts";

/** Full output kept in memory for deterministic guard evaluation. */
export const MAX_GUARD_BYTES = 96 * 1024;
/** Soft ceiling for model-facing output (leaves headroom under AGY 8800 B cap). */
export const MAX_MODEL_BYTES = 8400;
/** Max size of a single spill file on disk. */
const MAX_SPILL_FILE_BYTES = 2 * 1024 * 1024;
/** FIFO cap on retained spill files. */
const MAX_SPILL_FILES = 20;

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Keep the tail within maxBytes so final pass/fail lines remain visible. */
export function truncateTailBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  const slice = buf.subarray(buf.length - maxBytes);
  // Skip potential UTF-8 continuation bytes at slice start.
  let start = 0;
  while (start < slice.length && (slice[start] & 0xc0) === 0x80) start++;
  return { text: `[truncated head]\n${slice.subarray(start).toString("utf8")}`, truncated: true };
}

/** Keep the head within maxBytes. */
export function truncateHeadBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

export function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false };
  const first = trimmed[0];
  if (first !== "{" && first !== "[" && first !== '"') return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

export function normalizeMcpToolResult(res: unknown): UnifiedReceipt {
  const obj = (res && typeof res === "object" ? res : {}) as {
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  const isError = Boolean(obj.isError);
  const parts = Array.isArray(obj.content) ? obj.content : [];
  const text = parts
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("\n");
  const capped = truncateTailBytes(text, MAX_GUARD_BYTES);
  const parsed = tryParseJson(capped.text);
  const receipt: UnifiedReceipt = {
    ok: !isError,
    return_code: isError ? 1 : 0,
    stdout: capped.text,
    stderr: isError && capped.text ? capped.text : null,
  };
  if (parsed.ok) receipt.json = parsed.value;
  return receipt;
}

function rotateSpills(dir: string): void {
  try {
    const entries = readdirSync(dir)
      .filter((name) => name.startsWith("spill-") && name.endsWith(".txt"))
      .map((name) => {
        const full = path.join(dir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { full, mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (entries.length > MAX_SPILL_FILES) {
      const oldest = entries.shift();
      if (oldest) rmSync(oldest.full, { force: true });
    }
  } catch {
    /* ignore cleanup failures */
  }
}

export function spillText(text: string, cacheDir: string, label: string): string | undefined {
  if (process.env.AGY_FAST_MODE_SPILL === "0" || process.env.AGY_FAST_MODE_SPILL === "off") {
    return undefined;
  }
  try {
    const spillDir = path.join(cacheDir, "spills");
    mkdirSync(spillDir, { recursive: true, mode: 0o700 });
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "out";
    const id = randomBytes(6).toString("hex");
    const filePath = path.join(spillDir, `spill-${Date.now()}-${safeLabel}-${id}.txt`);
    const capped = truncateHeadBytes(text, MAX_SPILL_FILE_BYTES).text;
    writeFileSync(filePath, capped, { encoding: "utf8", mode: 0o600 });
    rotateSpills(spillDir);
    return filePath;
  } catch {
    return undefined;
  }
}

export function formatForModel(text: string, cacheDir: string, label: string, maxBytes = MAX_MODEL_BYTES): { text: string; spilledPath?: string } {
  if (utf8Bytes(text) <= maxBytes) return { text };
  const spilledPath = spillText(text, cacheDir, label);
  const footer = spilledPath ? `\nFull output saved: ${spilledPath}` : "\n[output truncated]";
  const budget = Math.max(256, maxBytes - utf8Bytes(footer) - 32);
  const preview = truncateTailBytes(text, budget).text;
  return { text: `${preview}${footer}`, spilledPath };
}
