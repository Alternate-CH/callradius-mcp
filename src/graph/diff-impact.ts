import { execFileSync } from "node:child_process";
import type { GraphStore } from "./store.js";
import { collectImpact, type ImpactHit } from "./impact.js";

export interface DiffImpactResult {
  baseRef: string;
  changedFiles: string[];
  impactedCount: number;
  impacted: ImpactHit[];
  note?: string;
}

const SAFE_REF = /^[a-zA-Z0-9._/~^-]+$/;

function gitDiffFiles(repoRoot: string, args: string[]): string[] {
  const out = execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return out
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\\/g, "/"))
    .filter(Boolean);
}

/**
 * Compute the combined blast radius of uncommitted changes (or changes since `baseRef`).
 */
export function getDiffImpact(
  repoRoot: string,
  store: GraphStore,
  options: { baseRef?: string; maxDepth?: number } = {}
): DiffImpactResult {
  const maxDepth = options.maxDepth ?? 2;
  const baseRef = options.baseRef?.trim() || "HEAD";

  if (baseRef.startsWith("-") || !SAFE_REF.test(baseRef)) {
    throw new Error(`Invalid git ref: ${baseRef}`);
  }

  let changedFiles: string[];
  try {
    if (options.baseRef) {
      changedFiles = gitDiffFiles(repoRoot, ["diff", "--name-only", baseRef]);
    } else {
      // Combine unstaged + staged changes against HEAD (or working tree if no HEAD yet)
      try {
        changedFiles = gitDiffFiles(repoRoot, ["diff", "--name-only", "HEAD"]);
      } catch {
        changedFiles = gitDiffFiles(repoRoot, ["diff", "--name-only"]);
      }
    }
  } catch {
    return {
      baseRef,
      changedFiles: [],
      impactedCount: 0,
      impacted: [],
      note: "Git diff unavailable (not a git repository or git not installed).",
    };
  }

  const uniqueFiles = Array.from(new Set(changedFiles));
  const seenHits = new Set<string>();
  const impacted: ImpactHit[] = [];

  for (const filePath of uniqueFiles) {
    for (const hit of collectImpact(store, filePath, maxDepth)) {
      const key = `${hit.caller}->${hit.target}:${hit.line}`;
      if (seenHits.has(key)) continue;
      seenHits.add(key);
      impacted.push(hit);
    }
  }

  impacted.sort((a, b) => a.depth - b.depth || a.caller.localeCompare(b.caller));

  return {
    baseRef,
    changedFiles: uniqueFiles,
    impactedCount: impacted.length,
    impacted,
  };
}
