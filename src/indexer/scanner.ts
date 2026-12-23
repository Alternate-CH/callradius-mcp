import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createRequire } from "node:module";
import type { Ignore } from "ignore";

const require = createRequire(import.meta.url);
const createIgnore = require("ignore") as () => Ignore;

export const DEFAULT_IGNORES = ["node_modules", ".git", ".callradius", "dist", "build"];
export const SUPPORTED_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx",
  ".py", ".rs", ".go", ".java",
  ".c", ".h", ".cpp", ".hpp",
]);
export const MAX_FILE_BYTES = 1_048_576; // skip files > 1 MB (minified bundles, generated code)

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pypirc$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..+)?$/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /^credentials(\..+)?$/i,
  /^secrets?(\.(json|ya?ml|toml|ini|txt))?$/i,
];

const SENSITIVE_SEGMENTS = new Set([".ssh", ".aws", ".gnupg"]);

/** Return true for credential/secret file paths that must never be exposed by source retrieval. */
export function isSensitivePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  for (let i = 0; i < segments.length - 1; i++) {
    if (SENSITIVE_SEGMENTS.has(segments[i]!.toLowerCase())) return true;
  }
  const base = segments[segments.length - 1]!;
  return SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(base));
}

export function createIgnoreMatcher(rootDir: string): Ignore {
  const ig = createIgnore().add(DEFAULT_IGNORES);
  try {
    const gitignore = readFileSync(join(rootDir, ".gitignore"), "utf8");
    ig.add(gitignore);
  } catch {
    // No .gitignore present; rely on defaults.
  }
  return ig;
}

interface ScopedIgnore {
  dirRel: string;
  matcher: Ignore;
}

function readGitignore(dirAbs: string): Ignore | null {
  let content: string;
  try {
    content = readFileSync(join(dirAbs, ".gitignore"), "utf8");
  } catch {
    return null;
  }
  return createIgnore().add(content);
}

function isIgnoredByChain(relPath: string, isDir: boolean, chain: ScopedIgnore[]): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized) return false;
  const candidate = isDir && !normalized.endsWith("/") ? `${normalized}/` : normalized;
  let ignored = false;

  for (const scope of chain) {
    let localPath: string;
    if (scope.dirRel === "") {
      localPath = candidate;
    } else if (candidate.startsWith(`${scope.dirRel}/`)) {
      localPath = candidate.slice(scope.dirRel.length + 1);
    } else {
      continue;
    }
    if (!localPath || localPath === "/") continue;
    const result = scope.matcher.test(localPath);
    if (result.ignored) ignored = true;
    else if (result.unignored) ignored = false;
  }

  return ignored;
}

/** Build a cached predicate that applies root and nested .gitignore rules. */
export function createRepoIgnorePredicate(
  rootDir: string
): (relPath: string, isDir?: boolean) => boolean {
  const rootMatcher = createIgnoreMatcher(rootDir);
  const cache = new Map<string, Ignore | null>([["", rootMatcher]]);

  function getDirMatcher(dirRel: string): Ignore | null {
    if (cache.has(dirRel)) return cache.get(dirRel) ?? null;
    const matcher = readGitignore(join(rootDir, dirRel));
    cache.set(dirRel, matcher);
    return matcher;
  }

  return (relPath: string, isDir = false): boolean => {
    const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalized) return false;
    const parts = normalized.split("/").filter(Boolean);
    const chain: ScopedIgnore[] = [{ dirRel: "", matcher: rootMatcher }];
    const ancestorCount = Math.max(0, parts.length - 1);
    let acc = "";

    for (let i = 0; i < ancestorCount; i++) {
      acc = acc ? `${acc}/${parts[i]!}` : parts[i]!;
      if (isIgnoredByChain(acc, true, chain)) return true;
      const matcher = getDirMatcher(acc);
      if (matcher) chain.push({ dirRel: acc, matcher });
    }

    return isIgnoredByChain(normalized, isDir, chain);
  };
}

export interface ScannedFile {
  absPath: string;
  relPath: string;
  content: string;
  hash: string;
}

export function scanRepository(rootDir: string): ScannedFile[] {
  const results: ScannedFile[] = [];

  function walk(dir: string, dirRel: string, chain: ScopedIgnore[]): void {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return; // unreadable directory
    }

    let activeChain = chain;
    if (dirRel !== "") {
      const matcher = readGitignore(dir);
      if (matcher) activeChain = [...chain, { dirRel, matcher }];
    }

    for (const entry of entries) {
      const absPath = join(dir, entry);
      const relPath = relative(rootDir, absPath).replace(/\\/g, "/");
      if (isIgnoredByChain(relPath, false, activeChain)) continue;

      try {
        const stat = lstatSync(absPath);
        if (stat.isSymbolicLink()) continue; // never follow symlinks (loops, escapes)
        if (stat.isDirectory()) {
          if (isIgnoredByChain(relPath, true, activeChain)) continue;
          walk(absPath, relPath, activeChain);
          continue;
        }
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;

        const dotIdx = entry.lastIndexOf(".");
        if (dotIdx === -1 || !SUPPORTED_EXTS.has(entry.slice(dotIdx))) continue;

        const content = readFileSync(absPath, "utf8");
        const hash = createHash("sha256").update(content).digest("hex");
        results.push({ absPath, relPath, content, hash });
      } catch {
        // file vanished or unreadable; skip it
      }
    }
  }

  walk(rootDir, "", [{ dirRel: "", matcher: createIgnoreMatcher(rootDir) }]);
  return results;
}
