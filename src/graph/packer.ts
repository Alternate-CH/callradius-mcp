import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { GraphStore } from "./store.js";
import { collectImpact } from "./impact.js";
import { resolveInsideWithRel } from "../util/paths.js";
import { createRepoIgnorePredicate, isSensitivePath, MAX_FILE_BYTES } from "../indexer/scanner.js";

export interface PackOptions {
  maxTokens?: number;
  maxDepth?: number;
  snippetLines?: number;
}

export interface PackedContextResult {
  text: string;
  usedTokens: number;
  maxTokens: number;
  included: number;
  omitted: number;
}

const MAX_LINE_CHARS = 300;

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function parseNodeLocation(nodeId: string): { filePath: string; symbol?: string } {
  const hashIdx = nodeId.indexOf("#");
  if (hashIdx === -1) return { filePath: nodeId };
  return {
    filePath: nodeId.slice(0, hashIdx),
    symbol: nodeId.slice(hashIdx + 1),
  };
}

function readSnippet(
  repoRoot: string,
  filePath: string,
  line: number,
  radius: number,
  isIgnored: (relPath: string, isDir?: boolean) => boolean
): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const resolved = resolveInsideWithRel(repoRoot, normalized);
  if (!resolved) return "// [file unavailable]";
  if (isSensitivePath(normalized) || isSensitivePath(resolved.canonicalRel)) {
    return "// [file unavailable]";
  }
  if (isIgnored(resolved.canonicalRel)) return "// [file unavailable]";
  try {
    const stat = lstatSync(resolve(repoRoot, normalized));
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_FILE_BYTES) {
      return "// [file unavailable]";
    }
    const lines = readFileSync(resolved.realPath, "utf8").split(/\r?\n/);
    const start = Math.max(0, line - 2);
    const end = Math.min(lines.length, line + radius);
    return lines
      .slice(start, end)
      .map((content, idx) => {
        const text = content.length > MAX_LINE_CHARS ? `${content.slice(0, MAX_LINE_CHARS)} …[line truncated]` : content;
        return `${start + idx + 1}: ${text}`;
      })
      .join("\n");
  } catch {
    return "// [file unavailable]";
  }
}

export function packContext(
  repoRoot: string,
  store: GraphStore,
  targetId: string,
  options: PackOptions = {}
): PackedContextResult {
  const maxTokens = options.maxTokens ?? 2000;
  const maxDepth = options.maxDepth ?? 2;
  const radius = options.snippetLines ?? 6;
  const isIgnored = createRepoIgnorePredicate(repoRoot);

  const hits = collectImpact(store, targetId, maxDepth).sort((a, b) => a.depth - b.depth);
  const seen = new Set<string>();

  const header = `# Context Pack for \`${targetId}\` (budget: ~${maxTokens} est. tokens, chars/4)\n`;
  let usedTokens = estimateTokens(header);
  const sections: string[] = [header];
  let included = 0;
  let omitted = 0;

  // 1. Pack the target symbol's own implementation first
  const exactNode = store.getNodeById(targetId);
  const targetMatches = exactNode
    ? [exactNode]
    : store
        .findNodesForSource(targetId, { limit: 10 })
        .filter((n) => n.id === targetId || n.symbol === targetId);

  for (const target of targetMatches.slice(0, 2)) {
    const { filePath } = parseNodeLocation(target.id);
    const dedupeKey = `${filePath}:${target.line}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const snippet = readSnippet(repoRoot, filePath, target.line, Math.max(radius * 2, 16), isIgnored);
    const block =
      `\n## [Target] ${target.id} (${target.kind}, line ${target.line})\n` +
      `\`\`\`\n${snippet}\n\`\`\`\n`;
    const blockTokens = estimateTokens(block);

    if (usedTokens + blockTokens > maxTokens) {
      omitted++;
      continue;
    }

    sections.push(block);
    usedTokens += blockTokens;
    included++;
  }

  // 2. Pack callers / importers by BFS hop order
  for (const hit of hits) {
    const { filePath } = parseNodeLocation(hit.caller);
    const dedupeKey = `${filePath}:${hit.line}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const snippet = readSnippet(repoRoot, filePath, hit.line, radius, isIgnored);
    const block =
      `\n## ${hit.caller} (hop ${hit.depth}, ${hit.type} -> ${hit.target})\n` +
      `\`\`\`\n${snippet}\n\`\`\`\n`;
    const blockTokens = estimateTokens(block);

    if (usedTokens + blockTokens > maxTokens) {
      omitted++;
      continue;
    }

    sections.push(block);
    usedTokens += blockTokens;
    included++;
  }

  if (omitted > 0) {
    const footer = `\n[WARNING: Context truncated — ${omitted} lower-priority call sites omitted to stay within ~${maxTokens} est. tokens. Increase maxTokens or maxDepth to inspect more. Warn the user about this.]\n`;
    sections.push(footer);
    usedTokens += estimateTokens(footer);
  }

  return {
    text: sections.join(""),
    usedTokens,
    maxTokens,
    included,
    omitted,
  };
}
