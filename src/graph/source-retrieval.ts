import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { EdgeConfidence, EdgeType, GraphNode, GraphStore, NodeKind } from "./store.js";
import { resolveInsideWithRel } from "../util/paths.js";
import {
  createRepoIgnorePredicate,
  isSensitivePath,
  MAX_FILE_BYTES,
  SUPPORTED_EXTS,
} from "../indexer/scanner.js";
import { getLanguageConfig, parseFileBoundaries } from "../indexer/parser.js";
import type { SymbolBoundary } from "../indexer/extractors/boundaries.js";

export type RetrievalMode = "symbol" | "text" | "range";
export type MatchType = "exact" | "qualified" | "partial";

export interface GetSymbolSourceOptions {
  mode?: RetrievalMode;
  symbol?: string;
  query?: string;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  contextLines?: number;
  caseSensitive?: boolean;
  includeLineNumbers?: boolean;
  includeCallers?: boolean;
  maxCallers?: number;
  includeRelated?: boolean;
  maxMatches?: number;
  maxLines?: number;
  maxChars?: number;
  maxTokens?: number;
}

export interface CallerSummary {
  sourceId: string;
  type: EdgeType;
  line: number;
  confidence: EdgeConfidence;
}

export interface RelatedSymbolSummary {
  targetId: string;
  type: EdgeType;
  line: number;
  confidence: EdgeConfidence;
}

export interface SymbolSourceMatch {
  id: string;
  symbol: string;
  kind: NodeKind;
  filePath: string;
  language?: string;
  parentSymbol?: string;
  exported?: boolean;
  startLine: number;
  endLine: number;
  totalLines: number;
  matchType: MatchType;
  confidence: EdgeConfidence;
  stale?: boolean;
  truncated: boolean;
  truncationReason?: string;
  source: string;
  callers?: CallerSummary[];
  related?: RelatedSymbolSummary[];
}

export interface TextSourceMatch {
  filePath: string;
  line: number;
  matchText: string;
  startLine: number;
  endLine: number;
  isDefinition: boolean;
  definitionSymbol?: string;
  definitionKind?: NodeKind;
  truncated: boolean;
  snippet: string;
}

export interface RangeSourceResult {
  filePath: string;
  language?: string;
  startLine: number;
  endLine: number;
  totalFileLines: number;
  truncated: boolean;
  truncationReason?: string;
  source: string;
}

export interface SymbolSuggestion {
  id: string;
  symbol: string;
  kind: NodeKind;
  filePath: string;
  line: number;
}

export interface GetSymbolSourceResult {
  mode: RetrievalMode;
  matches?: SymbolSourceMatch[];
  textMatches?: TextSourceMatch[];
  range?: RangeSourceResult;
  suggestions?: SymbolSuggestion[];
  truncated: boolean;
  truncationReason?: string;
  note?: string;
  errors?: string[];
}

const DEFAULT_MAX_MATCHES = 5;
const DEFAULT_MAX_LINES = 200;
const DEFAULT_MAX_CHARS = 16_000;
const DEFAULT_CONTEXT_LINES = 5;
const DEFAULT_MAX_CALLERS = 5;
const DEFAULT_MAX_RELATED = 10;
const MAX_CACHE_ENTRIES = 128;

// Bounded hash-keyed boundary cache: key = `${realPath}:${sha256}` so edits never return stale data.
const boundaryCache = new Map<string, { language: string; boundaries: SymbolBoundary[] }>();

