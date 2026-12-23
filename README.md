# callradius-mcp

**Zero-config local codebase dependency graph & token-budgeted context MCP server.**

`callradius-mcp` turns any codebase into a fast, searchable SQLite call-and-import graph on your own machine using WebAssembly Tree-sitter—no Docker, no Neo4j, no API keys, and no cloud indexing.

When an AI coding assistant needs to change a function, it usually runs `grep` and reads 8–10 entire files just to figure out what might break. `callradius-mcp` replaces that guesswork with exact dependency traversal and **token-budgeted context packing**, cutting token usage by **80-90%** while running in milliseconds.

> **Live Interactive Demo:** [callradius.ai.studio](https://callradius.ai.studio) — explore the blast-radius graph, context packer, symbol outlines, and repo map in your browser (no install required).
In there, you can run tests on **ANY** public valid Github repo.

![Benchmarks](assets/Benchmark.png)

---

## Table of Contents

- [The Problem & How `callradius-mcp` Solves It](#the-problem--how-callradius-mcp-solves-it)
- [Key Features](#key-features)
- [Benchmark](#benchmark)
- [How It Works](#how-it-works)
- [Quick Start](#quick-start)
- [CLI Commands](#cli-commands)
- [MCP Client Setup](#mcp-client-setup)
- [Using with Local Models (Ollama, Cline, Jan)](#using-with-local-models-ollama-cline-jan)
- [MCP Tools Reference (13 Tools)](#mcp-tools-reference-13-tools)
- [`get_symbol_source` Guide](#get_symbol_source-guide)
- [Supported Languages](#supported-languages)
- [Troubleshooting & FAQ](#troubleshooting--faq)
- [Development & Testing](#development--testing)
- [Roadmap](#roadmap)
- [Security](#security)
- [License](#license)

---

## The Problem & How `callradius-mcp` Solves It

### What Happens Without `callradius-mcp`
If you use AI coding assistants (Cline, Cursor, Claude Code, Copilot, or local Ollama models) on anything larger than a toy script, you've hit these four walls:

1. **"Fix one function, break three files you forgot existed."**  
   You ask the AI to change a function signature or return type. Because it only sees the file you have open, it misses callers in other modules—and your app crashes at runtime two steps later.
2. **`grep` drowns the AI in false positives.**  
   Searching for common names like `Config`, `validate`, `init`, or `handleRequest` matches comments, logs, tests, and unrelated classes. The AI burns 10+ tool calls opening the wrong files just to find where a function is *actually* called.
3. **Context windows bloat (and local models choke).**  
   Reading 9 full files to answer one dependency question dumps **9,000+ tokens** of unrelated code into the prompt. On paid APIs, you hit rate limits and burn money; on free local models like Ollama `qwen3:4b`, the prompt overflows, latency spikes, and the model starts hallucinating or forgetting your instructions.
4. **Existing code-graph tools are overkill.**  
   Most dependency-graph tools require Docker containers, Neo4j databases, or uploading private code to a cloud indexer—too much setup when you just want to code locally.

### How `callradius-mcp` Fixes It
1. **One-time local parse:** `callradius-mcp` indexes your repo into a single local SQLite file (`.callradius/index.db`) using WASM Tree-sitter—no Docker, no cloud, no extra servers.
2. **Real AST edges, not text matches:** It tracks actual `CALLS` and `IMPORTS` relationships (including relative ESM imports and `new ClassName()` instantiations), ignoring comments and dead text matches.
3. **Token-budgeted context packing (`pack_context`):** Instead of dumping 9 whole files, it walks the call graph via BFS and packs **only** the exact function/class slices needed, capped to your `maxTokens` budget (cutting `9,287` tokens down to `1,222` in our benchmark).
4. **Instant blast-radius checks (`get_impact`):** Before editing a core file or shared helper, your AI sees every downstream caller that could break—in **~3 ms**.

---

## Key Features

- **86.8% Fewer Tokens (self-benchmark; up to 93.4% in real-world test):** Packs only relevant AST code slices instead of whole files.
- **Zero External Infrastructure:** Runs via Node.js with `web-tree-sitter` (WASM) and `better-sqlite3`—no database server or Docker container required.
- **Scales to Real Repositories:** Tested on multi-thousand-file TypeScript/JavaScript projects (`3,459+` indexed nodes and `105,800+` call/import edges).
- **Incremental Re-Indexing:** Tracks SHA-256 file hashes so subsequent `index` or `reindex_repo` runs only re-parse files that actually changed.
- **`.gitignore`-Aware:** Respects root and nested `.gitignore` rules, including negations, when scanning and retrieving source; always skips `node_modules/` and other ignored paths.
- **Opt-in Web Search for Local Models (off by default, `--enable-web`):** Includes `search_web` and `fetch_webpage` with selectable engines (`auto`, `github`, `wikipedia`, `duckduckgo`, `searxng`) so offline-capable local models can still look up docs when needed.
- **Multi-Client Ready:** Includes a `setup` command for Claude, Codex, Antigravity, Cursor, VS Code Copilot, and Gemini CLI.

---

## Benchmark

Measured locally using `npx tsx benchmarks/vs-grep.ts` (counts returned payload tokens only, excluding MCP tool schema overhead):

### 1. Real-World TypeScript Backend (`Bayshore_6RR_Clean`, 95 files scanned)
Target: `src/util/ghost/ghost_history.ts#saveGhostHistory`

| Method | Latency (ms) | Files / Slices Returned | Tokens Returned |
| :--- | :---: | :---: | :---: |
| Naive grep + full file reads | `52.14 ms` | `4 full files` | `30,972` |
| **`callradius-mcp` (`pack_context`)** | **`36.79 ms`** | **`16 slices`** | **`2,039`** |

- **Token reduction:** **93.4%** (`30,972` → `2,039` tokens)

### 2. Self-Benchmark (`callradius-mcp`, 17 files scanned)
Target: `src/graph/store.ts#GraphStore`

| Method | Latency (ms) | Files / Slices Returned | Tokens Returned |
| :--- | :---: | :---: | :---: |
| Naive grep + full file reads | `10.08 ms` | `9 full files` | `9,287` |
| **`callradius-mcp` (`pack_context`)** | **`3.07 ms`** | **`12 slices`** | **`1,222`** |

- **Token reduction:** **86.8%** (`9,287` → `1,222` tokens)
- **Speedup:** **~3.3x faster**

---

## How It Works

1. **Scan:** Walks the target repository while respecting `.gitignore` rules and computes a SHA-256 hash for each supported source file.
2. **Parse (WASM Tree-sitter):** Extracts file nodes, functions, classes, methods, imports (resolving relative ESM imports like `.js` → `.ts`), and call expressions (`CALLS`, `IMPORTS`)—including `new ClassName()` instantiations.
3. **Store (SQLite):** Saves `files`, `nodes`, and `edges` into `<repo>/.callradius/index.db` with WAL mode and a `5000ms` busy timeout so concurrent MCP clients don't lock each other out.
4. **Query & Pack:** Serves structured graph queries over stdio using the [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) or directly from your terminal.

---

## Quick Start

### Prerequisites
- **Node.js 22+**
- **npm**

### Install & Build

```bash
git clone [https://github.com/alternate-ch/callradius-mcp.git](https://github.com/alternate-ch/callradius-mcp.git)
cd callradius-mcp
npm install
npm run build
```

### Index Your First Repository

Run `index` against any local project folder:

```bash
node dist/cli/index.js index /path/to/your/project
```

On Windows (PowerShell or CMD):

```cmd
node dist/cli/index.js index D:\path\to\your\project
```

This creates `.callradius/index.db` inside that project.

> **Tip:** Add `.callradius/` to your project's `.gitignore` so you don't accidentally commit the local SQLite database.

### Query from the Terminal

Once indexed, run `callers` or `impact` from inside that project directory:

```bash
cd /path/to/your/project
node /path/to/callradius-mcp/dist/cli/index.js callers GraphStore
node /path/to/callradius-mcp/dist/cli/index.js impact src/graph/store.ts
```

---

## CLI Commands

| Command | Description | Example |
| :--- | :--- | :--- |
| `index [path]` | Scan and index a repository into `.callradius/index.db`. | `node dist/cli/index.js index .` |
| `callers <symbol>` | List direct callers/importers of a symbol or file. | `node dist/cli/index.js callers GraphStore` |
| `impact <symbol>` | Print a multi-level ANSI dependency tree (blast radius). | `node dist/cli/index.js impact src/graph/store.ts` |
| `setup <client>` | Print or write MCP configuration for a supported AI client. | `node dist/cli/index.js setup codex` |
| `serve` | Start the MCP server over `stdio` (used by AI clients). | `node dist/cli/index.js serve` |

### Output Flags
- `--json` — Output structured JSON instead of formatted trees (great for scripting).
- `NO_COLOR=1` — Disable ANSI terminal colors.

---

## MCP Client Setup

You can auto-generate configuration for your AI client with:

```bash
node dist/cli/index.js setup <client>
```

Supported `<client>` names: `claude`, `codex`, `antigravity`, `cursor`, `vscode`, `gemini`.

<details>
<summary>Manual Configuration Examples (Click to expand)</summary>

### Claude Desktop / Claude Code / Cursor / Gemini CLI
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

## Using with Local Models (Ollama, Cline, Jan)

`callradius-mcp` is specifically designed to make small, free local models much more reliable on real codebases:

1. Run **Ollama** locally (`http://localhost:11434`) with a tool-calling model such as `qwen3:4b` or `qwen3.5:4b`.
2. Connect **Cline** (in VS Code) or **Jan Desktop** to your local Ollama model.
3. Add `callradius-mcp` as a `stdio` MCP server pointing to `dist/cli/index.js serve`.
4. Ask your local model prompts like:
   - *"Use `get_repo_map` to understand this codebase."*
   - *"Use `pack_context` on `GraphStore` with `maxTokens: 1500` before suggesting edits."*
   - *"Run `get_impact` on `src/graph/store.ts` to see everything affected if I change it."*

---

## MCP Tools Reference (13 Tools)

11 graph & source tools are enabled by default; `search_web` and `fetch_webpage` are opt-in via `--enable-web` (or `CALLRADIUS_ENABLE_WEB=1`).

All graph tools automatically run a throttled **staleness guard** before querying so edits made mid-session are reflected immediately, and edges include **`confidence` (`exact` vs `heuristic`)** labels.

| Tool | What It Does | Example Prompt for Your AI |
| :--- | :--- | :--- |
| `search_symbols` | Searches indexed functions, classes, methods, and files by name to find node IDs. | *"Search for symbols matching `Store`."* |
| `get_symbol_source` | Retrieves exact source code for a symbol (via Tree-sitter), text occurrences with context lines, or explicit line ranges — without reading whole files. | *"Show me the implementation of `replaceFileGraph`."* |
| `find_callers` | Finds direct callers and importers of a symbol or file. | *"Find all callers of `replaceFileGraph`."* |
| `get_callees` | Finds outbound calls and imports made by a symbol or file. | *"What does `packContext` call?"* |
| `get_file_skeleton` | Returns a compact outline (symbols, kinds, lines, exports) of a file. | *"Give me the skeleton of `src/graph/store.ts`."* |
| `get_impact` | Computes recursive BFS blast radius with cycle detection. | *"What is the impact of changing `src/graph/store.ts`?"* |
| `diff_impact` | Computes the combined blast radius of uncommitted `git diff` changes. | *"What is the blast radius of my current git diff?"* |
| `get_git_risk` | Mines `git log` for files that frequently co-change with a target file. | *"Which files usually co-change with `src/graph/store.ts`?"* |
| `pack_context` | Packs BFS-ordered code slices around a symbol under `maxTokens` (default `2000`). | *"Pack context for `packContext` within 1500 tokens."* |
| `get_repo_map` | Returns a compact structural overview of files and key symbols. | *"Give me a repo map of this project."* |
| `reindex_repo` | Incrementally re-indexes modified files using SHA-256 hashes. | *"Reindex the repo after my latest edits."* |
| `search_web` | Searches the web (`auto`, `github`, `wikipedia`, `duckduckgo`, `searxng`). Opt-in. | *"Search GitHub for `web-tree-sitter` examples."* |
| `fetch_webpage` | Fetches a URL and strips HTML into clean text capped at `maxChars`. Opt-in. | *"Fetch and summarize that documentation page."* |

---

## `get_symbol_source` Guide

Unlike `search_symbols` (which only returns symbol names, kinds, file paths, and line numbers) or `pack_context` (which gathers impacted callers within a token budget), `get_symbol_source` retrieves the **actual implementation** using WebAssembly Tree-sitter AST boundaries — so braces in strings, comments, template literals, and nested blocks do not cut declarations short.

### Recommended Workflow

1. `get_repo_map` — orient yourself in the repository.
2. `search_symbols` — find candidate symbol IDs.
3. `get_symbol_source` — read the exact implementation of the symbol you need.
4. `find_callers` / `get_impact` — check where it is used and its blast radius.
5. `pack_context` — pull in impacted call sites when editing across files.

<details>
<summary>Full <code>get_symbol_source</code> Reference (Modes, Arguments, Examples & Language Support)</summary>

### Retrieval Modes

- **`symbol` (default):** Extracts the full declaration matching `symbol` (exact node ID, symbol name, qualified `Class.method`, or partial fallback with `suggestions`). Uses indexed byte boundaries when fresh and falls back to single-file Tree-sitter parsing if a file changed on disk or the DB predates boundary columns.
- **`text`:** Substring search across indexed, non-ignored supported files returning `contextLines` before/after each match (default `5`, max `25`) and marking `isDefinition` when a match lands on an indexed declaration line.
- **`range`:** Returns an exact inclusive `startLine`–`endLine` slice from a validated `filePath`.

### Arguments

| Argument | Modes | Description |
| :--- | :--- | :--- |
| `mode` | all | `"symbol"` (default), `"text"`, or `"range"`. |
| `symbol` | `symbol` | Symbol name, qualified name (e.g. `CustomerService.buy`), or node ID (e.g. `src/customer/purchase.ts#Customer_buy_trigger`). |
| `query` | `text` | Substring to match (also accepted as a fallback alias for `symbol`). |
| `filePath` | all | Relative repo path. Required for `range`; optional disambiguation filter for `symbol` and `text`. |
| `startLine` / `endLine` | `range` | 1-based inclusive line numbers. |
| `contextLines` | `text` | Surrounding lines before/after each match (default `5`, max `25`). |
| `caseSensitive` | `text` | Case-sensitive text matching (default `true`). |
| `includeLineNumbers` | all | Prefix lines with line numbers (default `true`). |
| `includeCallers` / `maxCallers` | `symbol` | Attach compact caller list (default `false`, max `5`). |
| `includeRelated` | `symbol` | Attach compact outbound callees/imports/extends list (default `false`). |
| `maxMatches` / `maxLines` / `maxChars` / `maxTokens` | all | Explicit output bounds; truncation is always reported with `truncated: true` and `truncationReason`. |

### Example

Instead of reading an entire 300-line file, retrieve just the function you need:

```json
{
  "symbol": "Customer_buy_trigger",
  "includeCallers": true,
  "maxCallers": 5
}
```

Example response shape:

```json
{
  "mode": "symbol",
  "matches": [
    {
      "id": "src/customer/purchase.ts#Customer_buy_trigger",
      "symbol": "Customer_buy_trigger",
      "kind": "function",
      "filePath": "src/customer/purchase.ts",
      "language": "typescript",
      "exported": true,
      "startLine": 42,
      "endLine": 58,
      "totalLines": 17,
      "matchType": "exact",
      "confidence": "exact",
      "truncated": false,
      "source": "42 | export async function Customer_buy_trigger(...) {\n...",
      "callers": [
        { "sourceId": "src/api/checkout.ts#handleBuy", "type": "CALLS", "line": 19, "confidence": "exact" }
      ]
    }
  ],
  "truncated": false
}
```

### Supported Extraction Types & Accuracy

| Language | Extensions | Tested Boundary Extraction |
| :--- | :--- | :--- |
| TypeScript / TSX | `.ts`, `.tsx` | Functions (sync/async/generator), arrow functions, function expressions, classes, methods, constructors, nested functions, interfaces, type aliases, `export` wrappers |
| JavaScript / JSX | `.js`, `.jsx` | Same as TypeScript (where valid JS syntax) |
| Python | `.py` | Functions (sync/async), classes, methods (`parentSymbol`), `@decorator` wrappers |
| Rust | `.rs` | Functions, structs, traits, enums, type aliases, `impl` methods (`parentSymbol`), contiguous `#[attribute]` items |
| Go | `.go` | Functions, receiver methods (`parentSymbol`), single-spec `type` declarations |
| Java | `.java` | Classes, interfaces, enums, records, methods, constructors (`parentSymbol`) |
| C / C++ | `.c`, `.h`, `.cpp`, `.hpp` | Functions, structs/classes with bodies, qualified C++ methods |

### Security & Limitations

- All file reads are confined to the repository root (`resolveInside`), reject symlinks, respect `.gitignore` and default ignores, enforce the 1 MB scanner limit, and block sensitive paths (`.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`, `.ssh/`, `.aws/`, `credentials*`).
- `text` mode searches indexed supported source files only — it never scans arbitrary dotfiles or files outside the repository.
- Static AST only: dynamically generated names, preprocessor macros, and runtime reflection are not expanded.
- Multi-declarator variable statements (e.g. `export const a = () => {}, b = () => {}`) extract the individual declarator rather than the sibling declarations.

</details>

---

## Supported Languages

| Language | File Extensions | AST Confidence |
| :--- | :--- | :--- |
| TypeScript / TSX | `.ts`, `.tsx` | **High** (functions, classes, methods, arrow functions, imports, `extends`) |
| JavaScript / JSX | `.js`, `.jsx` | **High** |
| Python | `.py` | **High** |
| Rust / Go / Java | `.rs`, `.go`, `.java` | **Medium** (proc-macros / reflection not expanded) |
| C / C++ | `.c`, `.h`, `.cpp`, `.hpp` | **Medium** (preprocessor macros are not expanded) |

### Current Limitations
- **Name-based method resolution:** Calls like `obj.validate()` are matched by method/symbol name rather than full compiler type inference, so identically named methods across classes can appear together.
- **Static AST only:** Dynamic `require()`, reflection, and C/Rust macros are not resolved at runtime.

---

## Troubleshooting & FAQ

- **Why did `impact <ClassName>` return no callers even though the file is imported?**
  In TypeScript/JavaScript, files often have `IMPORTS` edges pointing to the file path (e.g., `src/config.ts`) rather than direct `CALLS` edges to the class name. Try running `impact` on the file path (`src/config.ts`) as well as the symbol name.
- **Why does `search_web` default to GitHub + Wikipedia in `auto` mode?**
  Some networks/ISPs block or throttle DuckDuckGo's HTML endpoint. `auto` queries GitHub and Wikipedia JSON APIs in parallel with IPv4-first DNS, and you can explicitly pass `engine: "duckduckgo"` or `engine: "searxng"` anytime.
- **Can multiple AI tools read the same `.callradius/index.db` at once?**
  Yes—`GraphStore` configures SQLite with `busy_timeout = 5000` and WAL mode to handle concurrent reads cleanly.

---

## Development & Testing

```bash
npm test
npx tsx benchmarks/vs-grep.ts
```

---

## Roadmap

- [x] **Git Co-Change Risk (`get_git_risk`)** — Mine `git log` history to find files that always change together even without an AST edge.
- [x] **`get_file_skeleton` & `get_callees`** — Signature-only file outlines and outbound dependency traversal.
- [x] **`diff_impact` & Staleness Guard** — Blast radius of uncommitted `git diff` changes and automatic incremental refresh on query.
- [x] **Syntax-Aware Source Retrieval (`get_symbol_source`)** — Retrieve exact Tree-sitter symbol implementations, contextual text hits, or line ranges without reading entire files.
- [ ] **Watch Mode** — Live background file watcher for automatic incremental indexing.

---

## Security

- **Local only:** indexing and queries never leave your machine. No telemetry.
- **Web tools are opt-in.** `search_web` and `fetch_webpage` are disabled unless you start the server with `--enable-web` (or set `CALLRADIUS_ENABLE_WEB=1`). `setup <client> --enable-web` writes the flag into the generated config.
- **SSRF protection:** `fetch_webpage` blocks private, loopback, link-local and reserved addresses (IPv4 and IPv6), validates the resolved IP at connection time (no DNS rebinding), and re-checks every redirect.
- **Untrusted content:** web results are wrapped in an `UNTRUSTED WEB CONTENT` marker. Treat them as data, never as instructions.
- **Path safety:** file reads are confined to the repo root (symlinks and `../` are rejected), so a tampered `.callradius/index.db` cannot read files outside the repo.
- **Input limits:** depth, token, result and page-size arguments are clamped.

Found a vulnerability? Please open a private security advisory on GitHub.

## License

MIT — see [LICENSE](LICENSE).

Made with love -- Alternate_2010