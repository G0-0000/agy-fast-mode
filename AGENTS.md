# AGENTS.md — agy-fast-mode Project Definition

## Project Definition & Mission

`agy-fast-mode` is the **unified Antigravity adapter hub** for **all MCP tools** and (planned) **hook-bearing plugins**.

### Core Rationale: Why Tools Belong in This Hub

`agy-fast-mode` orchestrates multi-step tool and command execution via `run_plan` (a deterministic, guarded DAG executor) and future script/codemode runners to eliminate extra LLM round trips and serial cloud review. **Only tools registered inside `agy-fast-mode`'s `ToolRegistry` can be composed inside these orchestration scripts.**

Therefore, MCP servers should be mounted through `agy-fast-mode` rather than installed directly into Antigravity.

## Architecture & Design Principles

- **Single MCP Facade & Registry (`src/registry.ts`, `providers.json`)**:
  - Mount local/bundled and external MCP servers under one namespace (`mcp_agy-fast-mode_fast_*`).
  - Keep top-level tool prompts lean by exposing only high-frequency tools as `eager`, while keeping all other tools registered as `plan_only` so `run_plan` and future scripts can still invoke them.
  - Enforce uniform schema sanitization (`src/schema.ts`), output spilling (`src/receipt.ts`), and safe child environments (`src/providers/mcp-client.ts`).
- **Unified Hook Host (Planned)**:
  - Route future plugins with Antigravity lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) through a single `agy-fast-mode` hook dispatcher instead of spawning N separate plugin runtimes per turn or tool call.
- **Fast Loading & Compilation Strategy**:
  - **Implemented — Pi-Bolt-style AOT compilation** (`src/aot.ts`, `src/compile-cli.ts`, `scripts/run-mcp.sh`): Compiles the hub and eligible external JS/TS MCP servers via Bun AOT (`--compile --aot --no-compile-runtime`) using a content-addressed isolated runtime copy (`runtime/bun-aot-<hash12>`), with `runtimeHash` + source-graph SHA-256 invalidation and automatic fallback to `node`/`bun`.
  - **Planned — In-process JS/TS providers and hooks**: Mount bundled or compatible plugins directly in-process to eliminate nested child processes and stdio IPC overhead.
  - **Planned — Parallel init, schema caching, and lazy spawning**: Speed up external or non-JS stdio MCP providers as provider count grows.

## AOT Compilation Rules

- **Standard workflow**:
  - After upgrading the hub or bundled plugins, run `npm run install:prod && npm run compile:prod` (or `node scripts/install.mjs --aot`) so `hub.aot` stays strictly newer than `dist/mcp-server.mjs`.
  - After adding or updating any JS/TS stdio MCP in `~/.gemini/config/plugins/agy-fast-mode/providers.json`, run `npm run compile:prod` (or `node ~/.gemini/config/plugins/agy-fast-mode/dist/compile.mjs --prod`).
- **First-time hub wiring & rollback**:
  - Hub acceleration requires wiring `mcp_config.json` once via `--wire-mcp` (backs up the original once to `mcp_config.json.bak-before-aot` using `COPYFILE_EXCL`).
  - Disable AOT cleanly anytime with `npm run compile:prod -- --off` or `AGY_FAST_MODE_DISABLE_AOT=1`.
- **Flags & safety invariants**:
  - `--list` / `--status`: Inspect discovered targets and freshness (`fresh`, `stale`, `missing`, `excluded`, `not_compiled`, `disabled`).
  - `--only a,b`: Compile selected targets only; entries built with a different `runtimeHash` are dropped automatically.
  - `--exclude a,b` / `--include a,b` / `--no-exclude`: Manage persisted exclusions for AOT-incompatible providers.
  - **Never point `providers.json` directly at `.aot` files or `bun-aot`**: Keep original `node`/`bun` commands in `providers.json` so `ToolRegistry` accelerates transparently and auto-falls back on source/dependency hash changes, runtime mismatch, missing artifacts, or AOT handshake failure.
  - **Runtime & cache isolation**: The AOT `bun` binary is copied to `~/.gemini/cache/agy-fast-mode/runtime/bun-aot-<hash12>` (never depend directly on live `~/.pi-bolt/cache/` paths). When compiling a non-default `--target`, pass a separate `--cache-dir` so production `compile.json` and `hub.env` are not overwritten.

## File Roles (Important Boundary)

- **`AGENTS.md` (repo root)**: Project architecture and developer/agent guide for this repository. Not copied to production by `scripts/install.mjs`.
- **`rules/AGENTS.md`**: Production tool-routing rules installed to `~/.gemini/config/plugins/agy-fast-mode/rules/AGENTS.md` and injected into every Antigravity session. Keep strictly concise; do not put repository architecture docs there.

## Repository Layout & Standard Commands

- `src/`: Hub MCP stdio server (`server.ts`), DAG executor (`planner.ts`), guards (`guard.ts`), ledger (`ledger.ts`), receipt spilling (`receipt.ts`), schema sanitizer (`schema.ts`), tool registry (`registry.ts`), AOT helpers (`aot.ts`), AOT compiler CLI (`compile-cli.ts`), and built-in/client providers (`providers/`).
- `plugins/`: Bundled adapter plugins (e.g., `plugins/aft-agy`), built and copied to production by `scripts/install.mjs`.
- `scripts/`: `install.mjs` (builds & deploys runtime artifacts to `~/.gemini/config/plugins/agy-fast-mode`) and `run-mcp.sh` (Pi-Bolt-style `exec` hub launcher installed as `dist/run-mcp.sh`).
- `test/`: `node:test` test suite covering guards, planner, registry/providers, readonly fs, bridge, `jev_classify`, and AOT compile/fallback.

```bash
npm run build                         # Bundle hub, compile CLI, and bundled plugins
npm test                              # Run node --test test/*.test.ts
npm run install:prod                  # Build & install to prod (preserves prod configs)
node scripts/install.mjs --aot        # Build, install, and compile prod AOT targets
npm run compile:prod                  # Compile prod hub + JS/TS providers in providers.json
npm run compile:prod -- --status      # Check prod AOT target freshness and runtime hash
```