function cacheSet(
  key: string,
  value: { language: string; boundaries: SymbolBoundary[] }
): void {
  if (boundaryCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = boundaryCache.keys().next().value;
    if (oldest !== undefined) boundaryCache.delete(oldest);
  }
  boundaryCache.set(key, value);
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function formatWithLineNumbers(text: string, startLine: number): string {
  const lines = text.split(/\r?\n/);
  const width = String(startLine + lines.length - 1).length;
  return lines.map((line, i) => `${String(startLine + i).padStart(width, " ")} | ${line}`).join("\n");
}

function truncateSource(
  rawText: string,
  startLine: number,
  includeLineNumbers: boolean,
  maxLines: number,
  maxChars: number
): { source: string; truncated: boolean; truncationReason?: string } {
  const rawLines = rawText.split(/\r?\n/);
  let truncated = false;
  let reason: string | undefined;

  let lines = rawLines;
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    truncated = true;
    reason = `exceeded maxLines (${rawLines.length} > ${maxLines})`;
  }

  let body = lines.join("\n");
  if (includeLineNumbers) {
    body = formatWithLineNumbers(body, startLine);
  }

  if (body.length > maxChars) {
    const sliced = body.slice(0, maxChars);
    const lastNl = sliced.lastIndexOf("\n");
    body = lastNl > maxChars * 0.5 ? sliced.slice(0, lastNl) : sliced;
    truncated = true;
    reason = reason
      ? `${reason}; exceeded maxChars (${maxChars})`
      : `exceeded maxChars (${maxChars})`;
  }

  return {
    source: body,
    truncated,
    ...(reason ? { truncationReason: reason } : {}),
  };
}

interface ValidatedFile {
  relPath: string;
  realPath: string;
  content: string;
  hash: string;
}

type FileValidationResult =
  | { ok: true; file: ValidatedFile }
  | { ok: false; error: string };

function readValidatedRepoFile(
  repoRoot: string,
  rawRelPath: string,
  isIgnored: (relPath: string, isDir?: boolean) => boolean
): FileValidationResult {
  const relPath = normalizeRelPath(rawRelPath);
  if (!relPath || relPath.includes("\0")) {
    return { ok: false, error: `Invalid file path: "${rawRelPath}"` };
  }

  // Resolve the canonical path before checking ignore rules to avoid traversal inputs.
  const resolved = resolveInsideWithRel(repoRoot, relPath);
  if (!resolved) {
    // Still distinguish symlink escapes cleanly when the lexical path exists inside repoRoot
    const candidateAbs = resolve(repoRoot, relPath);
    try {
      const lstat = lstatSync(candidateAbs);
      if (lstat.isSymbolicLink()) {
        return { ok: false, error: `Symlinks are not allowed: "${relPath}"` };
      }
    } catch {
      // ignore — fall through to escape/not-found message
    }
    return { ok: false, error: `Path escapes repository root or does not exist: "${relPath}"` };
  }

  const candidateAbs = resolve(repoRoot, relPath);
  try {
    const lstat = lstatSync(candidateAbs);
    if (lstat.isSymbolicLink()) {
      return { ok: false, error: `Symlinks are not allowed: "${relPath}"` };
    }
    if (!lstat.isFile()) {
      return { ok: false, error: `Path is not a regular file: "${relPath}"` };
    }
    if (lstat.size > MAX_FILE_BYTES) {
      return {
        ok: false,
        error: `File exceeds maximum allowed size (${MAX_FILE_BYTES} bytes): "${relPath}"`,
      };
    }
  } catch {
    return { ok: false, error: `File not found or unreadable: "${relPath}"` };
  }

  const { realPath, canonicalRel } = resolved;
  if (isSensitivePath(relPath) || isSensitivePath(canonicalRel)) {
    return { ok: false, error: `Access denied for sensitive file path: "${relPath}"` };
  }
  if (isIgnored(canonicalRel)) {
    return { ok: false, error: `Access denied for ignored path: "${relPath}"` };
  }

  try {
    const content = readFileSync(realPath, "utf8");
    const hash = sha256(content);
    return { ok: true, file: { relPath, realPath, content, hash } };
  } catch {
    return { ok: false, error: `Failed to read file: "${relPath}"` };
  }
}

async function getBoundariesForFile(
  file: ValidatedFile
): Promise<{ language: string; boundaries: SymbolBoundary[] } | null> {
  const key = `${file.realPath}:${file.hash}`;
  const cached = boundaryCache.get(key);
  if (cached) return cached;

  const parsed = await parseFileBoundaries(file.relPath, file.content);
  if (!parsed) return null;
  cacheSet(key, parsed);
  return parsed;
}

