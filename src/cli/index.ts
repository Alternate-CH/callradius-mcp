#!/usr/bin/env node
import { indexRepository } from "../indexer/parser.js";
import { Command } from "commander";
import { resolve } from "node:path";
import { GraphStore } from "../graph/store.js";
import { collectImpact, startMcpServer } from "../mcp/server.js";
import { formatImpactTree } from "./formatters.js";
import { setupClient, type SupportedClient } from "./setup.js";

const program = new Command();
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
  .name("callradius-mcp")
  .description("Local-first codebase dependency graph CLI and MCP server")
  .version("0.1.0");

program
  .command("callers <targetId>")
  .description("List direct callers of a symbol or file node")
  .option("-c, --cwd <path>", "Repository root", ".")
  .action((targetId: string, opts: { cwd: string }) => {
    const store = new GraphStore(resolve(opts.cwd, ".callradius", "index.db"));
    const callers = store.findCallers(targetId);
    console.log(JSON.stringify(callers, null, 2));
    store.close();
  });
program
  .command("serve")
  .description("Start the MCP stdio server for coding agents")
  .option("-c, --cwd <path>", "Repository root", ".")
  .action(async (opts: { cwd: string }) => {
    await startMcpServer(resolve(opts.cwd));
  });
program
  .command("impact <targetId>")
  .description("Show multi-hop blast radius for a symbol or file node")
  .option("-d, --depth <number>", "Max traversal depth", "2")
  .option("-c, --cwd <path>", "Repository root", ".")
  .option("--json", "Output raw JSON")
  .action((targetId: string, opts: { depth: string; cwd: string; json?: boolean }) => {
    const store = new GraphStore(resolve(opts.cwd, ".callradius", "index.db"));
    const impact = collectImpact(store, targetId, Number(opts.depth));
    if (opts.json) {
      console.log(JSON.stringify(impact, null, 2));
    } else {
      console.log(formatImpactTree(targetId, impact));
    }
    store.close();
  });
  const CLIENTS: SupportedClient[] = ["codex", "antigravity", "claude", "cursor", "vscode", "gemini"];

program
  .command("setup <client>")
  .description(`Write MCP config for: ${CLIENTS.join(", ")}`)
  .option("-c, --cwd <path>", "Repository root", ".")
  .action((client: string, opts: { cwd: string }) => {
    if (!CLIENTS.includes(client as SupportedClient)) {
      console.error(`Unsupported client "${client}". Choose one of: ${CLIENTS.join(", ")}`);
      process.exit(1);
    }
    const targetPath = setupClient(client as SupportedClient, opts.cwd);
    console.log(`\x1b[32m✓ Configured callradius for ${client} at ${targetPath}\x1b[0m`);
  });

program.parse();