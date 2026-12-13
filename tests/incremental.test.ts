import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphStore } from "../src/graph/store.js";
import { indexRepository } from "../src/indexer/parser.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("incremental re-indexing", () => {
  it("keeps callers of a symbol after its own file is edited and re-indexed", async () => {
    const repo = mkdtempSync(join(tmpdir(), "callradius-inc-"));
    dirs.push(repo);
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "auth.ts"), `export function verifyToken(t: string): boolean { return t.length > 0; }\n`);
    writeFileSync(
      join(repo, "src", "app.ts"),
      `import { verifyToken } from "./auth.js";\nexport function handle(t: string) { return verifyToken(t); }\n`
    );

    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);
    expect(store.findCallers("src/auth.ts#verifyToken")).toHaveLength(1);

    // Edit ONLY the callee's file; the caller file is unchanged and will be skipped.
    appendFileSync(join(repo, "src", "auth.ts"), `// edited\n`);
    const stats = await indexRepository(repo, store);
    expect(stats.indexed).toBe(1);

    const callers = store.findCallers("src/auth.ts#verifyToken");
    expect(callers).toHaveLength(1);
    expect(callers[0]?.sourceId).toBe("src/app.ts#handle");
    store.close();
  });

  it("drops outgoing edges of a re-indexed file that no longer exist", async () => {
    const repo = mkdtempSync(join(tmpdir(), "callradius-inc2-"));
    dirs.push(repo);
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "auth.ts"), `export function verifyToken(t: string): boolean { return true; }\n`);
    writeFileSync(
      join(repo, "src", "app.ts"),
      `import { verifyToken } from "./auth.js";\nexport function handle(t: string) { return verifyToken(t); }\n`
    );
    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);
    expect(store.findCallers("src/auth.ts#verifyToken")).toHaveLength(1);

    writeFileSync(join(repo, "src", "app.ts"), `export function handle(t: string) { return t; }\n`);
    await indexRepository(repo, store);
    expect(store.findCallers("src/auth.ts#verifyToken")).toHaveLength(0);
    store.close();
  });
});
