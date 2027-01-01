/**
 * Tool definitions and protocol translation between MCP schemas and AFT wire payloads.
 * Schema hygiene matches Antigravity host rules:
 * - Single scalar JSON Schema `type` strings (never arrays)
 * - No `toolSummary` in top-level `properties` or `required`
 * - No top-level `additionalProperties: false`
 */
import { isGithubResourcePath, type AftToolCallResult, type EditMode, type PathAccessKind } from "./bridge.ts";

export interface AftClientLike {
  readonly editMode: EditMode;
  assertPathAllowed(targetPath: string, projectRoot: string, access?: PathAccessKind): void;
  callTool(
    projectRoot: string,
    aftCommand: string,
    rawArgs: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<AftToolCallResult>;
  sendCommand?(
    projectRoot: string,
    command: string,
    params?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  formatBashResult?(data: Record<string, unknown>): string;
  isTerminalBashStatus?(status: unknown): boolean;
}

export interface CreateAftToolsOptions {
  revisionReads?: boolean;
  githubRead?: boolean;
}

export interface McpToolDef {
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>, client: AftClientLike, defaultCwd: string) => Promise<{ text: string; isError?: boolean }>;
}

const DEFAULT_TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "killed",
  "timed_out",
  "fate_unknown",
]);

function resolveCwd(args: Record<string, unknown>, defaultCwd: string): string {
  return typeof args.cwd === "string" && args.cwd.trim().length > 0 ? args.cwd.trim() : defaultCwd;
}

