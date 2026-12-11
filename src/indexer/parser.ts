import { createRequire } from "node:module";
import { extname } from "node:path";
import Parser from "web-tree-sitter";
import { GraphStore } from "../graph/store.js";
import { scanRepository } from "./scanner.js";
import { extractTypeScriptGraph } from "./extractors/typescript.js";
import { extractPythonGraph } from "./extractors/python.js";
import { extractGenericGraph, LANG_SPECS } from "./extractors/generic.js";

const require = createRequire(import.meta.url);

const EXT_TO_WASM: Record<string, { lang: string; wasm: string }> = {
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

export async function indexRepository(
  repoRoot: string,
  store: GraphStore
): Promise<{ indexed: number; skipped: number }> {
  await Parser.init();
  const parser = new Parser();
  const loadedLangs = new Map<string, Parser.Language>();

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
    const ext = extname(file.relPath);
    const config = EXT_TO_WASM[ext];
    if (!config) continue;

    if (store.getFileHash(file.relPath) === file.hash) {
      skipped++;
      continue;
    }

    let language = loadedLangs.get(config.lang);
    if (!language) {
      language = await Parser.Language.load(require.resolve(config.wasm));
      loadedLangs.set(config.lang, language);
    }

    parser.setLanguage(language);
    const tree = parser.parse(file.content);

    const extracted =
      config.lang === "typescript" || config.lang === "tsx" || config.lang === "javascript"
        ? extractTypeScriptGraph(file.relPath, tree, knownFiles)
        : config.lang === "python"
        ? extractPythonGraph(file.relPath, tree, knownFiles)
        : extractGenericGraph(file.relPath, tree, LANG_SPECS[config.lang]!);

    store.replaceFileGraph(file.relPath, file.hash, extracted.nodes, extracted.edges);
    indexed++;
  }

  return { indexed, skipped };
}