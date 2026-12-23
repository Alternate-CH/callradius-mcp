import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphStore } from "../src/graph/store.js";
import { indexRepository } from "../src/indexer/parser.js";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "callradius-parser-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("indexRepository", () => {
  it("resolves relative ESM imports to full node IDs and skips unchanged files", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "math.ts"),
      `export function add(a: number, b: number): number { return a + b; }\n`
    );
    writeFileSync(
      join(repo, "src", "service.ts"),
      `import { add } from "./math.js";\nexport function computeTotal(): number { return add(2, 3); }\n`
    );

    const store = new GraphStore(join(repo, ".callradius", "index.db"));

    const first = await indexRepository(repo, store);
    expect(first).toEqual({ indexed: 2, skipped: 0 });

    const callers = store.findCallers("src/math.ts#add");
    expect(callers).toHaveLength(1);
    expect(callers[0]?.sourceId).toBe("src/service.ts#computeTotal");
    expect(callers[0]?.type).toBe("CALLS");

    const second = await indexRepository(repo, store);
    expect(second).toEqual({ indexed: 0, skipped: 2 });

    store.close();
  });

  it("extracts class methods, inheritance, and arrow functions", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "classes.ts"),
      `class Base {}\nexport class Derived extends Base {\n  run() { helper(); }\n}\nexport const handler = () => helper();\nfunction helper() {}\n`
    );

    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    expect(await indexRepository(repo, store)).toEqual({ indexed: 1, skipped: 0 });

    const baseCallers = store.findCallers("src/classes.ts#Base");
    const runNodes = store.searchSymbols("run").map((node) => ({ id: node.id, kind: node.kind }));
    const handlerNodes = store.searchSymbols("handler").map((node) => ({ id: node.id, kind: node.kind }));
    store.close();

    expect(baseCallers).toContainEqual({
      sourceId: "src/classes.ts#Derived",
      type: "EXTENDS",
      line: 2,
      confidence: "exact",
    });
    expect(runNodes).toEqual([
      { id: "src/classes.ts#Derived.run", kind: "method" },
    ]);
    expect(handlerNodes).toEqual([
      { id: "src/classes.ts#handler", kind: "function" },
    ]);
  });

  it("indexes TypeScript interfaces, type aliases, and ordinary variables", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "types.ts"),
      `export interface User { name: string; }\nexport type UserId = string;\nexport const version = 1;\n`
    );
    const store = new GraphStore(join(repo, ".callradius", "index.db"));

    await indexRepository(repo, store);
    expect(store.getFileSkeleton("src/types.ts")).toEqual([
      { id: "src/types.ts#User", symbol: "User", kind: "interface", line: 1, exported: true },
      { id: "src/types.ts#UserId", symbol: "UserId", kind: "type", line: 2, exported: true },
      { id: "src/types.ts#version", symbol: "version", kind: "variable", line: 3, exported: true },
    ]);
    store.close();
  });

  it("resolves default function, class, and anonymous exports through a barrel", async () => {
    const repo = makeTempRepo();
    writeFileSync(join(repo, "src", "default-function.ts"), `export default function makeValue() { return 1; }\n`);
    writeFileSync(join(repo, "src", "default-class.ts"), `export default class Value {}\n`);
    writeFileSync(join(repo, "src", "default-anonymous.ts"), `export default () => 1;\n`);
    writeFileSync(
      join(repo, "src", "index.ts"),
      `export { default as makeValue } from "./default-function.js";\n` +
        `export { default as Value } from "./default-class.js";\n` +
        `export { default as anonymous } from "./default-anonymous.js";\n`
    );
    writeFileSync(
      join(repo, "src", "app.ts"),
      `import { makeValue } from "./index.js";\n` +
        `import { Value } from "./index.js";\n` +
        `import { anonymous } from "./index.js";\n` +
        `export function boot() { makeValue(); new Value(); anonymous(); }\n`
    );
    const store = new GraphStore(join(repo, ".callradius", "index.db"));

    await indexRepository(repo, store);
    expect(store.findCallees("src/app.ts#boot").map((edge) => edge.targetId)).toEqual(
      expect.arrayContaining([
        "src/default-function.ts#makeValue",
        "src/default-class.ts#Value",
        "src/default-anonymous.ts#default",
      ])
    );
    store.close();
  });

  it("qualifies Python methods and keeps nested functions private", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "service.py"),
      `class Worker:\n    def run(self):\n        def local():\n            return 3\n        self.helper()\n        return local()\n    def helper(self):\n        return 1\n\ndef outer():\n    def nested():\n        return 2\n    return nested()\n`
    );
    const store = new GraphStore(join(repo, ".callradius", "index.db"));

    await indexRepository(repo, store);
    expect(store.getFileSkeleton("src/service.py")).toEqual([
      { id: "src/service.py#Worker", symbol: "Worker", kind: "class", line: 1, exported: true },
      { id: "src/service.py#Worker.run", symbol: "Worker.run", kind: "method", line: 2, exported: false },
      { id: "src/service.py#Worker.run.local", symbol: "Worker.run.local", kind: "function", line: 3, exported: false },
      { id: "src/service.py#Worker.helper", symbol: "Worker.helper", kind: "method", line: 7, exported: false },
      { id: "src/service.py#outer", symbol: "outer", kind: "function", line: 10, exported: true },
      { id: "src/service.py#outer.nested", symbol: "outer.nested", kind: "function", line: 11, exported: false },
    ]);
    expect(store.findCallees("src/service.py#Worker.run")).toContainEqual(
      expect.objectContaining({ targetId: "src/service.py#Worker.helper", confidence: "exact" })
    );
    expect(store.findCallees("src/service.py#Worker.run")).toContainEqual(
      expect.objectContaining({ targetId: "src/service.py#Worker.run.local", confidence: "exact" })
    );
    expect(store.findCallees("src/service.py#outer")).toContainEqual(
      expect.objectContaining({ targetId: "src/service.py#outer.nested", confidence: "exact" })
    );
    store.close();
  });
});