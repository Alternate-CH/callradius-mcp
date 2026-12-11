import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { resolve } from "node:path";
import { GraphStore } from "../graph/store.js";
import { packContext } from "../graph/packer.js";
import { fetchWebPage, searchWeb, type SearchEngine } from "./web-search.js";
import { indexRepository } from "../indexer/parser.js";

const SEARCH_ENGINES: SearchEngine[] = [
  "auto",
  "github",
  "wikipedia",
  "duckduckgo",
  "searxng",
];

function isSearchEngine(value: unknown): value is SearchEngine {
  return typeof value === "string" && SEARCH_ENGINES.some((engine) => engine === value);
}

export function collectImpact(
  store: GraphStore,
  rootId: string,
  maxDepth = 2
): Array<{ target: string; caller: string; type: string; line: number; depth: number }> {
  const visited = new Set<string>([rootId]);
  const queue: Array<{ id: string; depth: number }> = [{ id: rootId, depth: 0 }];
  const hits: Array<{ target: string; caller: string; type: string; line: number; depth: number }> = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;

    for (const edge of store.findCallers(current.id)) {
      hits.push({
        target: current.id,
        caller: edge.sourceId,
        type: edge.type,
        line: edge.line,
        depth: current.depth + 1,
      });
      if (!visited.has(edge.sourceId)) {
        visited.add(edge.sourceId);
        queue.push({ id: edge.sourceId, depth: current.depth + 1 });
      }
    }
  }

  return hits;
}

export async function startMcpServer(repoRoot: string): Promise<void> {
  const dbPath = resolve(repoRoot, ".callradius", "index.db");
  const store = new GraphStore(dbPath);

  const server = new Server(
    { name: "callradius-mcp", version: "0.1.0" },
    { capabilities: { tools: {}, logging: {} } }
  );

  server.oninitialized = () => {
    void server.sendLoggingMessage({
      level: "info",
      data: `Successfully connected callradius-mcp (repo: ${repoRoot})`,
    });
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "find_callers",
        description: "Find direct callers or importers of a symbol ID (e.g. src/auth.ts#verifyToken).",
        inputSchema: {
          type: "object",
          properties: {
            targetId: { type: "string", description: "Symbol or file node ID" },
          },
          required: ["targetId"],
        },
      },
      {
        name: "get_impact",
        description: "Trace multi-hop blast radius (callers of callers) for a symbol or file.",
        inputSchema: {
          type: "object",
          properties: {
            targetId: { type: "string", description: "Symbol or file node ID" },
            maxDepth: { type: "number", description: "Traversal depth (default: 2)" },
          },
          required: ["targetId"],
        },
      },
      {
        name: "pack_context",
        description:
          "Pack the highest-priority impacted code slices into a strict token budget.",
        inputSchema: {
          type: "object",
          properties: {
            targetId: { type: "string", description: "Symbol or file node ID" },
            maxTokens: { type: "number", description: "Token budget (default: 2000)" },
            maxDepth: { type: "number", description: "Max traversal depth (default: 2)" },
          },
          required: ["targetId"],
        },
      },
      {
        name: "search_web",
        description: "Search the web using a selectable provider (auto, github, wikipedia, duckduckgo, searxng).",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query" },
            engine: {
              type: "string",
              enum: SEARCH_ENGINES,
              description: "Search engine to use (default: auto)",
            },
            limit: { type: "number", description: "Max results (default: 5)" },
          },
          required: ["query"],
        },
      },
      {
        name: "fetch_webpage",
        description: "Fetch and extract clean text from a URL (truncated to fit local model context).",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", description: "HTTP/HTTPS URL to read" },
            maxChars: { type: "number", description: "Max characters to return (default: 4000)" },
          },
          required: ["url"],
        },
      },
      {
        name: "search_symbols",
        description: "Search indexed functions, classes, and files by partial name to find exact targetIds.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Partial symbol or file name" },
            limit: { type: "number", description: "Max results (default: 20)" },
          },
          required: ["query"],
        },
      },
      {
        name: "get_repo_map",
        description: "Get a compact architectural map of the repo's most-referenced files and exports.",
        inputSchema: {
          type: "object",
          properties: {
            limit: { type: "number", description: "Max entries (default: 25)" },
          },
        },
      },
      {
        name: "reindex_repo",
        description: "Incrementally re-index changed files in the repository into SQLite.",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const targetId = String(args?.targetId ?? "");

    if (
      ["find_callers", "get_impact", "pack_context"].includes(name) &&
      !targetId
    ) {
      return {
        isError: true,
        content: [{ type: "text", text: "Missing required argument: targetId" }],
      };
    }

    if (name === "find_callers") {
      const callers = store.findCallers(targetId);
      return {
        content: [{ type: "text", text: JSON.stringify(callers, null, 2) }],
      };
    }

    if (name === "get_impact") {
      const maxDepth = typeof args?.maxDepth === "number" ? args.maxDepth : 2;
      const impact = collectImpact(store, targetId, maxDepth);
      return {
        content: [{ type: "text", text: JSON.stringify(impact, null, 2) }],
      };
    }

    if (name === "pack_context") {
      const maxTokens = typeof args?.maxTokens === "number" ? args.maxTokens : 2000;
      const maxDepth = typeof args?.maxDepth === "number" ? args.maxDepth : 2;
      const packed = packContext(repoRoot, store, targetId, { maxTokens, maxDepth });
      return {
        content: [{ type: "text", text: packed.text }],
      };
    }
    if (name === "search_web") {
      const query = String(args?.query ?? "");
      const limit = typeof args?.limit === "number" ? args.limit : 5;
      if (!query) {
        return {
          isError: true,
          content: [{ type: "text", text: "Missing required argument: query" }],
        };
      }
      const engineArg = args?.engine;
      if (engineArg !== undefined && !isSearchEngine(engineArg)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid engine. Expected one of: ${SEARCH_ENGINES.join(", ")}`,
            },
          ],
        };
      }
      const results = await searchWeb(query, limit, engineArg);
      return {
        content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
      };
    }

    if (name === "fetch_webpage") {
      const url = String(args?.url ?? "");
      const maxChars = typeof args?.maxChars === "number" ? args.maxChars : 4000;
      if (!url) {
        return {
          isError: true,
          content: [{ type: "text", text: "Missing required argument: url" }],
        };
      }
      const text = await fetchWebPage(url, maxChars);
      return {
        content: [{ type: "text", text: text }],
      };
    }

    if (name === "search_symbols") {
      const query = String(args?.query ?? "");
      if (!query) {
        return {
          isError: true,
          content: [{ type: "text", text: "Missing required argument: query" }],
        };
      }
      const limit = typeof args?.limit === "number" ? args.limit : 20;
      const matches = store.searchSymbols(query, limit);
      return {
        content: [{ type: "text", text: JSON.stringify(matches, null, 2) }],
      };
    }

    if (name === "get_repo_map") {
      const limit = typeof args?.limit === "number" ? args.limit : 25;
      const map = store.getRepoMap(limit);
      return {
        content: [{ type: "text", text: JSON.stringify(map, null, 2) }],
      };
    }

    if (name === "reindex_repo") {
      const stats = await indexRepository(repoRoot, store);
      return {
        content: [
          {
            type: "text",
            text: `Indexed ${stats.indexed} files (skipped ${stats.skipped} unchanged).`,
          },
        ],
      };
    }

    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
    };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  process.on("SIGINT", () => {
    store.close();
    process.exit(0);
  });
}
