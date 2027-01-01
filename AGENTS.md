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
- **Fast Loading & Compilation Strategy (Planned)**:
  - Prefer **in-process JS/TS providers and hooks** for bundled or compatible plugins to eliminate nested child processes and stdio IPC overhead.
  - Use **parallel initialization, schema caching, and lazy spawning** for external or non-JS stdio MCP providers so startup stays fast as provider count grows.
  - Support optional **Pi-Bolt-style AOT compilation** (e.g., Bun AOT `--compile --aot` / `--no-compile-runtime` using an isolated runtime copy, with source-hash invalidation and automatic fallback to `bun`/`node`) to compile the hub, in-process JS/TS MCPs, hooks, and eligible external JS/TS MCPs into fast native executables.

## File Roles (Important Boundary)

- **`AGENTS.md` (repo root)**: Project architecture and developer/agent guide for this repository. Not copied to production by `scripts/install.mjs`.
- **`rules/AGENTS.md`**: Production tool-routing rules installed to `~/.gemini/config/plugins/agy-fast-mode/rules/AGENTS.md` and injected into every Antigravity session. Keep strictly concise; do not put repository architecture docs there.

## Repository Layout & Standard Commands

- `src/`: Hub MCP stdio server (`server.ts`), DAG executor (`planner.ts`), guards (`guard.ts`), ledger (`ledger.ts`), receipt spilling (`receipt.ts`), schema sanitizer (`schema.ts`), tool registry (`registry.ts`), and built-in/client providers (`providers/`).
- `plugins/`: Bundled adapter plugins (e.g., `plugins/aft-agy`), built and copied to production by `scripts/install.mjs`.
- `scripts/install.mjs`: Builds bundles and deploys runtime artifacts to `~/.gemini/config/plugins/agy-fast-mode`.
- `test/`: `node:test` test suite covering guards, planner, registry/providers, readonly fs, bridge, and `jev_classify`.

```bash
npm run build         # Bundle hub and bundled plugins (e.g., plugins/aft-agy)
npm test              # Run node --test test/*.test.ts
npm run install:prod  # Build & install to prod (preserves prod mcp_config.json and providers.json)
```
