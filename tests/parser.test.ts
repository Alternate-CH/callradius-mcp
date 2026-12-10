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
});