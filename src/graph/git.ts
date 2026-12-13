import { execFileSync } from "node:child_process";

/**
 * Run git with hardened settings.
 * A downloaded repo can ship a malicious .git/config (e.g. core.fsmonitor) that makes git
 * execute programs; these overrides neutralize the usual vectors. Callers still pass
 * --no-ext-diff / --no-textconv where relevant.
 */
const SAFE_GIT_CONFIG = [
  "-c", "core.fsmonitor=false",
  "-c", "core.quotepath=false",
  "-c", "log.showSignature=false",
];

export function runGit(repoRoot: string, args: string[], maxBuffer = 4 * 1024 * 1024): string {
  return execFileSync("git", [...SAFE_GIT_CONFIG, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer,
    timeout: 15_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
}

export function toLines(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\\/g, "/"))
    .filter(Boolean);
}
