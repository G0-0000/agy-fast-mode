# agy-fast-mode

Unified Antigravity MCP facade over `agy-fast` with a HarnessMM-inspired deterministic guarded DAG executor (`run_plan`) and pluggable tool providers (`providers.json`).

## Layout

- Working repo: `/home/g0/agy-fast-mode`
- Production plugin dir: `~/.gemini/config/plugins/agy-fast-mode`
- Cache / spills / ledger: `~/.gemini/cache/agy-fast-mode`
- Reference: `/home/g0/src/pi-harnessmm`

## Exposed Tools (`mcp_agy-fast-mode_fast_*`)

- Bridged eager tools from `agy-fast`: `batch_search`, `quick_outline`, `read_slices`, `apply_edits`, `run_checks`
- Guarded DAG orchestrator: `run_plan`
- Internal `plan_only` tools: `terminal`, `read_text`, `list_dir`

## Commands

```bash
npm run build
npm test
node scripts/install.mjs                   # build & install (preserves prod mcp_config.json / providers.json)
node scripts/install.mjs --reset-config    # backup & reset prod configs from defaults
node scripts/install.mjs --disable-agy-fast # backup config.json, disable agy-fast, enable agy-fast-mode
```

## Extending via `providers.json`

Add entries to `~/.gemini/config/plugins/agy-fast-mode/providers.json`:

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
      "readOnly": true
    }
  ]
}
```
