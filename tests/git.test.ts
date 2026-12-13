import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphStore } from "../src/graph/store.js";
import { getDiffImpact } from "../src/graph/diff-impact.js";
import { getGitCoChanges } from "../src/graph/git-risk.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: "ignore" }
  );
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "callradius-git-"));
  dirs.push(root);
  git(root, "init", "-q");
  return root;
}

function write(root: string, rel: string, content: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
}

describe("getDiffImpact", () => {
  it("returns paths relative to a repo subfolder", () => {
    const top = makeRepo();
    write(top, "sub/src/a.ts", "export const a = 1;\n");
    git(top, "add", "-A");
    git(top, "commit", "-qm", "init");
    write(top, "sub/src/a.ts", "export const a = 2;\n");

    const sub = join(top, "sub");
    const store = new GraphStore(join(top, "index.db"));
    const result = getDiffImpact(sub, store);
    expect(result.changedFiles).toEqual(["src/a.ts"]);
    store.close();
  });

  it("rejects option-like and malformed refs", () => {
    const root = makeRepo();
    const store = new GraphStore(join(root, "index.db"));
    expect(() => getDiffImpact(root, store, { baseRef: "--output=x" })).toThrow();
    expect(() => getDiffImpact(root, store, { baseRef: "a b" })).toThrow();
    store.close();
  });

  it("degrades gracefully outside a git repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "callradius-nogit-"));
    dirs.push(dir);
    const store = new GraphStore(join(dir, "index.db"));
    const result = getDiffImpact(dir, store, { baseRef: "HEAD" });
    expect(result.changedFiles).toEqual([]);
    expect(result.note).toBeTruthy();
    store.close();
  });
});

describe("getGitCoChanges", () => {
  it("counts co-changes and skips mass-change commits", () => {
    const root = makeRepo();
    write(root, "a.ts", "1");
    write(root, "b.ts", "1");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "c1");

    write(root, "a.ts", "2");
    write(root, "b.ts", "2");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "c2");

    for (let i = 0; i < 60; i++) write(root, `bulk/f${i}.ts`, "x");
    write(root, "a.ts", "3");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "mass");

    const result = getGitCoChanges(root, "a.ts");
    expect(result.totalCommits).toBe(2);
    expect(result.skippedLargeCommits).toBe(1);
    expect(result.coChanges).toEqual([{ filePath: "b.ts", coChangeCount: 2, confidence: 1 }]);
  });
});