function classifyBoundaryMatch(
  query: string,
  filePath: string,
  boundary: SymbolBoundary
): MatchType | null {
  const id = `${filePath}#${boundary.symbol}`;
  if (query === id || query === boundary.symbol) return "exact";
  if (query === boundary.bareName) {
    return boundary.symbol.includes(".") ? "qualified" : "exact";
  }
  if (boundary.symbol.endsWith(`.${query}`)) return "qualified";
  if (boundary.symbol.includes(query) || id.includes(query)) return "partial";
  return null;
}

function getEffectiveMaxChars(maxChars?: number, maxTokens?: number): number {
  const charCap = clamp(maxChars, DEFAULT_MAX_CHARS, 200, 100_000);
  if (typeof maxTokens === "number" && Number.isFinite(maxTokens)) {
    const tokenCapChars = clamp(maxTokens, 4000, 50, 32_000) * 4;
    return Math.min(charCap, tokenCapChars);
  }
  return charCap;
}

function isSupportedFileExtension(relPath: string): boolean {
  const dot = relPath.lastIndexOf(".");
  return dot !== -1 && SUPPORTED_EXTS.has(relPath.slice(dot).toLowerCase());
}

async function retrieveSymbolMode(
  repoRoot: string,
  store: GraphStore,
  options: GetSymbolSourceOptions,
  isIgnored: (relPath: string, isDir?: boolean) => boolean
): Promise<GetSymbolSourceResult> {
  const symbolQuery = (options.symbol ?? options.query ?? "").trim();
  if (!symbolQuery) {
    return {
      mode: "symbol",
      matches: [],
      truncated: false,
      note: "Missing required parameter: symbol",
    };
  }

  const maxMatches = clamp(options.maxMatches, DEFAULT_MAX_MATCHES, 1, 20);
  const maxLines = clamp(options.maxLines, DEFAULT_MAX_LINES, 1, 2000);
  const maxChars = getEffectiveMaxChars(options.maxChars, options.maxTokens);
  const includeLineNumbers = options.includeLineNumbers ?? true;
  const includeCallers = options.includeCallers ?? false;
  const maxCallers = clamp(options.maxCallers, DEFAULT_MAX_CALLERS, 1, 50);
  const includeRelated = options.includeRelated ?? false;
  const fileFilter = options.filePath ? normalizeRelPath(options.filePath) : undefined;

  const indexedNodes = store.findNodesForSource(symbolQuery, {
    filePath: fileFilter,
    limit: Math.max(maxMatches * 4, 20),
  });

  // Separate exact/qualified candidates from partial suggestions
  const primaryNodes = indexedNodes.filter((n) => n.matchRank <= 2);
  const partialNodes = indexedNodes.filter((n) => n.matchRank === 3);

  const candidateFiles = new Set<string>();
  if (fileFilter) candidateFiles.add(fileFilter);
  for (const n of primaryNodes) candidateFiles.add(n.filePath);
  // If no exact/qualified match, inspect top partial matches as well
  const nodesToResolve = primaryNodes.length > 0 ? primaryNodes : partialNodes;
  if (primaryNodes.length === 0) {
    for (const n of partialNodes.slice(0, maxMatches * 2)) {
      candidateFiles.add(n.filePath);
    }
  }

  const matches: SymbolSourceMatch[] = [];
  const seenKeys = new Set<string>();
  const errors: string[] = [];
  let totalCharsUsed = 0;
  let globalTruncated = false;
  let globalTruncationReason: string | undefined;

  // Map filePath -> validated file to avoid reading the same file twice per request
  const sortedCandidateFiles = Array.from(candidateFiles).sort((a, b) => {
    const best = (filePath: string) => {
      const fileNodes = nodesToResolve.filter((node) => node.filePath === filePath);
      const minRank = fileNodes.length > 0 ? Math.min(...fileNodes.map((node) => node.matchRank)) : 99;
      const anyExported = fileNodes.some((node) => node.exported) ? 0 : 1;
      return { minRank, anyExported };
    };
    const bestA = best(a);
    const bestB = best(b);
    return bestA.minRank - bestB.minRank || bestA.anyExported - bestB.anyExported || a.localeCompare(b);
  });
  const loadedFiles = new Map<string, ValidatedFile>();
  for (const fp of sortedCandidateFiles) {
    const validated = readValidatedRepoFile(repoRoot, fp, isIgnored);
    if (!validated.ok) {
      errors.push(validated.error);
      continue;
    }
    loadedFiles.set(fp, validated.file);
  }

  const getAttachedContext = (nodeId: string) => {
    const extras: { callers?: CallerSummary[]; related?: RelatedSymbolSummary[] } = {};
    if (includeCallers) {
      extras.callers = store.findCallers(nodeId).slice(0, maxCallers);
    }
    if (includeRelated) {
      extras.related = store.findCallees(nodeId).slice(0, DEFAULT_MAX_RELATED);
    }
    return extras;
  };

  // Fast-path + Tree-sitter fallback for each candidate file
  for (const [fp, file] of loadedFiles) {
    if (matches.length >= maxMatches) {
      globalTruncated = true;
      globalTruncationReason = `reached maxMatches (${maxMatches})`;
      break;
    }

    const indexedHash = store.getFileHash(fp);
    const isStale = indexedHash !== undefined && indexedHash !== file.hash;
    const fileNodes = nodesToResolve.filter((n) => n.filePath === fp);

    // Try direct O(1) slice when file is fresh and all matched nodes already have byte boundaries
    const canUseIndexedOnly =
      !isStale &&
      fileNodes.length > 0 &&
      fileNodes.every(
        (n) =>
          n.startByte !== undefined &&
          n.endByte !== undefined &&
          n.endLine !== undefined &&
          n.startByte >= 0 &&
          n.endByte <= file.content.length &&
          n.startByte < n.endByte
      );

    // Wait: if the query is a bare name that could match multiple duplicate/nested declarations
    // inside the same file, prefer Tree-sitter boundaries so we never miss duplicates!
    const useTreeSitter = !canUseIndexedOnly || !symbolQuery.includes("#");

    if (!useTreeSitter && canUseIndexedOnly) {
      for (const n of fileNodes) {
        if (matches.length >= maxMatches) {
          globalTruncated = true;
          globalTruncationReason = `reached maxMatches (${maxMatches})`;
          break;
        }
        const dedupeKey = `${fp}:${n.line}:${n.endLine!}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        const rawSlice = file.content.slice(n.startByte!, n.endByte!);
        const remainingChars = Math.max(200, maxChars - totalCharsUsed);
        const formatted = truncateSource(rawSlice, n.line, includeLineNumbers, maxLines, remainingChars);
        if (matches.length > 0 && totalCharsUsed + formatted.source.length > maxChars) {
          globalTruncated = true;
          globalTruncationReason = `exceeded total maxChars (${maxChars})`;
          break;
        }
        totalCharsUsed += formatted.source.length;
        if (formatted.truncated) {
          globalTruncated = true;
          globalTruncationReason = globalTruncationReason ?? formatted.truncationReason;
        }

        const matchType: MatchType =
          n.matchRank <= 1 ? "exact" : n.matchRank === 2 ? "qualified" : "partial";
        matches.push({
          id: n.id,
          symbol: n.symbol,
          kind: n.kind,
          filePath: fp,
          ...(n.language ? { language: n.language } : {}),
          ...(n.parentSymbol ? { parentSymbol: n.parentSymbol } : {}),
          exported: n.exported,
          startLine: n.line,
          endLine: n.endLine!,
          totalLines: n.endLine! - n.line + 1,
          matchType,
          confidence: matchType === "exact" ? "exact" : "heuristic",
          truncated: formatted.truncated,
          ...(formatted.truncationReason ? { truncationReason: formatted.truncationReason } : {}),
          source: formatted.source,
          ...getAttachedContext(n.id),
        });
      }
      continue;
    }

    // Syntax-aware Tree-sitter extraction for this single file
    const parsed = await getBoundariesForFile(file);
    if (!parsed) {
      errors.push(`Unsupported language for syntax-aware extraction: "${fp}"`);
      continue;
    }

    const matchingBoundaries = parsed.boundaries
      .map((b) => ({ boundary: b, matchType: classifyBoundaryMatch(symbolQuery, fp, b) }))
      .filter((item): item is { boundary: SymbolBoundary; matchType: MatchType } => item.matchType !== null)
      .sort((a, b) => {
        const rank = { exact: 0, qualified: 1, partial: 2 };
        return rank[a.matchType] - rank[b.matchType] || a.boundary.startLine - b.boundary.startLine;
      });

    // Prefer exact/qualified boundaries when any exist in this file
    const hasExactInFile = matchingBoundaries.some((m) => m.matchType !== "partial");
    const chosen = hasExactInFile
      ? matchingBoundaries.filter((m) => m.matchType !== "partial")
      : matchingBoundaries;

    for (const { boundary, matchType } of chosen) {
      if (matches.length >= maxMatches) {
        globalTruncated = true;
        globalTruncationReason = `reached maxMatches (${maxMatches})`;
        break;
      }

      const dedupeKey = `${fp}:${boundary.startLine}:${boundary.endLine}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const rawSlice = file.content.slice(boundary.startByte, boundary.endByte);
      const remainingChars = Math.max(200, maxChars - totalCharsUsed);
      const formatted = truncateSource(
        rawSlice,
        boundary.startLine,
        includeLineNumbers,
        maxLines,
        remainingChars
      );
      if (matches.length > 0 && totalCharsUsed + formatted.source.length > maxChars) {
        globalTruncated = true;
        globalTruncationReason = `exceeded total maxChars (${maxChars})`;
        break;
      }
      totalCharsUsed += formatted.source.length;
      if (formatted.truncated) {
        globalTruncated = true;
        globalTruncationReason = globalTruncationReason ?? formatted.truncationReason;
      }

      const nodeId = `${fp}#${boundary.symbol}`;
      matches.push({
        id: nodeId,
        symbol: boundary.symbol,
        kind: boundary.kind,
        filePath: fp,
        language: boundary.language,
        ...(boundary.parentSymbol ? { parentSymbol: boundary.parentSymbol } : {}),
        exported: boundary.exported,
        startLine: boundary.startLine,
        endLine: boundary.endLine,
        totalLines: boundary.endLine - boundary.startLine + 1,
        matchType,
        confidence: matchType === "exact" ? "exact" : "heuristic",
        ...(isStale ? { stale: true } : {}),
        truncated: formatted.truncated,
        ...(formatted.truncationReason ? { truncationReason: formatted.truncationReason } : {}),
        source: formatted.source,
        ...getAttachedContext(nodeId),
      });
    }
  }

  // Sort final matches: exact > qualified > partial, exported first, then filePath & startLine
  const matchRankOrder: Record<MatchType, number> = { exact: 0, qualified: 1, partial: 2 };
  matches.sort(
    (a, b) =>
      matchRankOrder[a.matchType] - matchRankOrder[b.matchType] ||
      Number(Boolean(b.exported)) - Number(Boolean(a.exported)) ||
      a.filePath.localeCompare(b.filePath) ||
      a.startLine - b.startLine
  );

  const hasExact = matches.some((m) => m.matchType === "exact");
  const suggestions: SymbolSuggestion[] = !hasExact
    ? partialNodes
        .filter((n) => !matches.some((m) => m.id === n.id && m.startLine === n.line))
        .slice(0, 10)
        .map((n) => ({
          id: n.id,
          symbol: n.symbol,
          kind: n.kind,
          filePath: n.filePath,
          line: n.line,
        }))
    : [];

  return {
    mode: "symbol",
    matches,
    ...(suggestions.length > 0 ? { suggestions } : {}),
    truncated: globalTruncated,
    ...(globalTruncationReason ? { truncationReason: globalTruncationReason } : {}),
    ...(errors.length > 0 ? { errors } : {}),
    ...(matches.length === 0
      ? {
          note:
            suggestions.length > 0
              ? `No exact match found for "${symbolQuery}". See suggestions.`
              : `No symbol found matching "${symbolQuery}". Try search_symbols or mode="text".`,
        }
      : {}),
  };
}

async function retrieveTextMode(
  repoRoot: string,
  store: GraphStore,
  options: GetSymbolSourceOptions,
  isIgnored: (relPath: string, isDir?: boolean) => boolean
): Promise<GetSymbolSourceResult> {
  const query = options.query ?? options.symbol ?? "";
  if (!query) {
    return {
      mode: "text",
      textMatches: [],
      truncated: false,
      note: "Missing required parameter: query",
    };
  }

  const maxMatches = clamp(options.maxMatches, DEFAULT_MAX_MATCHES * 2, 1, 50);
  const contextLines = clamp(options.contextLines, DEFAULT_CONTEXT_LINES, 0, 25);
  const maxChars = getEffectiveMaxChars(options.maxChars, options.maxTokens);
  const includeLineNumbers = options.includeLineNumbers ?? true;
  const caseSensitive = options.caseSensitive ?? true;
  const needle = caseSensitive ? query : query.toLowerCase();

  const fileList = options.filePath
    ? [normalizeRelPath(options.filePath)]
    : store.getAllFilePaths();

  const textMatches: TextSourceMatch[] = [];
  const errors: string[] = [];
  let totalCharsUsed = 0;
  let truncated = false;
  let truncationReason: string | undefined;

  for (const fp of fileList) {
    if (textMatches.length >= maxMatches) {
      truncated = true;
      truncationReason = `reached maxMatches (${maxMatches})`;
      break;
    }

    if (!isSupportedFileExtension(fp)) continue;
    const validated = readValidatedRepoFile(repoRoot, fp, isIgnored);
    if (!validated.ok) {
      if (options.filePath) errors.push(validated.error);
      continue;
    }

    const lines = validated.file.content.split(/\r?\n/);
    const indexedNodes = store.getNodesInFile(fp);
    const defsByLine = new Map<number, GraphNode>();
    for (const n of indexedNodes) {
      if (!defsByLine.has(n.line)) defsByLine.set(n.line, n);
    }

    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx]!;
      const haystack = caseSensitive ? lineText : lineText.toLowerCase();
      if (!haystack.includes(needle)) continue;

      if (textMatches.length >= maxMatches) {
        truncated = true;
        truncationReason = `reached maxMatches (${maxMatches})`;
        break;
      }

      const matchLine = idx + 1;
      const startLine = Math.max(1, matchLine - contextLines);
      const endLine = Math.min(lines.length, matchLine + contextLines);
      const rawSnippet = lines.slice(startLine - 1, endLine).join("\n");
      const remainingChars = Math.max(200, maxChars - totalCharsUsed);
      const formatted = truncateSource(
        rawSnippet,
        startLine,
        includeLineNumbers,
        endLine - startLine + 1,
        remainingChars
      );

      if (textMatches.length > 0 && totalCharsUsed + formatted.source.length > maxChars) {
        truncated = true;
        truncationReason = `exceeded total maxChars (${maxChars})`;
        break;
      }
      totalCharsUsed += formatted.source.length;
      if (formatted.truncated) {
        truncated = true;
        truncationReason = truncationReason ?? formatted.truncationReason;
      }

      const def = defsByLine.get(matchLine);
      const isDef = Boolean(
        def && (def.symbol === query || def.symbol.endsWith(`.${query}`))
      );

      textMatches.push({
        filePath: fp,
        line: matchLine,
        matchText: lineText.trim(),
        startLine,
        endLine,
        isDefinition: isDef,
        ...(isDef && def ? { definitionSymbol: def.symbol, definitionKind: def.kind } : {}),
        truncated: formatted.truncated,
        snippet: formatted.source,
      });
    }
  }

  return {
    mode: "text",
    textMatches,
    truncated,
    ...(truncationReason ? { truncationReason } : {}),
    ...(errors.length > 0 ? { errors } : {}),
    ...(textMatches.length === 0 ? { note: `No text occurrences found for "${query}".` } : {}),
  };
}

