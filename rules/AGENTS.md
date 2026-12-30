# agy-fast-mode Tool Routing Rules

Built-in `read_file` is locally allowlisted (0 cloud review, 46 KB / 800 lines); MCP tools, `edit_file`, `write_file`, and shell commands trigger serial cloud review. Use `mcp_agy-fast-mode_fast_*` as the single fast-tool namespace.

| Task | Tool |
| :--- | :--- |
| `1–2` unknown files `<=800` lines or known ranges | Parallel built-in `read_file` (`StartLine`/`EndLine` for ranges) |
| Unknown `>800`-line file OR `>=3` unknown `>300`-line files | `quick_outline` (`mode: "skeleton"`) or `read_slices` (`<=120` lines) |
| `>=2` `text`/`regex`/`symbol`/`related`/`glob`/`fuzzy`/read-only `git` queries | `batch_search` (`enclosing: true` over high `contextLines`) |
| `>=2` files OR edit + inline `verify` | `apply_edits` (single-file edit without verify may use built-in `edit_file`) |
| `>=2` independent non-interactive commands (or 1 noisy `>10 KB` cmd) | `run_checks` (`outputMode: "compact"` default) |
| `>=2` **dependent** sequential steps (`edit -> build -> test`, `list_dir -> read_text`, conditional `rc==0`/`rc!=0`) | **`run_plan`** (single MCP call with closed-set guards) |

## Call Hygiene (Strict)

1. **Top-level fields only**: Never wrap arguments inside `{"input": {...}}`. Pass fields directly (`toolSummary` is injected by Antigravity automatically). In `apply_edits`, `overwrite` is a boolean (`true`/`false`), never a string.
   - `apply_edits`: `{"cwd":"/abs","edits":[{"path":"a.ts","hunks":[{"target":"v1","replacement":"v2"}]}]}`
   - `run_plan`: `{"cwd":"/abs","steps":[{"id":"s1","tool":"terminal","args":{"command":"npm run build"}},{"id":"s2","tool":"terminal","args":{"command":"npm test"},"guard":{"return_code":0}}]}`
2. **`run_plan` internal step tools**: `batch_search`, `quick_outline`, `read_slices`, `apply_edits`, `run_checks`, `terminal`, `read_text`, `list_dir`, plus `jev_classify` when `AGY_FAST_JEV_URL` is configured (and any tools registered in `providers.json`). Omit `after` to chain after the previous step; omit `guard` for default `{ok:true}`. Guards are literal data (`ok`, `return_code`, `stdout_contains`, `stdout_not_contains`, `stdout_equals`, `stderr_empty`, `json_equals`) — no `{{...}}` templates. For `jev_classify`, use only `bool`/`choice` with `fromStep` (or `state`) for closed-set routing on `guard.json_equals` (`path: ["verdict"]`); values in the gray band (default `0.25–0.75`) fail closed as `"uncertain"`. Never use `jev_classify` to judge whether a task is complete or code is correct.
3. **One call per tool per turn**: Avoid 2 parallel calls to the same `agy-fast-mode` tool in one turn; pack queries/edits/commands/steps inside a single call.
4. **Plan Mode**: Never call `apply_edits`, write-side `run_checks`, or `run_plan` steps using `apply_edits`/`terminal` in Plan Mode.
5. **Startup & spills**: Read the `SessionStart` snapshot before `ls`/`git status`. Inspect `Full output saved:` spill files via ranged `read_file` or `batch_search`.
