#!/usr/bin/env node
import { Command } from "commander";
import { resolve } from "node:path";
import { indexRepository } from "../indexer/parser.js";
import { GraphStore } from "../graph/store.js";
import { collectImpact } from "../graph/impact.js";
import { startMcpServer } from "../mcp/server.js";
import { formatImpactTree } from "./formatters.js";
import { setupClient, type SupportedClient } from "./setup.js";
import { VERSION } from "../version.js";

const CLIENTS: SupportedClient[] = ["codex", "antigravity", "claude", "cursor", "vscode", "gemini"];

const program = new Command();
program
  .name("callradius-mcp")
  .description("Local-first codebase dependency graph CLI and MCP server")
  .version(VERSION);

program
  .command("index")
  .description("Index the repository into .callradius/index.db")
  .argument("[targetPath]", "Repository root path")
  .option("-c, --cwd <path>", "Repository root", ".")
  .action(async (targetPath: string | undefined, opts: { cwd: string }) => {
    const root = resolve(targetPath ?? opts.cwd);
    const store = new GraphStore(resolve(root, ".callradius", "index.db"));
    const stats = await indexRepository(root, store);
    console.log(`Indexed ${stats.indexed} files (skipped ${stats.skipped} unchanged).`);
    store.close();
  });

program
  .command("callers <targetId>")
  .description("List direct callers of a symbol or file node")
  .option("-c, --cwd <path>", "Repository root", ".")
  .action((targetId: string, opts: { cwd: string }) => {
    const store = new GraphStore(resolve(opts.cwd, ".callradius", "index.db"));
    console.log(JSON.stringify(store.findCallers(targetId), null, 2));
    store.close();
  });

program
  .command("impact <targetId>")
  .description("Show multi-hop blast radius for a symbol or file node")
  .option("-d, --depth <number>", "Max traversal depth", "2")
  .option("-c, --cwd <path>", "Repository root", ".")
  .option("--json", "Output raw JSON")
  .action((targetId: string, opts: { depth: string; cwd: string; json?: boolean }) => {
    const depth = Math.min(6, Math.max(1, Math.trunc(Number(opts.depth)) || 2));
    const store = new GraphStore(resolve(opts.cwd, ".callradius", "index.db"));
    const impact = collectImpact(store, targetId, depth);
    console.log(opts.json ? JSON.stringify(impact, null, 2) : formatImpactTree(targetId, impact));
    store.close();
  });

program
  .command("serve")
  .description("Start the MCP stdio server for coding agents")
  .option("-c, --cwd <path>", "Repository root", ".")
  .option("--enable-web", "Enable search_web and fetch_webpage tools (off by default)")
  .action(async (opts: { cwd: string; enableWeb?: boolean }) => {
    await startMcpServer(resolve(opts.cwd), opts.enableWeb ? { enableWeb: true } : {});
  });

program
  .command("setup <client>")
  .description(`Write MCP config for: ${CLIENTS.join(", ")}`)
  .option("-c, --cwd <path>", "Repository root", ".")
  .option("--enable-web", "Add --enable-web to the generated server config")
  .action((client: string, opts: { cwd: string; enableWeb?: boolean }) => {
    if (!CLIENTS.includes(client as SupportedClient)) {
      console.error(`Unsupported client "${client}". Choose one of: ${CLIENTS.join(", ")}`);
      process.exit(1);
    }
    const targetPath = setupClient(client as SupportedClient, opts.cwd, { enableWeb: Boolean(opts.enableWeb) });
    console.log(`\x1b[32m✓ Configured callradius for ${client} at ${targetPath}\x1b[0m`);
  });

program.parse();
