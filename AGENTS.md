# AGENTS.md

`callradius-mcp` is a local-first codebase dependency graph CLI and MCP server built with TypeScript, `web-tree-sitter` (WASM), and `better-sqlite3`.

## Commands
- `npm run typecheck` — run `tsc --noEmit`
- `npm test` — run Vitest suite (`vitest run`)
- `npm run build` — compile `src/` to `dist/` (do not edit `dist/` directly)
- `node dist/cli/index.js index .` — rebuild `.callradius/index.db`

## Working With `callradius` MCP Tools
Prefer graph tools over raw grep and full-file reads:
1. Explore structure: `get_repo_map`, `search_symbols`, `get_file_skeleton`
2. Read code: `get_symbol_source` (`mode`: `"symbol"`, `"text"`, or `"range"`) — set `includeCallers: true` or `includeRelated: true` when helpful
3. Check blast radius before editing: `get_impact` or `find_callers` (use `pack_context` for token-budgeted slices)
4. Check implicit coupling on hot files: `get_git_risk`
5. Verify changes before finishing: `diff_impact`

## Conventions & Architecture
- **ESM + strict TS:** Use `.js` extensions on relative imports (`NodeNext`). Respect `strict: true` and `noUncheckedIndexedAccess: true`.
- **Single source of truth:** Version comes from `package.json` via `src/version.ts`.
- **Parser memory:** Always call `tree.delete()` in a `finally` block after `parser.parse(...)`.
- **Offsets note:** `startByte`/`endByte` in `boundaries.ts` and SQLite store `web-tree-sitter` UTF-16 code-unit offsets (slice with `string.slice()`, not `Buffer.subarray()`).
- **SQLite compatibility:** Keep schema changes backward-compatible via non-destructive migrations in `src/graph/store.ts`; keep WAL mode and `busy_timeout = 5000`.
- **Layout:** `src/cli/` (commands, setup), `src/indexer/` (scanner, parser, extractors), `src/graph/` (store, traversal, packing, source retrieval, git), `src/mcp/` (server, SSRF guard, web search), `src/util/` (path confinement).

## Security Invariants (Do Not Weaken)
- All repo file reads must stay confined via `resolveInside()` / `resolveInsideWithRel()`, reject symlinks, respect `.gitignore` and the 1 MB scanner limit, and block sensitive paths (`isSensitivePath()`).
- Web tools (`search_web`, `fetch_webpage`) stay opt-in (`--enable-web` / `CALLRADIUS_ENABLE_WEB=1`), use `guardedFetch()` with DNS-pinned validation and redirect re-checks, and wrap output in untrusted-content markers.
- Git calls go through `src/graph/git.ts` with hardened config flags and validated refs (`SAFE_REF`).
- Do not commit `.callradius/`, `*.db`, or machine-specific MCP config files (`.mcp.json`, `.agents/`).

## Before Finishing a Task
- Run `npm run typecheck && npm test && npm run build`.
- Add focused Vitest regression tests under `tests/` for bug fixes or security changes.