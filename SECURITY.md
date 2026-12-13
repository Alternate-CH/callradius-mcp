# Security Policy

## Reporting a vulnerability
Please use GitHub's private "Report a vulnerability" (Security Advisories) on this repository.
Do not open a public issue for security problems.

## Scope
- Path handling and file reads
- The `fetch_webpage` SSRF guard
- Anything that could execute code or exfiltrate data

## Design notes
- Web tools are off by default (`--enable-web`).
- No telemetry, no install scripts, no code execution.
