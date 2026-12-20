import { createRequire } from "node:module";
import { extname } from "node:path";
import Parser from "web-tree-sitter";
import { GraphStore, type GraphNode } from "../graph/store.js";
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
    sharedParserPromise = Parser.init().then(() => new Parser());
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
  for (const indexedPath of store.getAllFilePaths()) {
    if (!knownFiles.has(indexedPath)) {
      store.removeFile(indexedPath);
    }
  }
  let indexed = 0;
  let skipped = 0;

  for (const file of files) {
    const config = getLanguageConfig(file.relPath);
    if (!config) continue;

    if (store.getFileHash(file.relPath) === file.hash) {
      skipped++;
      continue;
    }

    let language = sharedLanguages.get(config.lang);
    if (!language) {
      language = await Parser.Language.load(require.resolve(config.wasm));
      sharedLanguages.set(config.lang, language);
    }

    parser.setLanguage(language);
    const tree = parser.parse(file.content);
    try {
      const extracted =
        config.lang === "typescript" || config.lang === "tsx" || config.lang === "javascript"
          ? extractTypeScriptGraph(file.relPath, tree, knownFiles)
          : config.lang === "python"
          ? extractPythonGraph(file.relPath, tree, knownFiles)
          : extractGenericGraph(file.relPath, tree, LANG_SPECS[config.lang]!);

      const boundaries = extractSymbolBoundaries(tree, config.lang);
      attachBoundaryMetadata(extracted.nodes, boundaries, config.lang);

      store.replaceFileGraph(file.relPath, file.hash, extracted.nodes, extracted.edges);
      indexed++;
    } finally {
      tree.delete();
    }
  }

  return { indexed, skipped };
}