import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * Resolve `rel` against `root` and return the real path ONLY if it stays
 * inside `root` (symlinks included). Returns null otherwise.
 * Protects against tampered index.db files and symlink escapes.
 */
export function resolveInside(root: string, rel: string): string | null {
  return resolveInsideWithRel(root, rel)?.realPath ?? null;
}

export interface ResolvedInside {
  realPath: string;
  canonicalRel: string;
}

/**
 * Resolve `rel` against `root` and return its real path and canonical
 * POSIX-relative path only if it stays inside `root` (symlinks included).
 */
export function resolveInsideWithRel(root: string, rel: string): ResolvedInside | null {
  if (!rel || rel.includes("\0") || isAbsolute(rel)) return null;
  try {
    const rootReal = realpathSync(root);
    const real = realpathSync(resolve(rootReal, rel));
    const r = relative(rootReal, real);
    if (r === "" || r === ".." || r.startsWith(".." + sep) || isAbsolute(r)) return null;
    return { realPath: real, canonicalRel: r.split(sep).join("/") };
  } catch {
    return null;
  }
}
