import { execFileSync } from "node:child_process";

export interface CoChangeEntry {
  filePath: string;
  coChangeCount: number;
  confidence: number;
}

export interface GitRiskResult {
  filePath: string;
  totalCommits: number;
  coChanges: CoChangeEntry[];
  note?: string;
}

/**
 * Mine recent git history to find files that frequently change in the same
 * commits as `filePath` (implicit coupling not visible in static ASTs).
 */
export function getGitCoChanges(
  repoRoot: string,
  filePath: string,
  options: { maxCommits?: number; limit?: number } = {}
): GitRiskResult {
  const maxCommits = options.maxCommits ?? 200;
  const limit = options.limit ?? 15;
  const normalizedTarget = filePath.replace(/\\/g, "/");

  let raw: string;
  try {
    raw = execFileSync(
      "git",
      ["log", "--name-only", "--pretty=format:__COMMIT__", `-n`, String(maxCommits)],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }
    );
  } catch {
    return {
      filePath: normalizedTarget,
      totalCommits: 0,
      coChanges: [],
      note: "Git history unavailable (not a git repository or git not installed).",
    };
  }

  let totalCommits = 0;
  const counts = new Map<string, number>();

  for (const block of raw.split("__COMMIT__")) {
    const files = block
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/\\/g, "/"))
      .filter(Boolean);

    if (!files.includes(normalizedTarget)) continue;
    totalCommits++;

    for (const f of new Set(files)) {
      if (f === normalizedTarget) continue;
      counts.set(f, (counts.get(f) ?? 0) + 1);
    }
  }

  const coChanges: CoChangeEntry[] = Array.from(counts.entries())
    .map(([fp, count]) => ({
      filePath: fp,
      coChangeCount: count,
      confidence: Number((count / totalCommits).toFixed(2)),
    }))
    .sort((a, b) => b.coChangeCount - a.coChangeCount || a.filePath.localeCompare(b.filePath))
    .slice(0, limit);

  return { filePath: normalizedTarget, totalCommits, coChanges };
}
