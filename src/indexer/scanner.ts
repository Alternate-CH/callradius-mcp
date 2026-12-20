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

export interface ScannedFile {
  absPath: string;
  relPath: string;
  content: string;
  hash: string;
}

export function scanRepository(rootDir: string): ScannedFile[] {
  const ig = createIgnoreMatcher(rootDir);

  const results: ScannedFile[] = [];

  function walk(dir: string): void {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return; // unreadable directory
    }

    for (const entry of entries) {
      const absPath = join(dir, entry);
      const relPath = relative(rootDir, absPath).replace(/\\/g, "/");
      if (ig.ignores(relPath)) continue;

      try {
        const stat = lstatSync(absPath);
        if (stat.isSymbolicLink()) continue; // never follow symlinks (loops, escapes)
        if (stat.isDirectory()) {
          if (ig.ignores(`${relPath}/`)) continue;
          walk(absPath);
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

  walk(rootDir);
  return results;
}
