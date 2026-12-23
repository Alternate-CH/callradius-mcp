import { createRequire } from "node:module";
import { extname } from "node:path";
import Parser from "web-tree-sitter";
import { GraphStore, type BarrelReexport, type GraphNode } from "../graph/store.js";
import { scanRepository } from "./scanner.js";
import { extractTypeScriptGraph } from "./extractors/typescript.js";
import { extractPythonGraph } from "./extractors/python.js";
import { extractGenericGraph, LANG_SPECS } from "./extractors/generic.js";
import { extractSymbolBoundaries, type SymbolBoundary } from "./extractors/boundaries.js";

const require = createRequire(import.meta.url);

export const EXT_TO_WASM: Record<string, { lang: string; wasm: string }> = {
  ".ts": { lang: "typescript", wasm: "tree-sitter-wasms/out/tree-sitter-typescript.wasm" },
  ".tsx": { lang: "tsx", wasm: "tree-sitter-wasms/out/tree-sitter-tsx.wasm" },
  ".js": { lang: "javascript", wasm: "tree-sitter-wasms/out/tree-sitter-javascript.wasm" },
  ".jsx": { lang: "javascript", wasm: "tree-sitter-wasms/out/tree-sitter-javascript.wasm" },
  ".py": { lang: "python", wasm: "tree-sitter-wasms/out/tree-sitter-python.wasm" },
  ".rs": { lang: "rust", wasm: "tree-sitter-wasms/out/tree-sitter-rust.wasm" },
  ".go": { lang: "go", wasm: "tree-sitter-wasms/out/tree-sitter-go.wasm" },
  ".java": { lang: "java", wasm: "tree-sitter-wasms/out/tree-sitter-java.wasm" },
  ".c": { lang: "c", wasm: "tree-sitter-wasms/out/tree-sitter-c.wasm" },
  ".h": { lang: "c", wasm: "tree-sitter-wasms/out/tree-sitter-c.wasm" },
  ".cpp": { lang: "cpp", wasm: "tree-sitter-wasms/out/tree-sitter-cpp.wasm" },
  ".hpp": { lang: "cpp", wasm: "tree-sitter-wasms/out/tree-sitter-cpp.wasm" },
};

let sharedParserPromise: Promise<Parser> | null = null;
const sharedLanguages = new Map<string, Parser.Language>();

async function getSharedParser(): Promise<Parser> {
  if (!sharedParserPromise) {
    const pending = Parser.init().then(() => new Parser());
    sharedParserPromise = pending;
    try {
      return await pending;
    } catch (error) {
      if (sharedParserPromise === pending) sharedParserPromise = null;
      throw error;
    }
  }
  return sharedParserPromise;
}

export function getLanguageConfig(filePath: string): { lang: string; wasm: string } | undefined {
  return EXT_TO_WASM[extname(filePath).toLowerCase()];
}

/**
 * Parse a single source file using a cached WASM Tree-sitter parser and return
 * its syntax-aware declaration boundaries. Returns null for unsupported extensions.
 */
export async function parseFileBoundaries(
  filePath: string,
  content: string
): Promise<{ language: string; boundaries: SymbolBoundary[] } | null> {
  const config = getLanguageConfig(filePath);
  if (!config) return null;

  const parser = await getSharedParser();
  let language = sharedLanguages.get(config.lang);
  if (!language) {
    language = await Parser.Language.load(require.resolve(config.wasm));
    sharedLanguages.set(config.lang, language);
  }

  parser.setLanguage(language);
  const tree = parser.parse(content);
  try {
    return {
      language: config.lang,
      boundaries: extractSymbolBoundaries(tree, config.lang),
    };
  } finally {
    tree.delete();
  }
}

