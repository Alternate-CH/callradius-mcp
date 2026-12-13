import type { GraphStore } from "./store.js";
import { collectImpact, type ImpactHit } from "./impact.js";
import { runGit, toLines } from "./git.js";

export interface DiffImpactResult {
  baseRef: string;
  changedFiles: string[];
  impactedCount: number;
  impacted: ImpactHit[];
  note?: string;
}

const SAFE_REF = /^[a-zA-Z0-9._/~^-]+$/;

/** Changed paths, relative to repoRoot (matches how the index stores file paths). */
function gitDiffFiles(repoRoot: string, ref: string | null): string[] {
  const args = ["diff", "--relative", "--name-only", "--no-ext-diff", "--no-textconv"];
  if (ref) args.push(ref);
  args.push("--");
  return toLines(runGit(repoRoot, args));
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
      changedFiles = gitDiffFiles(repoRoot, baseRef);
    } else {
      // Staged + unstaged changes against HEAD (or the working tree if there is no HEAD yet)
      try {
        changedFiles = gitDiffFiles(repoRoot, "HEAD");
      } catch {
        changedFiles = gitDiffFiles(repoRoot, null);
      }
    }
  } catch {
    return {
      baseRef,
      changedFiles: [],
      impactedCount: 0,
      impacted: [],
      note: "Git diff unavailable (not a git repository, git not installed, or unknown ref).",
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
