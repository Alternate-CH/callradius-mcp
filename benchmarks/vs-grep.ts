import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { GraphStore } from "../src/graph/store.js";
import { packContext } from "../src/graph/packer.js";
import { indexRepository } from "../src/indexer/parser.js";
import { scanRepository } from "../src/indexer/scanner.js";

const targetId = process.argv[2] ?? "src/graph/store.ts#GraphStore";
const repoRoot = resolve(process.argv[3] ?? ".");
const symbol = targetId.includes("#") ? targetId.split("#")[1]! : targetId;

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

async function runBenchmark(): Promise<void> {
  // Ensure index is warm (mirrors real MCP server usage)
  const store = new GraphStore(resolve(repoRoot, ".callradius", "index.db"));
  await indexRepository(repoRoot, store);

  // 1. Naive grep + full-file read simulation (what agents do without a graph)
  const grepStart = performance.now();
  const files = scanRepository(repoRoot);
  let grepChars = 0;
  let matchedFiles = 0;

  for (const file of files) {
    if (file.content.includes(symbol)) {
      matchedFiles++;
      grepChars += file.content.length;
    }
  }
  const grepMs = performance.now() - grepStart;
  const grepTokens = estimateTokens("x".repeat(grepChars));

  // 2. callradius-mcp pack_context
  const repoStart = performance.now();
  const packed = packContext(repoRoot, store, targetId, { maxTokens: 2000, maxDepth: 2 });
  const repoMs = performance.now() - repoStart;

  store.close();

  const savingsPct =
    grepTokens > 0 ? (((grepTokens - packed.usedTokens) / grepTokens) * 100).toFixed(1) : "0.0";

  console.log(`\nBenchmark Target: ${targetId} (${files.length} files scanned)\n`);
  console.table([
    {
      Method: "Naive grep + file reads",
      "Latency (ms)": grepMs.toFixed(2),
      "Files / Slices": `${matchedFiles} full files`,
      "Tokens Returned": grepTokens,
    },
    {
      Method: "callradius-mcp (pack_context)",
      "Latency (ms)": repoMs.toFixed(2),
      "Files / Slices": `${packed.included} slices`,
      "Tokens Returned": packed.usedTokens,
    },
  ]);

  console.log(`Token reduction: ${savingsPct}%\n`);
}

runBenchmark();