/** Attach Tree-sitter boundary metadata to extracted GraphNodes without altering node IDs or lines. */
function attachBoundaryMetadata(nodes: GraphNode[], boundaries: SymbolBoundary[], language: string): void {
  const bySymbol = new Map<string, SymbolBoundary[]>();
  const byBareName = new Map<string, SymbolBoundary[]>();

  for (const b of boundaries) {
    const symList = bySymbol.get(b.symbol) ?? [];
    symList.push(b);
    bySymbol.set(b.symbol, symList);

    const bareList = byBareName.get(b.bareName) ?? [];
    bareList.push(b);
    byBareName.set(b.bareName, bareList);
  }

  for (const node of nodes) {
    if (node.kind === "file") {
      node.language = language;
      continue;
    }

    const candidates = bySymbol.get(node.symbol) ?? byBareName.get(node.symbol) ?? [];
    const match =
      candidates.find((b) => b.startLine === node.line) ??
      candidates.find((b) => b.startLine <= node.line && node.line <= b.endLine);

    if (match) {
      node.endLine = match.endLine;
      node.startByte = match.startByte;
      node.endByte = match.endByte;
      node.language = match.language;
      if (match.parentSymbol) node.parentSymbol = match.parentSymbol;
    } else {
      node.language = language;
    }
  }
}

