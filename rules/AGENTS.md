# agy-fast-mode Tool Routing Rules

Built-in `read_file` is locally allowlisted (0 cloud review, 46 KB / 800 lines); MCP tools, `edit_file`, `write_file`, and shell commands trigger serial cloud review. Use `mcp_agy-fast-mode_fast_*` as the single fast-tool namespace (pure AFT + `run_plan` mode).

| Task | Tool |
| :--- | :--- |
| `1–2` quick read-only files `<=800` lines or known ranges (when not editing via hashline) | Parallel built-in `read_file` (`StartLine`/`EndLine` for ranges) |
| Semantic or hybrid code search | `aft_search` |
| Call graph / callers / impact / data trace | `aft_callgraph` |
| Unknown large file or directory structure | `aft_outline` (`files: true` for listing) |
| Batch symbol inspection (optionally with callgraph annotations) | `aft_zoom` |
| Hashline editing (auto-format, LSP/syntax diagnostics, undo backup) | `aft_read` (get `[path#TAG]`) -> `aft_edit` |
| Extra AFT tools (Lazy MCP via `call_mcp_tool` or inside `run_plan`) | `aft_grep`, `ast_grep_search`, `ast_grep_replace`, `aft_write`, `aft_safety`, `aft_delete`, `aft_move`, `aft_conflicts` |
| `>=2` **dependent** sequential steps (`aft_edit -> terminal(build) -> terminal(test)`, `aft_outline -> aft_zoom`, conditional branches) | **`run_plan`** (single MCP call with closed-set guards) |

## Call Hygiene (Strict)

1. **Top-level fields only**: Never wrap arguments inside `{"input": {...}}`. Pass fields directly (`toolSummary` is injected by Antigravity automatically).
   - `aft_edit` (hashline): `{"cwd":"/abs","patch":"[path#TAG]\nPUT 2:\n+  return a + b;"}`
   - `run_plan`: `{"cwd":"/abs","steps":[{"id":"s1","tool":"terminal","args":{"command":"npm run build"}},{"id":"s2","tool":"terminal","args":{"command":"npm test"},"guard":{"return_code":0}}]}`
2. **`run_plan` internal step tools**: `terminal`, `read_text`, `list_dir`, optional `jev_classify` (when `AGY_FAST_JEV_URL` is configured), plus all configured provider tools (`aft_*`, `ast_grep_*`). Omit `after` to chain after the previous step; omit `guard` for default `{ok:true}`. Guards are literal data (`ok`, `return_code`, `stdout_contains`, `stdout_not_contains`, `stdout_equals`, `stderr_empty`, `json_equals`) — no `{{...}}` templates. For `jev_classify`, use only `bool`/`choice` with `fromStep` (or `state`) for closed-set routing on `guard.json_equals` (`path: ["verdict"]`); values in the gray band (default `0.25–0.75`) fail closed as `"uncertain"`. Never use `jev_classify` to judge whether a task is complete or code is correct.
3. **One call per tool per turn**: Avoid 2 parallel calls to the same `agy-fast-mode` tool in one turn; pack steps inside `run_plan` or symbols inside `aft_zoom`.
4. **Plan Mode**: Never call write-side tools (`aft_edit`, `aft_write`, `ast_grep_replace`, `aft_safety`, `aft_delete`, `aft_move`, or `run_plan` steps using write tools / `terminal`) in Plan Mode.
5. **Startup & spills**: Read the `SessionStart` snapshot before `ls`/`git status`. Inspect `Full output saved:` spill files via ranged `read_file` or `aft_grep`.
6. **AOT compile & fallback**: After adding/updating JS/TS MCPs in `~/.gemini/config/plugins/agy-fast-mode/providers.json` or upgrading the hub (`npm run install:prod`), run `node ~/.gemini/config/plugins/agy-fast-mode/dist/compile.mjs --prod` (supports `--status`, `--only`, `--exclude`, `--off`, `--wire-mcp`; keep original `node`/`bun` commands in `providers.json` so stale hashes or AOT failures auto-fall back).
