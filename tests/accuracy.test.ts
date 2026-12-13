import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GraphStore } from "../src/graph/store.js";
import { collectImpact } from "../src/graph/impact.js";
import { indexRepository } from "../src/indexer/parser.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("edge confidence, callees, and file skeleton", () => {
  it("distinguishes exact imported calls from heuristic member calls", async () => {
    const repo = mkdtempSync(join(tmpdir(), "callradius-acc-"));
    tempDirs.push(repo);
    mkdirSync(join(repo, "src"), { recursive: true });

    writeFileSync(
      join(repo, "src", "auth.ts"),
      `export function verifyToken(t: string): boolean { return t.length > 0; }\n`
    );
    writeFileSync(
      join(repo, "src", "app.ts"),
      `import { verifyToken as check } from "./auth.js";\n` +
        `export function handle(svc: { validate: () => void }, tok: string) {\n` +
        `  svc.validate();\n` +
        `  return check(tok);\n` +
        `}\n`
    );

    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const callers = store.findCallers("src/auth.ts#verifyToken");
    expect(callers).toHaveLength(1);
    expect(callers[0]).toMatchObject({
      sourceId: "src/app.ts#handle",
      type: "CALLS",
      confidence: "exact",
    });

    const callees = store.findCallees("src/app.ts#handle");
    expect(callees).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ targetId: "validate", confidence: "heuristic" }),
        expect.objectContaining({ targetId: "src/auth.ts#verifyToken", confidence: "exact" }),
      ])
    );

    const skeleton = store.getFileSkeleton("src/app.ts");
    expect(skeleton).toEqual([
      { id: "src/app.ts#handle", symbol: "handle", kind: "function", line: 2, exported: true },
    ]);

    const impact = collectImpact(store, "src/auth.ts#verifyToken", 2);
    expect(impact[0]?.confidence).toBe("exact");

    store.close();
  });
});
