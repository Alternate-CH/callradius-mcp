import { posix } from "node:path";
import type Parser from "web-tree-sitter";
import type { EdgeConfidence, GraphEdge, GraphNode } from "../../graph/store.js";

function resolvePythonImport(fromRelPath: string, moduleName: string, knownFiles: Set<string>): string {
  const dotMatch = moduleName.match(/^(\.+)(.*)$/);
  if (!dotMatch) return moduleName;

  const dots = dotMatch[1]!.length;
  const rest = (dotMatch[2] ?? "").replace(/\./g, "/");
  let baseDir = posix.dirname(fromRelPath);
  for (let i = 1; i < dots; i++) {
    baseDir = posix.dirname(baseDir);
  }

  const targetStem = rest ? posix.join(baseDir, rest) : baseDir;
  for (const candidate of [`${targetStem}.py`, `${targetStem}/__init__.py`]) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return moduleName;
}

export function extractPythonGraph(
  relPath: string,
  tree: Parser.Tree,
  knownFiles: Set<string>
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [
    { id: relPath, filePath: relPath, symbol: relPath, kind: "file", line: 1, exported: true },
  ];
  const edges: GraphEdge[] = [];
  const importedSymbols = new Map<string, string>();
  const localSymbols = new Map<string, string>();

  for (const imp of tree.rootNode.descendantsOfType("import_from_statement")) {
    const modNode = imp.childForFieldName("module_name");
    if (!modNode) continue;
    const targetFile = resolvePythonImport(relPath, modNode.text, knownFiles);
    edges.push({
      sourceId: relPath,
      targetId: targetFile,
      type: "IMPORTS",
      line: imp.startPosition.row + 1,
      confidence: knownFiles.has(targetFile) ? "exact" : "heuristic",
    });

    for (const nameNode of imp.descendantsOfType("dotted_name")) {
      if (nameNode.id !== modNode.id) {
        importedSymbols.set(nameNode.text, `${targetFile}#${nameNode.text}`);
      }
    }
  }

  for (const decl of tree.rootNode.descendantsOfType(["function_definition", "class_definition"])) {
    const name = decl.childForFieldName("name")?.text;
    if (name) localSymbols.set(name, `${relPath}#${name}`);
  }

  function walk(node: Parser.SyntaxNode, scope: string): void {
    const line = node.startPosition.row + 1;

    if (node.type === "function_definition" || node.type === "class_definition") {
      const symbol = node.childForFieldName("name")?.text;
      if (symbol) {
        const id = `${relPath}#${symbol}`;
        const kind = node.type === "class_definition" ? "class" : "function";
        nodes.push({ id, filePath: relPath, symbol, kind, line, exported: !symbol.startsWith("_") });
        for (const child of node.namedChildren) walk(child, id);
        return;
      }
    }

    if (node.type === "call") {
      const fnNode = node.childForFieldName("function");
      if (fnNode) {
        const raw = fnNode.text.split(".").pop() ?? fnNode.text;
        const resolved = importedSymbols.get(raw) ?? localSymbols.get(raw);
        const isMember = fnNode.text.includes(".");
        const confidence: EdgeConfidence = !isMember && resolved ? "exact" : "heuristic";
        edges.push({ sourceId: scope, targetId: resolved ?? raw, type: "CALLS", line, confidence });
      }
    }

    for (const child of node.namedChildren) walk(child, scope);
  }

  walk(tree.rootNode, relPath);
  return { nodes, edges };
}