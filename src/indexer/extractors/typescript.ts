import { posix } from "node:path";
import type Parser from "web-tree-sitter";
import type { EdgeConfidence, GraphEdge, GraphNode } from "../../graph/store.js";

function resolveImportPath(
  fromRelPath: string,
  specifier: string,
  knownFiles: Set<string>
): string {
  if (!specifier.startsWith(".")) return specifier;

  const base = posix.normalize(posix.join(posix.dirname(fromRelPath), specifier));
  const stem = base.replace(/\.(js|jsx|mjs|cjs)$/, "");

  const candidates = [
    base,
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.js`,
    `${stem}.jsx`,
    `${stem}/index.ts`,
    `${stem}/index.tsx`,
    `${stem}/index.js`,
  ];

  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return base;
}

export function extractTypeScriptGraph(
  relPath: string,
  tree: Parser.Tree,
  knownFiles: Set<string>
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [
    { id: relPath, filePath: relPath, symbol: relPath, kind: "file", line: 1, exported: true },
  ];
  const edges: GraphEdge[] = [];

  // Maps local identifier -> canonical node ID (e.g. "src/graph/store.ts#GraphStore")
  const importedSymbols = new Map<string, string>();
  const namespaceImports = new Map<string, string>();
  const localSymbols = new Map<string, string>();

  // Pass 1: Collect imports and local declarations
  for (const imp of tree.rootNode.descendantsOfType("import_statement")) {
    const sourceNode = imp.childForFieldName("source");
    if (!sourceNode) continue;

    const rawSpecifier = sourceNode.text.replace(/['"]/g, "");
    const targetFile = resolveImportPath(relPath, rawSpecifier, knownFiles);
    edges.push({
      sourceId: relPath,
      targetId: targetFile,
      type: "IMPORTS",
      line: imp.startPosition.row + 1,
      confidence: knownFiles.has(targetFile) ? "exact" : "heuristic",
    });

    for (const spec of imp.descendantsOfType("import_specifier")) {
      const orig = spec.childForFieldName("name")?.text;
      const alias = spec.childForFieldName("alias")?.text ?? orig;
      if (orig && alias) {
        importedSymbols.set(alias, `${targetFile}#${orig}`);
      }
    }

    for (const ns of imp.descendantsOfType("namespace_import")) {
      const alias = ns.namedChildren.find((c) => c.type === "identifier")?.text;
      if (alias) {
        namespaceImports.set(alias, targetFile);
      }
    }

    const clause = imp.namedChildren.find((c) => c.type === "import_clause");
    const defaultId = clause?.namedChildren.find((c) => c.type === "identifier")?.text;
    if (defaultId) {
      importedSymbols.set(defaultId, `${targetFile}#default`);
    }
  }

  for (const decl of tree.rootNode.descendantsOfType(["function_declaration", "class_declaration"])) {
    const name = decl.childForFieldName("name")?.text;
    if (name) {
      localSymbols.set(name, `${relPath}#${name}`);
    }
  }

  function resolveSymbolWithConfidence(name: string): { targetId: string; confidence: EdgeConfidence } {
    const resolved = importedSymbols.get(name) ?? localSymbols.get(name);
    if (resolved) return { targetId: resolved, confidence: "exact" };
    return { targetId: name, confidence: "heuristic" };
  }

  function isExported(node: Parser.SyntaxNode): boolean {
    let parent = node.parent;
    while (parent) {
      if (parent.type === "export_statement") return true;
      parent = parent.parent;
    }
    return false;
  }

  // Pass 2: Walk AST to emit declaration nodes and resolved CALLS edges
  function walk(node: Parser.SyntaxNode, currentScope: string, currentClass?: string): void {
    const line = node.startPosition.row + 1;

    if (node.type === "function_declaration" || node.type === "class_declaration") {
      const nameNode =
        node.childForFieldName("name") ??
        node.namedChildren.find((child) =>
          child.type === "identifier" || child.type === "type_identifier"
        );
      if (nameNode) {
        const symbol = nameNode.text;
        const id = `${relPath}#${symbol}`;
        const exported = node.parent?.type === "export_statement";
        const kind = node.type === "class_declaration" ? "class" : "function";
        nodes.push({ id, filePath: relPath, symbol, kind, line, exported });

        if (node.type === "class_declaration") {
          for (const child of node.namedChildren) {
            if (child.type === "class_heritage") {
              const extendsClause = child.namedChildren.find((c) => c.type === "extends_clause");
              const baseNode = extendsClause?.namedChildren[0];
              if (baseNode?.text) {
                const { targetId, confidence } = resolveSymbolWithConfidence(baseNode.text);
                edges.push({
                  sourceId: id,
                  targetId,
                  type: "EXTENDS",
                  line: baseNode.startPosition.row + 1,
                  confidence,
                });
              }
            }
          }
        }

        for (const child of node.namedChildren) {
          walk(child, id, node.type === "class_declaration" ? symbol : currentClass);
        }
        return;
      }
    }

    if (node.type === "method_definition") {
      const methodName = node.childForFieldName("name")?.text;
      if (methodName) {
        const symbolName = currentClass ? `${currentClass}.${methodName}` : methodName;
        const methodId = `${relPath}#${symbolName}`;
        nodes.push({
          id: methodId,
          filePath: relPath,
          symbol: symbolName,
          kind: "method",
          line,
          exported: false,
        });
        for (const child of node.namedChildren) {
          walk(child, methodId, currentClass);
        }
        return;
      }
    }

    if (node.type === "variable_declarator") {
      const varName = node.childForFieldName("name")?.text;
      const valueNode = node.childForFieldName("value");
      if (
        varName &&
        valueNode &&
        (valueNode.type === "arrow_function" || valueNode.type === "function_expression")
      ) {
        const fnId = `${relPath}#${varName}`;
        nodes.push({
          id: fnId,
          filePath: relPath,
          symbol: varName,
          kind: "function",
          line,
          exported: isExported(node),
        });
        walk(valueNode, fnId, currentClass);
        return;
      }
    }

    if (node.type === "call_expression") {
      const fnNode = node.childForFieldName("function");
      if (fnNode) {
        let targetId: string;
        let confidence: EdgeConfidence;
        if (fnNode.type === "member_expression") {
          const obj = fnNode.childForFieldName("object")?.text ?? "";
          const prop = fnNode.childForFieldName("property")?.text ?? "";
          const nsFile = namespaceImports.get(obj);
          if (nsFile) {
            targetId = `${nsFile}#${prop}`;
            confidence = "exact";
          } else {
            // Member calls like obj.method() cannot be type-resolved without a type checker
            targetId = resolveSymbolWithConfidence(prop).targetId;
            confidence = "heuristic";
          }
        } else {
          ({ targetId, confidence } = resolveSymbolWithConfidence(fnNode.text));
        }
        edges.push({ sourceId: currentScope, targetId, type: "CALLS", line, confidence });
      }
    }

    if (node.type === "new_expression") {
      const ctorNode = node.childForFieldName("constructor");
      if (ctorNode) {
        const { targetId, confidence } = resolveSymbolWithConfidence(ctorNode.text);
        edges.push({ sourceId: currentScope, targetId, type: "CALLS", line, confidence });
      }
    }

    for (const child of node.namedChildren) {
      walk(child, currentScope, currentClass);
    }
  }

  walk(tree.rootNode, relPath);
  return { nodes, edges };
}