import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * Resolve `rel` against `root` and return the real path ONLY if it stays
 * inside `root` (symlinks included). Returns null otherwise.
 * Protects against tampered index.db files and symlink escapes.
 */
export function resolveInside(root: string, rel: string): string | null {
  if (!rel || rel.includes("\0") || isAbsolute(rel)) return null;
  try {
    const rootReal = realpathSync(root);
    const real = realpathSync(resolve(rootReal, rel));
    const r = relative(rootReal, real);
    if (r === "" || r === ".." || r.startsWith(".." + sep) || isAbsolute(r)) return null;
    return real;
  } catch {
    return null;
  }
}
