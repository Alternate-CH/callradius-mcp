# Callradius-mcp

**Zero-config local codebase dependency graph & token-budgeted context MCP server.**

`callradius-mcp` parses your repository into a local SQLite call/import graph using WASM Tree-sitter—no Docker, no Neo4j, no cloud indexing—so AI coding assistants can trace callers, compute blast radius, and pack exact code slices within a strict token budget.

[assets/Benchmark.png]

---

## Why callradius-mcp?

- **86.8% fewer tokens than naive grep + file reads** — Packs only the relevant AST slices (`pack_context`) instead of dumping entire files into your context window.
- **Zero external infrastructure** — Runs locally via `npx` with `web-tree-sitter` + `better-sqlite3` (`.callradius/index.db`).
- **Built for both frontier and local models** — Works seamlessly with small local models (Ollama `qwen3:4b` / `qwen3.5:4b`, Jan, Cline) and includes built-in `search_web` + `fetch_webpage` tools with selectable engines (`auto`, `github`, `wikipedia`, `duckduckgo`, `searxng`).
- **10 languages out of the box** — TypeScript, TSX, JavaScript, JSX, Python, Rust, Go, Java, C, and C++.

---

## Benchmark

Measured with `npx tsx benchmarks/vs-grep.ts` targeting `src/graph/store.ts#GraphStore` (17 files scanned):

| Method | Latency (ms) | Files / Slices | Tokens Returned |
| :--- | :---: | :---: | :---: |
| Naive grep + file reads | `10.08 ms` | `9 full files` | `9,287` |
| **`callradius-mcp` (`pack_context`)** | **`3.07 ms`** | **`12 slices`** | **`1,222`** |

**Result:** **86.8% token reduction** (~3.3x faster).

---

## Quick Start

```bash
git clone [https://github.com/Alt-CH/callradius-mcp.git](https://github.com/Alt-CH/callradius-mcp.git)
cd callradius-mcp
npm install
npm run build
```

Index a repository:

```bash
node dist/cli/index.js index /path/to/your/repo
```

Query callers or blast radius from the CLI:

```bash
node dist/cli/index.js callers GraphStore
node dist/cli/index.js impact src/graph/store.ts
```

Pass `--json` for machine-readable output or set `NO_COLOR=1` to disable ANSI colors.

---

## MCP Client Setup

Generate or write the configuration for your client automatically:

```bash
node dist/cli/index.js setup <client>
```

Supported `<client>` targets: `claude`, `codex`, `antigravity`, `cursor`, `vscode`, `gemini`.

<details>
<summary>Manual configuration examples (Claude, Codex, Antigravity, VS Code, Cline)</summary>

### Claude Desktop / Cursor / Gemini CLI
```json
{
  "mcpServers": {
    "callradius": {
      "command": "node",
      "args": ["/absolute/path/to/callradius-mcp/dist/cli/index.js", "serve"]
    }
  }
}
```

### VS Code Copilot (`.vscode/mcp.json`)
```json
{
  "servers": {
    "callradius": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/callradius-mcp/dist/cli/index.js", "serve"]
    }
  }
}
```

### OpenAI Codex CLI (`~/.codex/config.toml`)
```toml
[mcp_servers.callradius]
command = "node"
args = ["/absolute/path/to/callradius-mcp/dist/cli/index.js", "serve"]
```

### Google Antigravity (`.agents/mcp_config.json`)
```json
{
  "mcpServers": {
    "callradius": {
      "command": "node",
      "args": ["/absolute/path/to/callradius-mcp/dist/cli/index.js", "serve"]
    }
  }
}
```

</details>

---

## MCP Tools (8)

| Tool | Description |
| :--- | :--- |
| `search_symbols` | Search indexed functions, classes, methods, and files by name. |
| `find_callers` | Find direct callers and importers of a symbol or file. |
| `get_impact` | Compute recursive BFS blast radius with cycle detection. |
| `pack_context` | Pack BFS-ordered code slices around a symbol under `maxTokens` (default `2000`). |
| `get_repo_map` | Return a high-level structural overview of indexed files and symbols. |
| `reindex_repo` | Incrementally re-index changed files using SHA-256 file hashes. |
| `search_web` | Search the web via `auto` (GitHub + Wikipedia), `github`, `wikipedia`, `duckduckgo`, or `searxng`. |
| `fetch_webpage` | Fetch and strip HTML from a URL into clean text capped at `maxChars`. |

---

## Supported Languages

| Language | Extensions |
| :--- | :--- |
| TypeScript / TSX | `.ts`, `.tsx` |
| JavaScript / JSX | `.js`, `.jsx` |
| Python | `.py` |
| Rust | `.rs` |
| Go | `.go` |
| Java | `.java` |
| C / C++ | `.c`, `.h`, `.cpp`, `.hpp` |

---

## Development & Testing

```bash
npm test
npx tsx benchmarks/vs-grep.ts
```

---

## Roadmap

- [ ] **Git Co-Change Risk (`CO_CHANGES_WITH`)** — Mine `git log` history to surface hidden coupling without AST edges and flag untested blast-radius nodes.
- [ ] **`file_skeleton` & `get_callees`** — Fast signature-only file outlines and outbound dependency traversal.
- [ ] **Watch mode** — Background file watcher for live incremental updates.

---

## License

MIT
