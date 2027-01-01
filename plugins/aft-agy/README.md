# aft-agy

Standalone MCP stdio server (`NDJSON JSON-RPC 2.0`) that adapts [AFT (Agent Foundational Toolkit)](https://github.com/cortexkit/aft) to Antigravity and `agy-fast-mode` without requiring host hooks.

## Runtime Prerequisites

- Node.js `>=22.19.0`
- An installed `@cortexkit/aft-bridge` package and `aft` native binary (auto-detected from `~/.pi/agent/npm/node_modules` or overridden via environment variables).

## Environment Variables

> When mounted through `agy-fast-mode`, set these variables inside the provider's `env` object in `providers.json`. `agy-fast-mode`'s `buildSafeChildEnv` does not forward arbitrary shell exports.

- `AFT_AGY_BRIDGE_PATH` — path to `@cortexkit/aft-bridge/dist/index.js`
- `AFT_AGY_BIN` — path to the `aft` native binary
- `AFT_AGY_EDIT_MODE` — `hashline` or `default` (defaults to user `aft.jsonc`)
- `AFT_AGY_OUTSIDE_PROJECT` — `allow`, `ask_to_change`, `ask`, or `refuse` (defaults to user `aft.jsonc`; when unset, `aft-agy` defaults to stricter `ask`). In non-interactive MCP mode:
  - `allow`: permits outside-project reads and writes (and auto-retries `outside:` permission asks).
  - `ask_to_change`: permits outside-project reads, denies outside-project writes/deletes/moves/restores.
  - `ask` / `refuse`: denies outside-project file access (fails closed).
  - Note: `outside_project` path checks do **not** sandbox shell commands executed via `bash`.
- `AFT_AGY_SUBC_CONNECTION_FILE` — optional CortexKit daemon connection file (defaults to user `aft.jsonc`). When configured but missing, initialization fails loudly instead of silently downgrading to standalone. Note: in `subc` mode, `@cortexkit/aft-bridge`'s `SubcTransportPool` ignores `configOverrides` and `poolOptions`, so daemon-side local config governs `edit_mode`, `outside_project`, `disabled_tools`, and per-project settings.
- `AFT_AGY_DISABLE_INDEXES` — set `1` or `true` to disable background trigram/semantic/callgraph indexes (useful for lightweight smoke tests)
- `AFT_AGY_ENABLE_ALL` — set `1` or `true` to force `disabled_tools: []` in the user config tier
- `AFT_AGY_REVISION_READS` — set `1`/`true` or `0`/`false` to override `revision_reads` (controls whether `ref` is exposed on `read`, `aft_outline`, `aft_zoom`)
- `AFT_AGY_GITHUB_READ` — set `1`/`true` or `0`/`false` to override `github.read` in the in-memory config tiers without modifying `aft.jsonc`. In standalone mode, `github.write` is forced `false` in both user and project wire config tiers (in `subc` mode, daemon-side local config applies); additionally, `aft-agy`'s tool layer always fails closed on `issue://` and `pr://` write/edit/delete/move/safety/ast_grep_replace calls regardless of transport mode. When calling GitHub through a proxy, set both uppercase and lowercase proxy vars (`HTTPS_PROXY`/`https_proxy`, `NO_PROXY`/`no_proxy`) in `providers.json` `env`.
- `AFT_AGY_SESSION_ID` — optional fixed session id for undo/checkpoint isolation
- `AFT_AGY_VERBOSE` — set `1` or `true` to forward bridge logs to `stderr`

## Exposed Tools

- Read / Navigate / Search: `read`, `grep`, `aft_outline`, `aft_zoom`, `aft_search`, `aft_callgraph`, `ast_grep_search`, `aft_conflicts`
- Edit / Write / Safety: `write`, `edit` (hashline `{ patch }` or standard `{ path, edits | appendContent | symbol+content }`), `ast_grep_replace`, `aft_safety`, `aft_delete`, `aft_move`
- Synchronous shell: `bash` (foreground only; `timeout` is in **milliseconds**, default `60000`; must be smaller than the provider/tool outer `timeoutMs` with at least 30s headroom for response delivery; no hook-based background push notifications)

## Scope (No Host Hooks)

- All synchronous tools and `hashline` editing work directly over MCP stdio.
- Hook-driven background bash completion reminders (`tool_result` / `turn_end` pushes), interactive UI permission popups, and `notifications/cancelled` in-flight cancellation are intentionally omitted in v1.
- User and per-project config tiers (`configOverrides` / `projectConfigLoader`) apply to the default **standalone** transport only: each `cwd` loads its own `.cortexkit/aft.jsonc`, and when user `aft.jsonc` omits `disabled_tools`, `aft-agy` sets `disabled_tools: []` in the user tier so all exposed tools (including `aft_delete` and `aft_move`) work by default. In `subc` mode, daemon-side local config is authoritative and wire config tiers are ignored.

## Mounting into `agy-fast-mode`

`scripts/install.mjs` builds and copies `plugins/aft-agy/dist/aft-agy.mjs` into `~/.gemini/config/plugins/agy-fast-mode/plugins/aft-agy/dist/aft-agy.mjs`. Add an entry to `providers.json` (no hardcoded "mode" enum — declare exactly the tools you want).

> When `toolPrefix: "aft_"` is set, remote tools already named `aft_*` (such as `aft_delete` and `aft_move`) will get double-prefixed (`aft_aft_delete`) unless you override their `name` in `tools` or exclude them. For `bash`, keep per-call `timeout` (ms) strictly below `tools.bash.timeoutMs` (at least 30s headroom).

```json
{
  "providers": [
    {
      "name": "aft",
      "enabled": true,
      "type": "mcp-stdio",
      "command": "node",
      "args": ["/home/<user>/.gemini/config/plugins/agy-fast-mode/plugins/aft-agy/dist/aft-agy.mjs"],
      "env": {
        "AFT_AGY_OUTSIDE_PROJECT": "ask_to_change"
      },
      "toolPrefix": "aft_",
      "expose": "plan_only",
      "callTimeoutMs": 150000,
      "tools": {
        "aft_search": { "name": "aft_search", "expose": "plan_only", "readOnly": true, "timeoutMs": 60000 },
        "aft_callgraph": { "name": "aft_callgraph", "expose": "plan_only", "readOnly": true, "timeoutMs": 90000 },
        "aft_outline": { "name": "aft_outline", "expose": "plan_only", "readOnly": true, "timeoutMs": 60000 },
        "aft_zoom": { "name": "aft_zoom", "expose": "plan_only", "readOnly": true, "timeoutMs": 60000 },
        "aft_conflicts": { "name": "aft_conflicts", "expose": "plan_only", "readOnly": true },
        "ast_grep_search": { "name": "ast_grep_search", "expose": "plan_only", "readOnly": true, "timeoutMs": 60000 },
        "ast_grep_replace": { "name": "ast_grep_replace", "expose": "plan_only", "readOnly": false, "timeoutMs": 60000 },
        "aft_safety": { "name": "aft_safety", "expose": "plan_only", "readOnly": false, "timeoutMs": 60000 },
        "aft_delete": { "name": "aft_delete", "expose": "plan_only", "readOnly": false },
        "aft_move": { "name": "aft_move", "expose": "plan_only", "readOnly": false },
        "bash": { "name": "aft_bash", "expose": "plan_only", "readOnly": false, "timeoutMs": 300000 },
        "read": { "readOnly": true },
        "grep": { "readOnly": true, "timeoutMs": 60000 }
      }
    }
  ]
}
```

## Development / Typecheck

```bash
# Build both root and aft-agy from repo root
npm run build && npm test

# Plugin-local build, test, and typecheck
cd plugins/aft-agy && npm run build && npm test
# If tsc / @types/node are not installed locally:
cd ../.. && npx -y -p typescript -p @types/node sh -c '
  NM_DIR=$(dirname "$(dirname "$(command -v tsc)")")
  tsc --noEmit -p plugins/aft-agy/tsconfig.json --typeRoots "$NM_DIR/@types" --types node
'
```
