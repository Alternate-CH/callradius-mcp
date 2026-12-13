import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createRequire } from "node:module";
import type { Ignore } from "ignore";

const require = createRequire(import.meta.url);
const createIgnore = require("ignore") as () => Ignore;

const DEFAULT_IGNORES = ["node_modules", ".git", ".callradius", "dist", "build"];
const SUPPORTED_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx",
  ".py", ".rs", ".go", ".java",
  ".c", ".h", ".cpp", ".hpp",
]);
const MAX_FILE_BYTES = 1_048_576; // skip files > 1 MB (minified bundles, generated code)

export interface ScannedFile {
  absPath: string;
  relPath: string;
  content: string;
  hash: string;
}

export function scanRepository(rootDir: string): ScannedFile[] {
  const ig = createIgnore().add(DEFAULT_IGNORES);
  try {
    const gitignore = readFileSync(join(rootDir, ".gitignore"), "utf8");
    ig.add(gitignore);
  } catch {
    // No .gitignore present; rely on defaults.
  }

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
