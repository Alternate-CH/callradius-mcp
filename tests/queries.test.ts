import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphStore } from "../src/graph/store.js";
import { collectImpact } from "../src/mcp/server.js";

const tempDirs: string[] = [];

function createTestStore(): GraphStore {
  const dir = mkdtempSync(join(tmpdir(), "callradius-queries-"));
  tempDirs.push(dir);
  return new GraphStore(join(dir, "index.db"));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("collectImpact", () => {
  it("traces multi-hop callers and safely handles cycles", () => {
    const store = createTestStore();

    store.replaceFileGraph(
      "src/a.ts",
      "h1",
      [{ id: "src/a.ts#fnA", filePath: "src/a.ts", symbol: "fnA", kind: "function", line: 1, exported: true }],
      [{ sourceId: "src/a.ts#fnA", targetId: "src/c.ts#fnC", type: "CALLS", line: 2 }]
    );
    store.replaceFileGraph(
      "src/b.ts",
      "h2",
      [{ id: "src/b.ts#fnB", filePath: "src/b.ts", symbol: "fnB", kind: "function", line: 1, exported: true }],
      [{ sourceId: "src/b.ts#fnB", targetId: "src/a.ts#fnA", type: "CALLS", line: 2 }]
    );
    store.replaceFileGraph(
      "src/c.ts",
      "h3",
      [{ id: "src/c.ts#fnC", filePath: "src/c.ts", symbol: "fnC", kind: "function", line: 1, exported: true }],
      [{ sourceId: "src/c.ts#fnC", targetId: "src/b.ts#fnB", type: "CALLS", line: 2 }]
    );

    const hop1 = collectImpact(store, "src/a.ts#fnA", 1);
    expect(hop1.map((h) => h.caller)).toEqual(["src/b.ts#fnB"]);

    const hop2 = collectImpact(store, "src/a.ts#fnA", 2);
    expect(hop2.map((h) => h.caller)).toEqual(["src/b.ts#fnB", "src/c.ts#fnC"]);

    // Depth 5 should terminate cleanly despite the a -> c -> b -> a cycle
    const hop5 = collectImpact(store, "src/a.ts#fnA", 5);
    expect(hop5.length).toBeGreaterThanOrEqual(2);

    store.close();
  });
});

describe("GraphStore search queries", () => {
  it("treats SQL LIKE wildcard characters in symbol queries literally", () => {
    const store = createTestStore();
    store.replaceFileGraph(
      "src/symbols.ts",
      "h1",
      [
        { id: "src/symbols.ts#percent%name", filePath: "src/symbols.ts", symbol: "percent%name", kind: "function", line: 1, exported: true },
        { id: "src/symbols.ts#under_score", filePath: "src/symbols.ts", symbol: "under_score", kind: "function", line: 2, exported: true },
        { id: "src/symbols.ts#back\\slash", filePath: "src/symbols.ts", symbol: "back\\slash", kind: "function", line: 3, exported: true },
        { id: "src/symbols.ts#plain", filePath: "src/symbols.ts", symbol: "plain", kind: "function", line: 4, exported: true },
      ],
      []
    );

    expect(store.searchSymbols("%").map((node) => node.symbol)).toEqual(["percent%name"]);
    expect(store.findNodesForSource("_").map((node) => node.symbol)).toEqual(["under_score"]);
    expect(store.searchSymbols("\\").map((node) => node.symbol)).toEqual(["back\\slash"]);
    store.close();
  });

  it("searches symbols and IDs with exported results first and respects the limit", () => {
    const store = createTestStore();
    store.replaceFileGraph(
      "src/a.ts",
      "h1",
      [{ id: "src/a.ts#calculate", filePath: "src/a.ts", symbol: "calculate", kind: "function", line: 9, exported: true }],
      []
    );
    store.replaceFileGraph(
      "src/b.ts",
      "h2",
      [{ id: "src/b.ts#calculateTax", filePath: "src/b.ts", symbol: "calculateTax", kind: "function", line: 3, exported: true }],
      []
    );
    store.replaceFileGraph(
      "src/c.ts",
      "h3",
      [{ id: "src/c.ts#calculateInternal", filePath: "src/c.ts", symbol: "calculateInternal", kind: "function", line: 1, exported: false }],
      []
    );

    expect(store.searchSymbols("calculate", 2).map((node) => node.id)).toEqual([
      "src/b.ts#calculateTax",
      "src/a.ts#calculate",
    ]);
    expect(store.searchSymbols("src/c.ts#calculateInternal").map((node) => node.id)).toEqual([
      "src/c.ts#calculateInternal",
    ]);

    store.close();
  });

  it("returns exported nodes ordered by incoming edge count and respects the limit", () => {
    const store = createTestStore();
    store.replaceFileGraph(
      "src/a.ts",
      "h1",
      [{ id: "src/a.ts#root", filePath: "src/a.ts", symbol: "root", kind: "function", line: 1, exported: true }],
      []
    );
    store.replaceFileGraph(
      "src/b.ts",
      "h2",
      [{ id: "src/b.ts#leaf", filePath: "src/b.ts", symbol: "leaf", kind: "function", line: 1, exported: true }],
      [{ sourceId: "src/b.ts#leaf", targetId: "src/a.ts#root", type: "CALLS", line: 2 }]
    );
    store.replaceFileGraph(
      "src/c.ts",
      "h3",
      [{ id: "src/c.ts#internal", filePath: "src/c.ts", symbol: "internal", kind: "function", line: 1, exported: false }],
      [
        { sourceId: "src/c.ts#internal", targetId: "src/a.ts#root", type: "CALLS", line: 2 },
        { sourceId: "src/c.ts#internal", targetId: "src/b.ts#leaf", type: "CALLS", line: 3 },
      ]
    );

    expect(store.getRepoMap()).toEqual([
      { id: "src/a.ts#root", kind: "function", incomingEdges: 2 },
      { id: "src/b.ts#leaf", kind: "function", incomingEdges: 1 },
    ]);
    expect(store.getRepoMap(1)).toEqual([
      { id: "src/a.ts#root", kind: "function", incomingEdges: 2 },
    ]);

    store.close();
  });
});