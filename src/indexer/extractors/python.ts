import { posix } from "node:path";
import type Parser from "web-tree-sitter";
import type { EdgeConfidence, GraphEdge, GraphNode } from "../../graph/store.js";

function resolvePythonImport(fromRelPath: string, moduleName: string, knownFiles: Set<string>): string {
  const dotMatch = moduleName.match(/^(\.+)(.*)$/);
  let targetStem: string;
  if (dotMatch) {
    const dots = dotMatch[1]!.length;
    const rest = (dotMatch[2] ?? "").replace(/\./g, "/");
    let baseDir = posix.dirname(fromRelPath);
    for (let i = 1; i < dots; i++) {
      baseDir = posix.dirname(baseDir);
    }
    targetStem = rest ? posix.join(baseDir, rest) : baseDir;
  } else {
    targetStem = moduleName.replace(/\./g, "/");
  }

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
  const namespaceImports = new Map<string, string>();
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

    for (const child of imp.namedChildren) {
      if (child.id === modNode.id) continue;
      const importedNode = child.type === "aliased_import" ? child.childForFieldName("name") : child;
      if (!importedNode) continue;
      const importedName = importedNode.text.split(".").pop()!;
      const alias = child.type === "aliased_import"
        ? child.childForFieldName("alias")?.text
        : importedName;
      if (importedName === "*") continue;
      if (alias) importedSymbols.set(alias, `${targetFile}#${importedName}`);
    }
  }

  for (const imp of tree.rootNode.descendantsOfType("import_statement")) {
    for (const child of imp.namedChildren) {
      const importedNode = child.type === "aliased_import" ? child.childForFieldName("name") : child;
      if (!importedNode) continue;
      const moduleName = importedNode.text;
      const targetFile = resolvePythonImport(relPath, moduleName, knownFiles);
      edges.push({
        sourceId: relPath,
        targetId: targetFile,
        type: "IMPORTS",
        line: imp.startPosition.row + 1,
        confidence: knownFiles.has(targetFile) ? "exact" : "heuristic",
      });
      const alias = child.type === "aliased_import"
        ? child.childForFieldName("alias")?.text
        : moduleName.split(".")[0];
      if (alias) namespaceImports.set(alias, targetFile);
    }
  }

  function collectLocalSymbols(node: Parser.SyntaxNode, parentSymbol?: string): void {
    if (node.type === "function_definition" || node.type === "class_definition") {
      const name = node.childForFieldName("name")?.text;
      if (name) {
        const qualifiedName = parentSymbol ? `${parentSymbol}.${name}` : name;
        const id = `${relPath}#${qualifiedName}`;
        localSymbols.set(qualifiedName, id);
        if (!parentSymbol) localSymbols.set(name, id);
        for (const child of node.namedChildren) collectLocalSymbols(child, qualifiedName);
        return;
      }
    }
    for (const child of node.namedChildren) collectLocalSymbols(child, parentSymbol);
  }
  collectLocalSymbols(tree.rootNode);

  function walk(node: Parser.SyntaxNode, scope: string, parentSymbol?: string, currentClass?: string): void {
    const line = node.startPosition.row + 1;

    if (node.type === "function_definition" || node.type === "class_definition") {
      const symbol = node.childForFieldName("name")?.text;
      if (symbol) {
        const qualifiedSymbol = parentSymbol ? `${parentSymbol}.${symbol}` : symbol;
        const id = `${relPath}#${qualifiedSymbol}`;
        const isClass = node.type === "class_definition";
        const kind = isClass ? "class" : currentClass && parentSymbol === currentClass ? "method" : "function";
        nodes.push({
          id,
          filePath: relPath,
          symbol: qualifiedSymbol,
          kind,
          line,
          exported: !parentSymbol && !symbol.startsWith("_"),
        });

        if (node.type === "class_definition") {
          const superclasses = node.childForFieldName("superclasses");
          for (const base of superclasses?.namedChildren ?? []) {
            const baseName = base.text.split(".").pop()!;
            const targetId = importedSymbols.get(baseName) ?? localSymbols.get(baseName) ?? baseName;
            const confidence: EdgeConfidence =
              importedSymbols.has(baseName) || localSymbols.has(baseName) ? "exact" : "heuristic";
            edges.push({ sourceId: id, targetId, type: "EXTENDS", line: base.startPosition.row + 1, confidence });
          }
        }

        const nextParent = parentSymbol ? `${parentSymbol}.${symbol}` : symbol;
        const nextClass = isClass ? nextParent : currentClass;
        for (const child of node.namedChildren) walk(child, id, nextParent, nextClass);
        return;
      }
    }

    if (node.type === "call") {
      const fnNode = node.childForFieldName("function");
      if (fnNode) {
        const parts = fnNode.text.split(".");
        const raw = parts[parts.length - 1] ?? fnNode.text;
        const namespaceFile = parts.length > 1 ? namespaceImports.get(parts[0]!) : undefined;
        if (namespaceFile) {
          edges.push({
            sourceId: scope,
            targetId: `${namespaceFile}#${raw}`,
            type: "CALLS",
            line,
            confidence: "exact",
          });
        } else if (parts.length > 1 && currentClass && ["self", "cls"].includes(parts[0]!)) {
          edges.push({
            sourceId: scope,
            targetId: `${relPath}#${currentClass}.${raw}`,
            type: "CALLS",
            line,
            confidence: "exact",
          });
        } else {
          const scopedName = parentSymbol ? `${parentSymbol}.${raw}` : raw;
          const resolved =
            importedSymbols.get(raw) ??
            localSymbols.get(scopedName) ??
            localSymbols.get(raw);
          const confidence: EdgeConfidence = parts.length === 1 && resolved ? "exact" : "heuristic";
          edges.push({ sourceId: scope, targetId: resolved ?? raw, type: "CALLS", line, confidence });
        }
      }
    }

    for (const child of node.namedChildren) walk(child, scope, parentSymbol, currentClass);
  }

  walk(tree.rootNode, relPath);
  return { nodes, edges };
}