# Changelog

## 1.2.0
### Added
- Nested `.gitignore` support, including negation rules, for repository scanning and source retrieval.
- Barrel re-export indexing and resolution, with improved symbol extraction and incremental re-indexing.

### Security
- Hardened source and context reads against sensitive/ignored paths, symlink escapes, and oversized files.
- Expanded IPv6 SSRF protections and applied one timeout across the full redirect chain.

### Fixes
- Improved MCP refresh coordination and path normalization, parser initialization recovery, and client setup configuration.

## 1.1.0
### Added
- New `get_symbol_source` MCP tool with three retrieval modes:
  - `symbol` (default): syntax-aware Tree-sitter declaration extraction across TypeScript, TSX, JavaScript, JSX, Python, Rust, Go, Java, C, and C++ (handles async functions, arrow functions, function expressions, classes, methods, constructors, nested functions, interfaces, type aliases, decorators/attributes, braces in strings/comments/template literals, and Unicode).
  - `text`: literal substring search over indexed, non-ignored supported files with configurable `contextLines` and `isDefinition` detection.
  - `range`: validated line-range extraction (`startLine`–`endLine`) with preserved indentation.
- Optional `includeCallers` / `maxCallers` and `includeRelated` compact graph context on `symbol` matches, plus `suggestions` when no exact match exists.
- Explicit truncation controls (`maxMatches`, `maxLines`, `maxChars`, `maxTokens`) that report `truncated: true` and `truncationReason`.
- Backward-compatible SQLite `nodes` boundary columns (`end_line`, `start_byte`, `end_byte`, `parent_symbol`, `language`) added via non-destructive `ALTER TABLE` migrations, with automatic single-file Tree-sitter fallback for legacy databases and modified/stale files.
- Hash-keyed bounded boundary cache and cached WASM Tree-sitter parser/language instances (with `tree.delete()` cleanup).

### Security
- `get_symbol_source` confines all reads to the repository root (`resolveInside`), rejects symlinks, enforces `.gitignore`/default ignores and the 1 MB scanner size cap, and blocks sensitive paths (`.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`, `.ssh/`, `.aws/`, `credentials*`).

### Tests
- Added `tests/source-retrieval.test.ts` covering symbol extraction, syntax edge cases, all supported languages, text/range modes, staleness, truncation, security protections, and legacy SQLite migration.

## 1.0.0
### Security
- Web tools (`search_web`, `fetch_webpage`) are now opt-in via `--enable-web` / `CALLRADIUS_ENABLE_WEB=1`.
- SSRF guard rewritten: IP validated inside the socket lookup (fixes DNS rebinding), full IPv4/IPv6 range coverage, IPv4-mapped IPv6 handled, credentials in URLs rejected, redirects re-validated.
- Web content wrapped in an untrusted-content marker.
- File reads confined to the repo root (blocks tampered index.db and symlink escapes).
- Scanner no longer follows symlinks and skips files over 1 MB.
- Tool arguments clamped; tool errors returned cleanly.

### Fixes
- HTML entity decoding in `web-search.ts` was a no-op; now works.
- Version read from `package.json` everywhere (was hardcoded 0.1.0).
- Removed empty `types.ts` / `git-risk.ts` and committed machine-specific MCP configs.
- `collectImpact` moved to `graph/impact.ts` (removed circular import).

### Tests
- Added tests for the net guard, path safety, tampered index and entity decoding.
