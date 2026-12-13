# Changelog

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
