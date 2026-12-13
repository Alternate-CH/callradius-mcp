import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInside } from "../src/util/paths.js";
import { GraphStore } from "../src/graph/store.js";
import { packContext } from "../src/graph/packer.js";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "callradius-paths-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("resolveInside", () => {
  it("allows files inside the root", () => {
    const root = tmp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "x");
    expect(resolveInside(root, "src/a.ts")).not.toBeNull();
  });

  it("rejects traversal, absolute paths and NUL bytes", () => {
    const root = tmp();
    writeFileSync(join(root, "a.ts"), "x");
    expect(resolveInside(root, "../a.ts")).toBeNull();
    expect(resolveInside(root, "/etc/passwd")).toBeNull();
    expect(resolveInside(root, "a.ts\0.png")).toBeNull();
    expect(resolveInside(root, "")).toBeNull();
  });

  it("rejects symlinks that escape the root", () => {
    const root = tmp();
    const outside = tmp();
    writeFileSync(join(outside, "secret.txt"), "SECRET");
    try {
      symlinkSync(join(outside, "secret.txt"), join(root, "link.ts"));
    } catch {
      return; // symlinks need extra privileges on some Windows setups; nothing to test there
    }
    expect(resolveInside(root, "link.ts")).toBeNull();
  });
});

describe("packContext with a tampered index", () => {
  it("never reads files outside the repo", () => {
    const base = tmp();
    const root = join(base, "repo");
    mkdirSync(root);
    writeFileSync(join(base, "outside.txt"), "TOP_SECRET_VALUE");

    const store = new GraphStore(join(base, "index.db"));
    store.replaceFileGraph(
      "../outside.txt",
      "h",
      [{ id: "../outside.txt#evil", filePath: "../outside.txt", symbol: "evil", kind: "function", line: 1, exported: true }],
      []
    );

    const packed = packContext(root, store, "../outside.txt#evil", { maxTokens: 2000 });
    expect(packed.text).not.toContain("TOP_SECRET_VALUE");
    expect(packed.text).toContain("[file unavailable]");
    store.close();
  });
});
