# agy-fast-mode

Unified Antigravity MCP facade over [`agy-fast`](https://github.com/INK-Q/agy-fast) with a [HarnessMM](https://github.com/YuhuaJiang2002/HarnessMM)-inspired deterministic guarded DAG executor (`run_plan`), a codemode-ready pluggable provider registry (`providers.json`), and single-namespace routing.

## Why

- **Single MCP namespace (`mcp_agy-fast-mode_fast_*`)**: Bridges `agy-fast`'s 5 eager tools (`batch_search`, `quick_outline`, `read_slices`, `apply_edits`, `run_checks`) alongside `run_plan` without tool-selection competition across two plugins.
- **HarnessMM-style guarded DAG (`run_plan`)**: Runs dependent multi-step workflows (e.g. `apply_edits -> terminal(build) -> terminal(test)` or conditional branches) inside one MCP call using deterministic closed-set guards (`ok`, `return_code`, `stdout_contains`, `stdout_not_contains`, `stdout_equals`, `stderr_empty`, `json_equals`). Fails closed on unreadable evidence or ambiguous branches.
- **Extensible provider registry (`providers.json`)**: Add future local or external MCP stdio servers (including `codemode`/QuickJS sandboxes) as `plan_only` or `eager` tools without bloating top-level tool prompts.
- **Antigravity schema hygiene**: Advertises single scalar JSON Schema types and omits `toolSummary` from `required` so Antigravity's automatic host injection never produces duplicate entries.

## Layout

- Working repo: `<repo-root>` (`agy-fast-mode`)
- Bundled adapter plugins: `plugins/` (e.g. `plugins/aft-agy`, built & copied to prod by `scripts/install.mjs`)
- Production plugin dir: `~/.gemini/config/plugins/agy-fast-mode`
- Cache / spills / ledger: `~/.gemini/cache/agy-fast-mode`
- Backend dependency: `~/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs` (override via `AGY_FAST_SERVER_PATH`)

## Exposed Tools (`mcp_agy-fast-mode_fast_*`)

- Bridged eager tools from `agy-fast` (disabled when `AGY_FAST_MODE_DISABLE_BRIDGE=1` or `true` in `mcp_config.json` `env`): `batch_search`, `quick_outline`, `read_slices`, `apply_edits`, `run_checks`
- Guarded DAG orchestrator: `run_plan`
- Internal `plan_only` tools: `terminal` (separate `stdout`/`stderr`, secret env scrubbing, timeout `killTree`, 96 KiB tail cap), `read_text`, `list_dir`, and optional `jev_classify` (enabled when `AGY_FAST_JEV_URL` is set)
- External provider tools: configured declaratively in `providers.json` (e.g. `plugins/aft-agy`)

## Commands

```bash
npm run build
npm test
node scripts/install.mjs                    # build & install (preserves prod mcp_config.json / providers.json)
node scripts/install.mjs --reset-config     # backup & reset prod configs from defaults
node scripts/install.mjs --disable-agy-fast # backup config.json, disable agy-fast, enable agy-fast-mode
```

## Optional `fff` Search Backend

To enable the experimental `fff` search engine in the bridged `agy-fast` backend, add these variables under `mcpServers.fast.env` in `~/.gemini/config/plugins/agy-fast-mode/mcp_config.json` (preserved across upgrades):

```json
{
  "AGY_FAST_SEARCH_ENGINE": "fff",
  "AGY_FAST_FFF_MODULE": "/path/to/@ff-labs/fff-node/dist/index.js"
}
```

## Optional `jev_classify` (`plan_only` System One Router)

Configure a System One-compatible endpoint under `mcpServers.fast.env` in `~/.gemini/config/plugins/agy-fast-mode/mcp_config.json` to enable `jev_classify` inside `run_plan` (it stays `plan_only` and never adds a top-level eager tool):

```json
{
  "AGY_FAST_JEV_URL": "http://127.0.0.1:3425/v1/systemone",
  "AGY_FAST_JEV_MODEL": "group/jev",
  "AGY_FAST_JEV_API_KEY": "your-api-key",
  "AGY_FAST_JEV_TIMEOUT_MS": "8000"
}
```

- **Security**: `AGY_FAST_JEV_URL` must use `https:` (plain `http:` is allowed only for loopback hosts `127.0.0.1`, `localhost`, `[::1]`, with no embedded credentials). API keys are never echoed in error messages.
- **Modes**: Only `bool` (wire `noul`) and `choice` (no `score`).
- **Fail-closed `uncertain` verdict** (default `minConfidence: 0.75`):
  - `bool`: `probability >= 0.75` -> `"true"`, `<= 0.25` -> `"false"`, gray band `0.25–0.75` -> `"uncertain"` (`confident: false`).
  - `choice`: auto-injects an `"uncertain"` criterion if omitted; picks `"uncertain"` whenever the model selects `"uncertain"` or `confidence < minConfidence`.
  - Upstream HTTP/network/timeout/parse errors or missing `fromStep` return `ok: false` so downstream guards stop safely.
- Use `jev_classify` only for explicit enum/routing decisions (never open-ended "is the task done / is the code correct" checks):

```json
{
  "steps": [
    { "id": "s1", "tool": "terminal", "args": { "command": "npm test" } },
    {
      "id": "j1",
      "tool": "jev_classify",
      "after": "s1",
      "guard": { "return_code": 1 },
      "args": {
        "mode": "choice",
        "fromStep": "s1",
        "instructions": "Classify the failure in prev_receipt",
        "criteria": {
          "lint": "Only lint or formatting errors",
          "test": "Unit test assertion failures"
        }
      }
    },
    {
      "id": "fix_lint",
      "tool": "terminal",
      "after": "j1",
      "guard": { "json_equals": { "path": ["verdict"], "expectedJson": "\"lint\"" } },
      "args": { "command": "npm run lint:fix" }
    },
    {
      "id": "fallback",
      "tool": "terminal",
      "after": "j1",
      "guard": { "json_equals": { "path": ["verdict"], "expectedJson": "\"uncertain\"" } },
      "args": { "command": "echo NEEDS_HUMAN_TRIAGE" }
    }
  ]
}
```

## Extending via `providers.json`

Add entries to `~/.gemini/config/plugins/agy-fast-mode/providers.json` (existing production `providers.json` is preserved by `scripts/install.mjs`; merge manually or back up before using `--reset-config`):

- `include` / `exclude`: declarative remote tool name lists (`exclude` overrides `include`).
- `callTimeoutMs`: optional default per-call timeout (ms) for this provider (default `150000`).
- `tools.<remoteName>`: optional per-tool override `{ name?, expose?, readOnly?, timeoutMs? }`.
- `env`: explicit child environment overrides (`buildSafeChildEnv` does not forward arbitrary shell exports).

```json
{
  "providers": [
    {
      "name": "example",
      "enabled": true,
      "type": "mcp-stdio",
      "command": "node",
      "args": ["/path/to/server.mjs"],
      "env": {},
      "expose": "plan_only",
      "toolPrefix": "example_",
      "readOnly": true,
      "callTimeoutMs": 150000,
      "include": ["search", "read"],
      "exclude": ["write"],
      "tools": {
        "search": { "name": "example_search", "expose": "plan_only", "readOnly": true, "timeoutMs": 60000 }
      }
    }
  ]
}
```

## Credits & References

- [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast) — backend batching tools and `SessionStart` snapshot
- [`YuhuaJiang2002/HarnessMM`](https://github.com/YuhuaJiang2002/HarnessMM) — Executable Decision Graph (EDG) & guarded decision reuse concepts
- [`jlon/pi-harnessmm`](https://github.com/jlon/pi-harnessmm) — `localGuard`, `schemaMatches`, and `terminal` adapter design reference

## License

Apache-2.0 — see [LICENSE](LICENSE).