export async function indexRepository(
  repoRoot: string,
  store: GraphStore
): Promise<{ indexed: number; skipped: number }> {
  const parser = await getSharedParser();

  const files = scanRepository(repoRoot);
  const knownFiles = new Set(files.map((f) => f.relPath));
  const removedCallerPaths = new Set<string>();
  for (const indexedPath of store.getAllFilePaths()) {
    if (!knownFiles.has(indexedPath)) {
      for (const caller of store.findCallers(indexedPath)) {
        const source = store.getNodeById(caller.sourceId);
        const callerPath = source?.filePath ?? caller.sourceId;
        if (knownFiles.has(callerPath)) removedCallerPaths.add(callerPath);
      }
      for (const node of store.getNodesInFile(indexedPath)) {
        for (const caller of store.findCallers(node.id)) {
          const source = store.getNodeById(caller.sourceId);
          const callerPath = source?.filePath ?? caller.sourceId;
          if (knownFiles.has(callerPath)) removedCallerPaths.add(callerPath);
        }
      }
      store.removeFile(indexedPath);
    }
  }
  const tsFiles = files.filter((file) => {
    const lang = getLanguageConfig(file.relPath)?.lang;
    return lang === "typescript" || lang === "tsx" || lang === "javascript";
  });
  const tsGraphs = new Map<string, { nodes: GraphNode[]; reexports: BarrelReexport[] }>();
  const tsReexports = new Map<string, BarrelReexport[]>();
  const needsReexportRefresh = new Set<string>();

  for (const file of tsFiles) {
    const unchanged = store.getFileHash(file.relPath) === file.hash;
    const hasReexportIndex = store.hasBarrelReexportIndex(file.relPath);
    if (unchanged && hasReexportIndex) {
      const graph = {
        nodes: store.getNodesInFile(file.relPath),
        reexports: store.getBarrelReexports(file.relPath),
      };
      tsGraphs.set(file.relPath, graph);
      tsReexports.set(file.relPath, graph.reexports);
      continue;
    }
    if (unchanged) needsReexportRefresh.add(file.relPath);

    const config = getLanguageConfig(file.relPath)!;
    let language = sharedLanguages.get(config.lang);
    if (!language) {
      language = await Parser.Language.load(require.resolve(config.wasm));
      sharedLanguages.set(config.lang, language);
    }
    parser.setLanguage(language);
    const tree = parser.parse(file.content);
    try {
      const extracted = extractTypeScriptGraph(file.relPath, tree, knownFiles);
      tsGraphs.set(file.relPath, { nodes: extracted.nodes, reexports: extracted.reexports });
      tsReexports.set(file.relPath, extracted.reexports);
    } finally {
      tree.delete();
    }
  }

  const directExports = new Map<string, Map<string, string>>();
  for (const [filePath, graph] of tsGraphs) {
    const exports = new Map<string, string>();
    for (const node of graph.nodes) {
      if (node.kind !== "file" && node.exported) exports.set(node.symbol, node.id);
    }
    directExports.set(filePath, exports);
  }

  function resolveExport(filePath: string, exportedName: string, seen = new Set<string>()): string | undefined {
    const key = `${filePath}#${exportedName}`;
    if (seen.has(key)) return undefined;
    seen.add(key);

    const direct = directExports.get(filePath)?.get(exportedName);
    if (direct) return direct;

    for (const reexport of tsReexports.get(filePath) ?? []) {
      if (reexport.exportedName !== exportedName && reexport.exportedName !== "*") continue;
      if (reexport.exportedName === "*" && exportedName === "default") continue;
      const sourceName = reexport.importedName === "*" ? exportedName : reexport.importedName;
      if (reexport.sourceFile === filePath) {
        const local = tsGraphs.get(filePath)?.nodes.find(
          (node) => node.kind !== "file" && node.symbol === sourceName
        );
        if (local) return local.id;
      }
      const resolved = resolveExport(reexport.sourceFile, sourceName, new Set(seen));
      if (resolved) return resolved;
    }
    return undefined;
  }

  const filesByPath = new Map(files.map((file) => [file.relPath, file]));
  const queue = files.map((file) => file.relPath);
  const pending = new Set(queue);
  const forced = new Set<string>(needsReexportRefresh);
  const indexedPaths = new Set<string>();
  for (const callerPath of removedCallerPaths) {
    forced.add(callerPath);
    if (!pending.has(callerPath)) {
      pending.add(callerPath);
      queue.push(callerPath);
    }
  }

  function enqueueCallerFiles(targetId: string, changedPath: string): void {
    for (const caller of store.findCallers(targetId)) {
      const sourceNode = store.getNodeById(caller.sourceId);
      const callerPath = sourceNode?.filePath ?? caller.sourceId;
      if (callerPath === changedPath || !filesByPath.has(callerPath)) continue;
      forced.add(callerPath);
      if (pending.has(callerPath)) continue;
      pending.add(callerPath);
      queue.push(callerPath);
    }
  }

  for (let cursor = 0; cursor < queue.length; cursor++) {
    const filePath = queue[cursor]!;
    pending.delete(filePath);
    const file = filesByPath.get(filePath);
    if (!file) continue;
    const config = getLanguageConfig(file.relPath);
    if (!config) continue;

    if (store.getFileHash(file.relPath) === file.hash && !forced.has(filePath)) continue;

    let language = sharedLanguages.get(config.lang);
    if (!language) {
      language = await Parser.Language.load(require.resolve(config.wasm));
      sharedLanguages.set(config.lang, language);
    }

    parser.setLanguage(language);
    const tree = parser.parse(file.content);
    try {
      const oldNodes = store.getNodesInFile(file.relPath);
      const oldReexports = store.getBarrelReexports(file.relPath);
      const extracted =
        config.lang === "typescript" || config.lang === "tsx" || config.lang === "javascript"
          ? extractTypeScriptGraph(
              file.relPath,
              tree,
              knownFiles,
              (targetFile, name) => resolveExport(targetFile, name)
            )
          : config.lang === "python"
          ? extractPythonGraph(file.relPath, tree, knownFiles)
          : extractGenericGraph(file.relPath, tree, LANG_SPECS[config.lang]!);

      const boundaries = extractSymbolBoundaries(tree, config.lang);
      attachBoundaryMetadata(extracted.nodes, boundaries, config.lang);

      const newNodeIds = new Set(extracted.nodes.map((node) => node.id));
      const removedIds = oldNodes.filter((node) => !newNodeIds.has(node.id)).map((node) => node.id);
      const reexports: BarrelReexport[] =
        "reexports" in extracted ? (extracted.reexports as BarrelReexport[]) : [];
      store.replaceFileGraph(file.relPath, file.hash, extracted.nodes, extracted.edges, reexports);
      indexedPaths.add(file.relPath);

      for (const removedId of removedIds) enqueueCallerFiles(removedId, file.relPath);
      if (JSON.stringify(oldReexports) !== JSON.stringify(reexports)) {
        enqueueCallerFiles(file.relPath, file.relPath);
      }
    } finally {
      tree.delete();
    }
  }

  const skipped = files.filter(
    (file) =>
      getLanguageConfig(file.relPath) !== undefined &&
      !indexedPaths.has(file.relPath) &&
      store.getFileHash(file.relPath) === file.hash
  ).length;
  return { indexed: indexedPaths.size, skipped };
}