function asOptionalInt(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid parameter '${name}': expected positive integer`);
  }
  return value;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function formatAsks(asks: unknown): string {
  if (!Array.isArray(asks) || asks.length === 0) return "";
  return asks
    .map((a) => {
      if (!a || typeof a !== "object" || Array.isArray(a)) return String(a);
      const rec = a as Record<string, unknown>;
      const op = typeof rec.operation === "string" ? rec.operation : "access";
      const target = typeof rec.path === "string" ? rec.path : (typeof rec.grant_id === "string" ? rec.grant_id : "unknown");
      const reason = typeof rec.reason === "string" ? ` (${rec.reason})` : "";
      return `${op}: ${target}${reason}`;
    })
    .join(", ");
}

function formatResult(res: AftToolCallResult, fallbackLabel: string): { text: string; isError?: boolean } {
  const baseText = typeof res.text === "string" && res.text.length > 0
    ? res.text
    : typeof res.output === "string" && res.output.length > 0
      ? res.output
      : typeof res.message === "string" && res.message.length > 0
        ? res.message
        : "";
  if (res.success) {
    return { text: baseText || JSON.stringify(res, null, 2) };
  }
  const code = typeof res.code === "string" && res.code.length > 0 ? res.code : "";
  const asksText = formatAsks(res.asks);
  const parts: string[] = [];
  if (baseText) {
    parts.push(baseText);
    if (code && !baseText.includes(code)) parts.push(`[${code}]`);
  } else {
    parts.push(code ? `${fallbackLabel} failed (${code})` : `${fallbackLabel} failed`);
  }
  if (asksText && !parts[0].includes(asksText)) {
    parts.push(`asks: ${asksText}`);
  }
  return { text: parts.join(" "), isError: true };
}

function fallbackFormatForeground(data: Record<string, unknown>): string {
  const output = typeof data.output_preview === "string" ? data.output_preview : "";
  const outputPath = typeof data.output_path === "string" ? data.output_path : "";
  const truncated = data.output_truncated === true;
  const status = data.status;
  const exit = data.exit_code;
  let rendered = output;
  if (truncated && outputPath) {
    rendered += `\n[output truncated; full output at ${outputPath}]`;
  }
  if (status === "timed_out") {
    rendered += "\n[command timed out]";
    if (typeof data.status_reason === "string" && data.status_reason !== "") {
      rendered += ` ${data.status_reason}`;
    }
  }
  if (typeof exit === "number" && (exit !== 0 || typeof data.remote_result_warning === "string")) {
    rendered += `\n[exit code: ${exit}]`;
  }
  if (typeof data.remote_result_warning === "string") {
    rendered += `\n${data.remote_result_warning}`;
  }
  return rendered;
}

function buildEditTool(editMode: EditMode): McpToolDef {
  if (editMode === "hashline") {
    return {
      name: "edit",
      description:
        "Preferred over built-in edit_file for code edits (same approval cost, plus auto-format, LSP/syntax diagnostics, and undo backup). Apply a tagged hashline patch via AFT. First call aft_read to obtain each file's current [path#TAG] (4-hex tag). Use operations: PUT <addr>: followed by +line body rows (0, N, N.=M, <N, >N, $), CUT <addr> [@name], bare REM, or MV <dest>.",
      readOnly: false,
      inputSchema: {
        type: "object",
        required: ["patch"],
        properties: {
          patch: { type: "string", minLength: 1, description: "Hashline patch with [path#TAG] sections and PUT/CUT/REM/MV operations" },
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        if (typeof args.patch !== "string" || args.patch.trim().length === 0) {
          return { text: "edit: missing required parameter 'patch'", isError: true };
        }
        const preflight = await client.callTool(cwd, "hashline_preflight", { patch: args.patch });
        if (!preflight.success) {
          return formatResult(preflight, "edit (hashline_preflight)");
        }
        const targets = [
          ...asStringArray(preflight.affected_paths),
          ...asStringArray(preflight.mv_destinations),
        ];
        if (targets.some(isGithubResourcePath)) {
          return { text: "edit: GitHub writes are disabled in aft-agy (github.write=false).", isError: true };
        }
        for (const target of targets) {
          client.assertPathAllowed(target, cwd, "write");
        }
        const res = await client.callTool(cwd, "edit", { patch: args.patch });
        return formatResult(res, "edit");
      },
    };
  }

  return {
    name: "edit",
    description:
      "Preferred over built-in edit_file for code edits (auto-format, LSP/syntax diagnostics, and undo backup). Edit part of a file via AFT using exactly one mode: `appendContent`, batch `edits[]` ({ oldString, newString, replaceAll? } or { startLine, endLine, content }), or `symbol` plus `content`.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1, description: "File path to edit" },
        appendContent: { type: "string", description: "Text to append to the end of the file" },
        edits: {
          type: "array",
          description: "Batch atomic edits against the original file",
          items: {
            type: "object",
            properties: {
              oldString: { type: "string" },
              newString: { type: "string" },
              replaceAll: { type: "boolean" },
              startLine: { type: "integer" },
              endLine: { type: "integer" },
              content: { type: "string" },
            },
          },
        },
        symbol: { type: "string", description: "Target symbol name (requires content)" },
        content: { type: "string", description: "Replacement content for symbol" },
        cwd: { type: "string", minLength: 1, description: "Project root directory" },
      },
    },
    execute: async (args, client, defaultCwd) => {
      const cwd = resolveCwd(args, defaultCwd);
      if (typeof args.path !== "string" || args.path.trim().length === 0) {
        return { text: "edit: missing required parameter 'path'", isError: true };
      }
      if (isGithubResourcePath(args.path)) {
        return { text: "edit: GitHub writes are disabled in aft-agy (github.write=false).", isError: true };
      }
      client.assertPathAllowed(args.path, cwd, "write");
      const rawArgs: Record<string, unknown> = { path: args.path };
      for (const key of ["appendContent", "edits", "symbol", "content"]) {
        if (args[key] !== undefined) rawArgs[key] = args[key];
      }
      const res = await client.callTool(cwd, "edit", rawArgs);
      return formatResult(res, "edit");
    },
  };
}

export function createAftTools(editMode: EditMode, options?: CreateAftToolsOptions): McpToolDef[] {
  const revisionReads = options?.revisionReads === true;
  const githubRead = options?.githubRead === true;
  const ghWriteDenied = (toolName: string) => ({
    text: `${toolName}: GitHub writes are disabled in aft-agy (github.write=false).`,
    isError: true,
  });
  const ghReadDenied = (toolName: string) => ({
    text: `${toolName}: GitHub reads are disabled in aft-agy (set AFT_AGY_GITHUB_READ=1 to enable).`,
    isError: true,
  });
  const refProp = revisionReads ? { ref: { type: "string", description: "Optional git revision ref" } } : {};
  const ghReadHint = githubRead
    ? " Supports GitHub issues/PRs via issue://NUMBER, pr://NUMBER, pr://NUMBER/diff, or pr://NUMBER/diff/<path> (and OWNER/REPO/NUMBER forms)."
    : "";
  const ghOutlineHint = githubRead
    ? " Supports GitHub issue/PR discussion outlines via issue://NUMBER or pr://NUMBER (including OWNER/REPO forms)."
    : "";
  const ghZoomHint = githubRead
    ? " Supports GitHub discussion ordinals via issue://NUMBER or pr://NUMBER (including OWNER/REPO forms)."
    : "";

  return [
    {
      name: "read",
      description:
        `Read a file or directory through AFT with line numbers (and [path#TAG] header in hashline mode, required before aft_edit). For 1-2 quick read-only files <=800 lines without editing, prefer built-in read_file (0 cloud review). Supports startLine/endLine or offset/limit.${ghReadHint}`,
      readOnly: true,
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string", minLength: 1, description: "File or directory path" },
          startLine: { type: "integer", minimum: 1, description: "1-based start line" },
          endLine: { type: "integer", minimum: 1, description: "1-based end line (inclusive)" },
          offset: { type: "integer", minimum: 1, description: "Line or entry offset" },
          limit: { type: "integer", minimum: 1, description: "Max lines or entries" },
          ...refProp,
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        if (typeof args.path !== "string" || args.path.trim().length === 0) {
          return { text: "read: missing required parameter 'path'", isError: true };
        }
        let targetPath = args.path;
        if (isGithubResourcePath(targetPath)) {
          if (!githubRead) return ghReadDenied("read");
          targetPath = targetPath.trim();
        } else {
          client.assertPathAllowed(targetPath, cwd, "read");
        }
        const rawArgs: Record<string, unknown> = { filePath: targetPath };
        const startLine = asOptionalInt(args.startLine, "startLine");
        const endLine = asOptionalInt(args.endLine, "endLine");
        const offset = asOptionalInt(args.offset, "offset");
        const limit = asOptionalInt(args.limit, "limit");
        if (startLine !== undefined) rawArgs.startLine = startLine;
        if (endLine !== undefined) rawArgs.endLine = endLine;
        if (offset !== undefined) rawArgs.offset = offset;
        if (limit !== undefined) rawArgs.limit = limit;
        if (revisionReads && typeof args.ref === "string" && args.ref.trim().length > 0) rawArgs.ref = args.ref.trim();
        const res = await client.callTool(cwd, "read", rawArgs);
        return formatResult(res, "read");
      },
    },
    {
      name: "write",
      description:
        "Preferred over built-in write_file for workspace code files (atomic write with undo backup, auto-formatting, and LSP/syntax diagnostics).",
      readOnly: false,
      inputSchema: {
        type: "object",
        required: ["path", "content"],
        properties: {
          path: { type: "string", minLength: 1, description: "Target file path" },
          content: { type: "string", description: "Full file content" },
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        if (typeof args.path !== "string" || args.path.trim().length === 0) {
          return { text: "write: missing required parameter 'path'", isError: true };
        }
        if (typeof args.content !== "string") {
          return { text: "write: missing required string parameter 'content'", isError: true };
        }
        if (isGithubResourcePath(args.path)) {
          return { text: "write: GitHub writes are disabled in aft-agy (github.write=false).", isError: true };
        }
        client.assertPathAllowed(args.path, cwd, "write");
        const res = await client.callTool(cwd, "write", { filePath: args.path, content: args.content });
        return formatResult(res, "write");
      },
    },
    buildEditTool(editMode),
    {
      name: "grep",
      description: "Search file contents using AFT's trigram-indexed grep (with ripgrep fallback outside project root).",
      readOnly: true,
      inputSchema: {
        type: "object",
        required: ["pattern"],
        properties: {
          pattern: { type: "string", minLength: 1, description: "Search pattern (regex or literal)" },
          path: { type: "string", description: "Optional file or directory scope" },
          include: { type: "string", description: "Optional glob filter (e.g. '*.ts,*.tsx')" },
          case_sensitive: { type: "boolean", description: "Case-sensitive match" },
          offset: { type: "integer", minimum: 1, description: "Result offset" },
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        if (typeof args.pattern !== "string" || args.pattern.length === 0) {
          return { text: "grep: missing required parameter 'pattern'", isError: true };
        }
        const rawArgs: Record<string, unknown> = { pattern: args.pattern };
        if (typeof args.path === "string" && args.path.trim().length > 0) {
          client.assertPathAllowed(args.path, cwd, "read");
          rawArgs.path = [args.path.trim()];
        }
        if (typeof args.include === "string" && args.include.trim().length > 0) {
          rawArgs.include = args.include.trim();
        }
        if (typeof args.case_sensitive === "boolean") rawArgs.case_sensitive = args.case_sensitive;
        const offset = asOptionalInt(args.offset, "offset");
        if (offset !== undefined) rawArgs.offset = offset;
        const res = await client.callTool(cwd, "grep", rawArgs);
        return formatResult(res, "grep");
      },
    },
    {
      name: "aft_outline",
      description: `Return structural code outline for a file or directory via AFT tree-sitter analysis.${ghOutlineHint}`,
      readOnly: true,
      inputSchema: {
        type: "object",
        required: ["target"],
        properties: {
          target: { type: "string", minLength: 1, description: "File or directory path" },
          files: { type: "boolean", description: "List files mode for directories" },
          includeTests: { type: "boolean", description: "Include test files" },
          ...refProp,
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        if (typeof args.target !== "string" || args.target.trim().length === 0) {
          return { text: "aft_outline: missing required parameter 'target'", isError: true };
        }
        let target = args.target;
        if (isGithubResourcePath(target)) {
          if (!githubRead) return ghReadDenied("aft_outline");
          target = target.trim();
        } else {
          client.assertPathAllowed(target, cwd, "read");
        }
        const rawArgs: Record<string, unknown> = { target };
        if (typeof args.files === "boolean") rawArgs.files = args.files;
        if (typeof args.includeTests === "boolean") rawArgs.includeTests = args.includeTests;
        if (revisionReads && typeof args.ref === "string" && args.ref.trim().length > 0) rawArgs.ref = args.ref.trim();
        const res = await client.callTool(cwd, "outline", rawArgs);
        return formatResult(res, "aft_outline");
      },
    },
    {
      name: "aft_zoom",
      description: `Inspect specific symbols in one or more files in a single batch call, optionally with call-graph annotations.${ghZoomHint}`,
      readOnly: true,
      inputSchema: {
        type: "object",
        required: ["batch"],
        properties: {
          batch: {
            type: "array",
            minItems: 1,
            description: "List of { target, symbols } entries to inspect",
            items: {
              type: "object",
              required: ["target", "symbols"],
              properties: {
                target: { type: "string", minLength: 1 },
                symbols: { type: "array", items: { type: "string" } },
              },
            },
          },
          contextLines: { type: "integer", minimum: 1, description: "Extra context lines" },
          callgraph: { type: "boolean", description: "Attach caller/callee annotations" },
          ...refProp,
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        if (!Array.isArray(args.batch) || args.batch.length === 0) {
          return { text: "aft_zoom: 'batch' must be a non-empty array of { target, symbols }", isError: true };
        }
        const normalizedBatch: unknown[] = [];
        for (const entry of args.batch) {
          const rec = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
          const target = rec?.target;
          if (typeof target === "string" && target.trim().length > 0) {
            if (isGithubResourcePath(target)) {
              if (!githubRead) return ghReadDenied("aft_zoom");
              normalizedBatch.push({ ...rec, target: target.trim() });
              continue;
            }
            client.assertPathAllowed(target, cwd, "read");
          }
          normalizedBatch.push(entry);
        }
        const rawArgs: Record<string, unknown> = { batch: normalizedBatch };
        const contextLines = asOptionalInt(args.contextLines, "contextLines");
        if (contextLines !== undefined) rawArgs.contextLines = contextLines;
        if (typeof args.callgraph === "boolean") rawArgs.callgraph = args.callgraph;
        if (revisionReads && typeof args.ref === "string" && args.ref.trim().length > 0) rawArgs.ref = args.ref.trim();
        const res = await client.callTool(cwd, "zoom", rawArgs);
        return formatResult(res, "aft_zoom");
      },
    },
    {
      name: "aft_search",
      description: "Semantic and hybrid code search using AFT's configured embedding and rerank backends.",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Natural-language search query" },
          pattern: { type: "string", description: "Optional literal/regex filter pattern" },
          path: { type: "string", description: "Optional scope directory" },
          topK: { type: "integer", minimum: 1, description: "Max results" },
          offset: { type: "integer", minimum: 1, description: "Result offset" },
          includeTests: { type: "boolean", description: "Include test files" },
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        const query = typeof args.query === "string" && args.query.trim().length > 0 ? args.query.trim() : undefined;
        const pattern = typeof args.pattern === "string" && args.pattern.trim().length > 0 ? args.pattern.trim() : undefined;
        if (!query && !pattern) {
          return { text: "aft_search: provide at least one of 'query' or 'pattern'", isError: true };
        }
        const rawArgs: Record<string, unknown> = {};
        if (query) rawArgs.query = query;
        if (pattern) rawArgs.pattern = pattern;
        if (typeof args.path === "string" && args.path.trim().length > 0) {
          client.assertPathAllowed(args.path, cwd, "read");
          rawArgs.path = args.path.trim();
        }
        const topK = asOptionalInt(args.topK, "topK");
        const offset = asOptionalInt(args.offset, "offset");
        if (topK !== undefined) rawArgs.topK = topK;
        if (offset !== undefined) rawArgs.offset = offset;
        if (typeof args.includeTests === "boolean") rawArgs.includeTests = args.includeTests;
        const res = await client.callTool(cwd, "search", rawArgs);
        return formatResult(res, "aft_search");
      },
    },
    {
      name: "aft_callgraph",
      description: "Call-graph analysis: callers, call_tree, impact, trace_to, trace_to_symbol, trace_data.",
      readOnly: true,
      inputSchema: {
        type: "object",
        required: ["op", "path", "symbol"],
        properties: {
          op: { type: "string", enum: ["callers", "call_tree", "impact", "trace_to", "trace_to_symbol", "trace_data"] },
          path: { type: "string", minLength: 1, description: "Source file containing symbol" },
          symbol: { type: "string", minLength: 1, description: "Symbol name" },
          depth: { type: "integer", minimum: 1, description: "Traversal depth" },
          expression: { type: "string", description: "Expression for trace_data" },
          toSymbol: { type: "string", description: "Target symbol for trace_to_symbol" },
          toPath: { type: "string", description: "Target file for trace_to or trace_to_symbol" },
          includeTests: { type: "boolean", description: "Include test files" },
          includeUnresolved: { type: "boolean", description: "Include unresolved references" },
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        if (typeof args.op !== "string" || typeof args.path !== "string" || typeof args.symbol !== "string") {
          return { text: "aft_callgraph: 'op', 'path', and 'symbol' are required", isError: true };
        }
        client.assertPathAllowed(args.path, cwd, "read");
        if (typeof args.toPath === "string" && args.toPath.trim().length > 0) {
          client.assertPathAllowed(args.toPath, cwd, "read");
        }
        const rawArgs: Record<string, unknown> = {
          op: args.op,
          filePath: args.path,
          symbol: args.symbol,
        };
        const depth = asOptionalInt(args.depth, "depth");
        if (depth !== undefined) rawArgs.depth = depth;
        if (typeof args.expression === "string" && args.expression.length > 0) rawArgs.expression = args.expression;
        if (typeof args.toSymbol === "string" && args.toSymbol.length > 0) rawArgs.toSymbol = args.toSymbol;
        if (typeof args.toPath === "string" && args.toPath.length > 0) rawArgs.toFile = args.toPath;
        if (typeof args.includeTests === "boolean") rawArgs.includeTests = args.includeTests;
        if (typeof args.includeUnresolved === "boolean") rawArgs.includeUnresolved = args.includeUnresolved;
        const res = await client.callTool(cwd, "callgraph", rawArgs);
        return formatResult(res, "aft_callgraph");
      },
    },
    {
      name: "ast_grep_search",
      description: "AST-aware code pattern search ($VAR matches one AST node, $$$ matches multiple).",
      readOnly: true,
      inputSchema: {
        type: "object",
        required: ["pattern", "lang"],
        properties: {
          pattern: { type: "string", minLength: 1, description: "AST pattern fragment" },
          lang: { type: "string", minLength: 1, description: "Language (e.g. typescript, javascript, python, rust, go)" },
          paths: { type: "array", items: { type: "string" }, description: "Optional file/directory paths" },
          globs: { type: "array", items: { type: "string" }, description: "Optional glob filters" },
          contextLines: { type: "integer", minimum: 1, description: "Context lines around matches" },
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        if (typeof args.pattern !== "string" || typeof args.lang !== "string") {
          return { text: "ast_grep_search: 'pattern' and 'lang' are required", isError: true };
        }
        const paths = asStringArray(args.paths);
        for (const p of paths) client.assertPathAllowed(p, cwd, "read");
        const globs = asStringArray(args.globs);
        const rawArgs: Record<string, unknown> = { pattern: args.pattern, lang: args.lang };
        if (paths.length > 0) rawArgs.paths = paths;
        if (globs.length > 0) rawArgs.globs = globs;
        const contextLines = asOptionalInt(args.contextLines, "contextLines");
        if (contextLines !== undefined) rawArgs.contextLines = contextLines;
        const res = await client.callTool(cwd, "ast_search", rawArgs);
        return formatResult(res, "ast_grep_search");
      },
    },
    {
      name: "ast_grep_replace",
      description: "AST-aware code rewrite across files. Pass dryRun: true to preview before applying.",
      readOnly: false,
      inputSchema: {
        type: "object",
        required: ["pattern", "rewrite", "lang"],
        properties: {
          pattern: { type: "string", minLength: 1, description: "AST pattern fragment" },
          rewrite: { type: "string", description: "Replacement fragment using captured meta-variables" },
          lang: { type: "string", minLength: 1, description: "Language" },
          paths: { type: "array", items: { type: "string" }, description: "Optional file/directory paths" },
          globs: { type: "array", items: { type: "string" }, description: "Optional glob filters" },
          dryRun: { type: "boolean", description: "Preview without writing files" },
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        if (typeof args.pattern !== "string" || typeof args.rewrite !== "string" || typeof args.lang !== "string") {
          return { text: "ast_grep_replace: 'pattern', 'rewrite', and 'lang' are required", isError: true };
        }
        const paths = asStringArray(args.paths);
        if (paths.some(isGithubResourcePath)) return ghWriteDenied("ast_grep_replace");
        const access: PathAccessKind = args.dryRun === true ? "read" : "write";
        for (const p of paths) client.assertPathAllowed(p, cwd, access);
        const globs = asStringArray(args.globs);
        const rawArgs: Record<string, unknown> = {
          pattern: args.pattern,
          rewrite: args.rewrite,
          lang: args.lang,
          dryRun: args.dryRun === true,
        };
        if (paths.length > 0) rawArgs.paths = paths;
        if (globs.length > 0) rawArgs.globs = globs;
        const res = await client.callTool(cwd, "ast_replace", rawArgs);
        return formatResult(res, "ast_grep_replace");
      },
    },
    {
      name: "aft_conflicts",
      description: "Inspect git merge conflicts across the repository in a single call.",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Optional repository path" },
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        const rawArgs: Record<string, unknown> = {};
        if (typeof args.path === "string" && args.path.trim().length > 0) {
          client.assertPathAllowed(args.path, cwd, "read");
          rawArgs.path = args.path.trim();
        }
        const res = await client.callTool(cwd, "conflicts", rawArgs);
        return formatResult(res, "aft_conflicts");
      },
    },
    {
      name: "aft_safety",
      description: "Per-file undo, history, named checkpoints, restore, list, and purge via AFT.",
      readOnly: false,
      inputSchema: {
        type: "object",
        required: ["op"],
        properties: {
          op: { type: "string", enum: ["undo", "history", "checkpoint", "restore", "list", "purge"] },
          path: { type: "string", description: "Target file or directory path" },
          name: { type: "string", description: "Checkpoint name (required for checkpoint/restore)" },
          files: { type: "array", items: { type: "string" }, description: "Optional file list for checkpoint/restore" },
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        if (typeof args.op !== "string") {
          return { text: "aft_safety: 'op' is required", isError: true };
        }
        const op = args.op;
        const filePath = typeof args.path === "string" && args.path.trim().length > 0 ? args.path.trim() : undefined;
        const name = typeof args.name === "string" && args.name.trim().length > 0 ? args.name.trim() : undefined;
        const files = asStringArray(args.files);

        if ((op === "history" || op === "purge") && !filePath) {
          return { text: `aft_safety: op='${op}' requires 'path'`, isError: true };
        }
        if ((op === "checkpoint" || op === "restore") && !name) {
          return { text: `aft_safety: op='${op}' requires 'name'`, isError: true };
        }
        if (op === "undo" && files.length > 0) {
          return { text: "aft_safety: op='undo' does not accept 'files'", isError: true };
        }

        if ((filePath && isGithubResourcePath(filePath)) || files.some(isGithubResourcePath)) {
          return ghWriteDenied("aft_safety");
        }
        const access: PathAccessKind = op === "history" || op === "checkpoint" ? "read" : "write";
        if (filePath) client.assertPathAllowed(filePath, cwd, access);
        for (const f of files) client.assertPathAllowed(f, cwd, access);

        if (client.sendCommand) {
          if (op === "undo") {
            const preview = await client.sendCommand(cwd, "undo_preview", filePath ? { file: filePath } : {});
            if (preview.success === false && (preview.code === "permission_denied" || preview.code === "permission_required")) {
              return formatResult(preview as AftToolCallResult, "aft_safety (undo_preview)");
            }
            const previewPaths = asStringArray(preview.paths);
            if (previewPaths.some(isGithubResourcePath)) return ghWriteDenied("aft_safety");
            for (const p of previewPaths) {
              client.assertPathAllowed(p, cwd, "write");
            }
          } else if (op === "restore" && name) {
            const previewReq: Record<string, unknown> = { name };
            if (filePath) previewReq.file = filePath;
            if (files.length > 0) previewReq.files = files;
            const preview = await client.sendCommand(cwd, "checkpoint_paths", previewReq);
            if (preview.success === false && (preview.code === "permission_denied" || preview.code === "permission_required")) {
              return formatResult(preview as AftToolCallResult, "aft_safety (checkpoint_paths)");
            }
            const previewPaths = asStringArray(preview.paths);
            if (previewPaths.some(isGithubResourcePath)) return ghWriteDenied("aft_safety");
            for (const p of previewPaths) {
              client.assertPathAllowed(p, cwd, "write");
            }
          } else if (op === "purge" && filePath) {
            const preview = await client.sendCommand(cwd, "safety_purge_paths", { file: filePath });
            if (preview.success === false && (preview.code === "permission_denied" || preview.code === "permission_required")) {
              return formatResult(preview as AftToolCallResult, "aft_safety (safety_purge_paths)");
            }
            const previewPaths = asStringArray(preview.paths);
            if (previewPaths.some(isGithubResourcePath)) return ghWriteDenied("aft_safety");
            for (const p of previewPaths) {
              client.assertPathAllowed(p, cwd, "write");
            }
          }
        }

        const rawArgs: Record<string, unknown> = { op };
        if (filePath) rawArgs.filePath = filePath;
        if (name) rawArgs.name = name;
        if (files.length > 0) rawArgs.files = files;
        const res = await client.callTool(cwd, "safety", rawArgs);
        return formatResult(res, "aft_safety");
      },
    },
    {
      name: "aft_delete",
      description: "Delete one or more files (or directories with recursive: true) with AFT undo backup.",
      readOnly: false,
      inputSchema: {
        type: "object",
        required: ["files"],
        properties: {
          files: { type: "array", minItems: 1, items: { type: "string" }, description: "Paths to delete" },
          recursive: { type: "boolean", description: "Allow recursive directory deletion" },
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        const files = asStringArray(args.files);
        if (files.length === 0) {
          return { text: "aft_delete: 'files' must be a non-empty array of paths", isError: true };
        }
        if (files.some(isGithubResourcePath)) return ghWriteDenied("aft_delete");
        for (const f of files) client.assertPathAllowed(f, cwd, "write");
        const rawArgs: Record<string, unknown> = { files };
        if (typeof args.recursive === "boolean") rawArgs.recursive = args.recursive;
        const res = await client.callTool(cwd, "delete", rawArgs);
        return formatResult(res, "aft_delete");
      },
    },
    {
      name: "aft_move",
      description: "Move or rename a file with AFT undo backup and automatic parent directory creation.",
      readOnly: false,
      inputSchema: {
        type: "object",
        required: ["path", "destination"],
        properties: {
          path: { type: "string", minLength: 1, description: "Source path" },
          destination: { type: "string", minLength: 1, description: "Destination path" },
          cwd: { type: "string", minLength: 1, description: "Project root directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        if (typeof args.path !== "string" || typeof args.destination !== "string") {
          return { text: "aft_move: 'path' and 'destination' are required", isError: true };
        }
        if (isGithubResourcePath(args.path) || isGithubResourcePath(args.destination)) {
          return ghWriteDenied("aft_move");
        }
        client.assertPathAllowed(args.path, cwd, "write");
        client.assertPathAllowed(args.destination, cwd, "write");
        const res = await client.callTool(cwd, "move", { filePath: args.path, destination: args.destination });
        return formatResult(res, "aft_move");
      },
    },
    {
      name: "bash",
      description:
        "Execute a foreground command through AFT (no hook-based background push notifications in MCP mode). Note: outside_project path checks do not sandbox shell commands.",
      readOnly: false,
      inputSchema: {
        type: "object",
        required: ["command"],
        properties: {
          command: { type: "string", minLength: 1, description: "Shell command to execute" },
          timeout: { type: "integer", minimum: 1, description: "Hard kill timeout in milliseconds (default: 60000)" },
          cwd: { type: "string", minLength: 1, description: "Working directory" },
        },
      },
      execute: async (args, client, defaultCwd) => {
        const cwd = resolveCwd(args, defaultCwd);
        if (typeof args.command !== "string" || args.command.trim().length === 0) {
          return { text: "bash: missing required parameter 'command'", isError: true };
        }
        const timeoutMs = asOptionalInt(args.timeout, "timeout") ?? 60_000;
        const deadlineMs = performance.now() + timeoutMs;
        const transportTimeoutMs = timeoutMs + 30_000;
        const sendBash = (
          cmd: string,
          params: Record<string, unknown>,
          opts?: Record<string, unknown>,
        ): Promise<Record<string, unknown>> =>
          client.sendCommand
            ? client.sendCommand(cwd, cmd, params, opts)
            : client.callTool(cwd, cmd, params, opts);

        let res = await sendBash(
          "bash",
          {
            command: args.command,
            timeout: timeoutMs,
            background: false,
            notify_on_completion: false,
            compressed: true,
            pty: false,
            foreground_orchestrate: true,
            block_to_completion: true,
            wait: true,
            structured_output: true,
          },
          { timeoutMs: transportTimeoutMs, transportTimeoutMs, keepBridgeOnTimeout: true },
        );
        if (res.success === false) {
          return formatResult(res as AftToolCallResult, "bash");
        }

        const isTerminal = (status: unknown): boolean =>
          client.isTerminalBashStatus
            ? client.isTerminalBashStatus(status)
            : typeof status === "string" && DEFAULT_TERMINAL_STATUSES.has(status);

        let delayMs = 25;
        while (
          typeof res.task_id === "string" &&
          res.task_id.length > 0 &&
          typeof res.status === "string" &&
          !isTerminal(res.status)
        ) {
          const taskId = res.task_id;
          if (performance.now() >= deadlineMs) {
            await sendBash(
              "bash_kill",
              { task_id: taskId },
              { timeoutMs: 15_000, transportTimeoutMs: 15_000, keepBridgeOnTimeout: true },
            ).catch(() => {});
            return { text: `bash timed out after ${timeoutMs}ms (killed task ${taskId})`, isError: true };
          }
          await new Promise((r) => setTimeout(r, delayMs));
          delayMs = Math.min(200, Math.round(delayMs * 1.5));
          res = await sendBash(
            "bash_status",
            { task_id: taskId, structured_output: true },
            { timeoutMs: 15_000, transportTimeoutMs: 15_000, keepBridgeOnTimeout: true },
          );
          if (res.success === false) {
            return formatResult(res as AftToolCallResult, "bash_status");
          }
        }

        const hasBashFields = typeof res.output_preview === "string" || typeof res.status === "string";
        const rendered = hasBashFields
          ? (client.formatBashResult ? client.formatBashResult(res) : fallbackFormatForeground(res))
          : "";
        const fallback = formatResult({ success: res.success !== false, ...res } as AftToolCallResult, "bash");
        const text = rendered.length > 0 ? rendered : fallback.text;
        const status = typeof res.status === "string" ? res.status : undefined;
        const exitCode = typeof res.exit_code === "number" ? res.exit_code : undefined;
        const isErr =
          res.success === false ||
          (status !== undefined && status !== "completed") ||
          (exitCode !== undefined && exitCode !== 0);
        return isErr ? { text, isError: true } : { text };
      },
    },
  ];
}