function retrieveRangeMode(
  repoRoot: string,
  options: GetSymbolSourceOptions,
  isIgnored: (relPath: string, isDir?: boolean) => boolean
): GetSymbolSourceResult {
  if (!options.filePath) {
    return {
      mode: "range",
      truncated: false,
      errors: ["Missing required parameter: filePath"],
    };
  }
  if (typeof options.startLine !== "number" || typeof options.endLine !== "number") {
    return {
      mode: "range",
      truncated: false,
      errors: ["Missing required parameters: startLine and endLine"],
    };
  }
  if (
    !Number.isInteger(options.startLine) ||
    !Number.isInteger(options.endLine) ||
    options.startLine < 1 ||
    options.endLine < options.startLine
  ) {
    return {
      mode: "range",
      truncated: false,
      errors: [
        `Invalid line range: startLine=${options.startLine}, endLine=${options.endLine} (expected integers with 1 <= startLine <= endLine)`,
      ],
    };
  }

  const validated = readValidatedRepoFile(repoRoot, options.filePath, isIgnored);
  if (!validated.ok) {
    return {
      mode: "range",
      truncated: false,
      errors: [validated.error],
    };
  }

  const maxLines = clamp(options.maxLines, DEFAULT_MAX_LINES, 1, 2000);
  const maxChars = getEffectiveMaxChars(options.maxChars, options.maxTokens);
  const includeLineNumbers = options.includeLineNumbers ?? true;

  const allLines = validated.file.content.split(/\r?\n/);
  const totalFileLines = allLines.length;
  if (options.startLine > totalFileLines) {
    return {
      mode: "range",
      truncated: false,
      errors: [
        `startLine (${options.startLine}) exceeds total lines (${totalFileLines}) in "${validated.file.relPath}"`,
      ],
    };
  }

  const effectiveEnd = Math.min(options.endLine, totalFileLines);
  const rawSlice = allLines.slice(options.startLine - 1, effectiveEnd).join("\n");
  const formatted = truncateSource(
    rawSlice,
    options.startLine,
    includeLineNumbers,
    maxLines,
    maxChars
  );
  const langConfig = getLanguageConfig(validated.file.relPath);

  return {
    mode: "range",
    range: {
      filePath: validated.file.relPath,
      ...(langConfig ? { language: langConfig.lang } : {}),
      startLine: options.startLine,
      endLine: effectiveEnd,
      totalFileLines,
      truncated: formatted.truncated,
      ...(formatted.truncationReason ? { truncationReason: formatted.truncationReason } : {}),
      source: formatted.source,
    },
    truncated: formatted.truncated,
    ...(formatted.truncationReason ? { truncationReason: formatted.truncationReason } : {}),
  };
}

/**
 * Retrieve exact symbol implementations, contextual text occurrences, or explicit
 * line ranges from files confined to the indexed repository root.
 */
export async function getSymbolSource(
  repoRoot: string,
  store: GraphStore,
  options: GetSymbolSourceOptions
): Promise<GetSymbolSourceResult> {
  const mode: RetrievalMode = options.mode ?? "symbol";
  const isIgnored = createRepoIgnorePredicate(repoRoot);

  if (mode === "range") {
    return retrieveRangeMode(repoRoot, options, isIgnored);
  }
  if (mode === "text") {
    return retrieveTextMode(repoRoot, store, options, isIgnored);
  }
  return retrieveSymbolMode(repoRoot, store, options, isIgnored);
}
