import { posix } from "node:path";
import type Parser from "web-tree-sitter";
import type { BarrelReexport, EdgeConfidence, GraphEdge, GraphNode } from "../../graph/store.js";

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
  knownFiles: Set<string>,
  resolveReexport?: (filePath: string, exportedName: string) => string | undefined
): { nodes: GraphNode[]; edges: GraphEdge[]; reexports: BarrelReexport[] } {
  const nodes: GraphNode[] = [
    { id: relPath, filePath: relPath, symbol: relPath, kind: "file", line: 1, exported: true },
  ];
  const edges: GraphEdge[] = [];
  const reexports: BarrelReexport[] = [];

  // Maps local identifier -> canonical node ID (e.g. "src/graph/store.ts#GraphStore")
  const importedSymbols = new Map<string, string>();
  const namespaceImports = new Map<string, string>();
  const localSymbols = new Map<string, string>();
  const locallyExportedNames = new Set<string>();
  const resolveExport = (filePath: string, name: string): string =>
    resolveReexport?.(filePath, name) ?? `${filePath}#${name}`;

  const scopedDeclarationTypes = new Set([
    "function_declaration",
    "generator_function_declaration",
    "class_declaration",
    "interface_declaration",
    "type_alias_declaration",
  ]);
  function collectLocalSymbols(node: Parser.SyntaxNode, parentSymbol = ""): void {
    if (scopedDeclarationTypes.has(node.type) || node.type === "method_definition") {
      const name = node.childForFieldName("name")?.text;
      if (name) {
        const qualifiedName = parentSymbol ? `${parentSymbol}.${name}` : name;
        localSymbols.set(qualifiedName, `${relPath}#${qualifiedName}`);
        if (!parentSymbol) localSymbols.set(name, `${relPath}#${name}`);
        for (const child of node.namedChildren) collectLocalSymbols(child, qualifiedName);
        return;
      }
    }

    if (node.type === "variable_declarator") {
      const name = node.childForFieldName("name")?.text;
      if (name) {
        const qualifiedName = parentSymbol ? `${parentSymbol}.${name}` : name;
        localSymbols.set(qualifiedName, `${relPath}#${qualifiedName}`);
        if (!parentSymbol) localSymbols.set(name, `${relPath}#${name}`);
        const value = node.childForFieldName("value");
        const nextParent =
          value &&
          ["arrow_function", "function_expression", "generator_function"].includes(value.type)
            ? qualifiedName
            : parentSymbol;
        for (const child of node.namedChildren) collectLocalSymbols(child, nextParent);
        return;
      }
    }

    for (const child of node.namedChildren) collectLocalSymbols(child, parentSymbol);
  }
  collectLocalSymbols(tree.rootNode);

  // Pass 1: Collect imports, local declarations, and re-export metadata.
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
        importedSymbols.set(alias, resolveExport(targetFile, orig));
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
      importedSymbols.set(defaultId, resolveExport(targetFile, "default"));
    }
  }

  for (const exp of tree.rootNode.descendantsOfType("export_statement")) {
    const sourceNode = exp.childForFieldName("source");
    if (sourceNode) {
      const sourceFile = resolveImportPath(relPath, sourceNode.text.slice(1, -1), knownFiles);
      edges.push({
        sourceId: relPath,
        targetId: sourceFile,
        type: "IMPORTS",
        line: exp.startPosition.row + 1,
        confidence: knownFiles.has(sourceFile) ? "exact" : "heuristic",
      });
      const specifiers = exp.descendantsOfType("export_specifier");
      for (const specifier of specifiers) {
        const importedName = specifier.childForFieldName("name")?.text;
        const exportedName = specifier.childForFieldName("alias")?.text ?? importedName;
        if (importedName && exportedName) {
          reexports.push({ filePath: relPath, sourceFile, exportedName, importedName });
        }
      }
      if (exp.namedChildren.some((child) => child.type === "namespace_export")) {
        const identifiers = exp.descendantsOfType("identifier");
        const exportedName = identifiers[identifiers.length - 1]?.text;
        if (exportedName) {
          reexports.push({ filePath: relPath, sourceFile, exportedName, importedName: "*" });
        }
      } else if (specifiers.length === 0) {
        reexports.push({ filePath: relPath, sourceFile, exportedName: "*", importedName: "*" });
      }
      continue;
    }

    if (/^export\s+default\b/.test(exp.text)) {
      const declaration = exp.childForFieldName("declaration") ?? exp.namedChildren[0];
      if (declaration) {
        const name = declaration.childForFieldName("name")?.text;
        const anonymousDefault =
          declaration.type === "arrow_function" ||
          declaration.type === "function_expression" ||
          declaration.type === "class";
        const localName = name ?? (anonymousDefault ? "default" : declaration.text);
        reexports.push({
          filePath: relPath,
          sourceFile: relPath,
          exportedName: "default",
          importedName: localName,
        });
      }
    }

    for (const specifier of exp.descendantsOfType("export_specifier")) {
      const localName = specifier.childForFieldName("name")?.text;
      const exportedName = specifier.childForFieldName("alias")?.text ?? localName;
      if (localName) locallyExportedNames.add(localName);
      if (localName && exportedName) {
        reexports.push({
          filePath: relPath,
          sourceFile: relPath,
          exportedName,
          importedName: localName,
        });
      }
    }
  }

  function resolveSymbolWithConfidence(
    name: string,
    currentScope: string
  ): { targetId: string; confidence: EdgeConfidence } {
    const scopeSymbol =
      currentScope === relPath ? "" : currentScope.slice(relPath.length + 1);
    const scopedName = scopeSymbol ? `${scopeSymbol}.${name}` : name;
    const resolved =
      importedSymbols.get(name) ?? localSymbols.get(scopedName) ?? localSymbols.get(name);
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

    if (node.type === "export_statement" && /^export\s+default\b/.test(node.text)) {
      const declaration = node.childForFieldName("declaration") ?? node.namedChildren[0];
      if (
        declaration &&
        (declaration.type === "arrow_function" ||
          declaration.type === "function_expression" ||
          declaration.type === "class")
      ) {
        const kind = declaration.type === "class" ? "class" : "function";
        const defaultId = `${relPath}#default`;
        nodes.push({
          id: defaultId,
          filePath: relPath,
          symbol: "default",
          kind,
          line,
          exported: true,
        });
        walk(declaration, defaultId, declaration.type === "class" ? "default" : currentClass);
        return;
      }
    }

    if (
      node.type === "function_declaration" ||
      node.type === "generator_function_declaration" ||
      node.type === "class_declaration" ||
      node.type === "interface_declaration" ||
      node.type === "type_alias_declaration"
    ) {
      const nameNode =
        node.childForFieldName("name") ??
        node.namedChildren.find((child) =>
          child.type === "identifier" || child.type === "type_identifier"
        );
      if (nameNode) {
        const bareName = nameNode.text;
        const scopeSymbol = currentScope === relPath ? "" : currentScope.slice(relPath.length + 1);
        const symbol = scopeSymbol ? `${scopeSymbol}.${bareName}` : bareName;
        const id = `${relPath}#${symbol}`;
        const exported = node.parent?.type === "export_statement" || locallyExportedNames.has(symbol);
        const kind =
          node.type === "class_declaration"
            ? "class"
            : node.type === "interface_declaration"
            ? "interface"
            : node.type === "type_alias_declaration"
            ? "type"
            : "function";
        nodes.push({ id, filePath: relPath, symbol, kind, line, exported });

        if (node.type === "class_declaration") {
          for (const child of node.namedChildren) {
            if (child.type === "class_heritage") {
              const extendsClause = child.namedChildren.find((c) => c.type === "extends_clause");
              const baseNode = extendsClause?.namedChildren[0];
              if (baseNode?.text) {
                const { targetId, confidence } = resolveSymbolWithConfidence(baseNode.text, currentScope);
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
      if (varName && valueNode && (
        valueNode.type === "arrow_function" ||
        valueNode.type === "function_expression" ||
        valueNode.type === "generator_function"
      )) {
        const scopeSymbol = currentScope === relPath ? "" : currentScope.slice(relPath.length + 1);
        const qualifiedName = scopeSymbol ? `${scopeSymbol}.${varName}` : varName;
        const fnId = `${relPath}#${qualifiedName}`;
        nodes.push({
          id: fnId,
          filePath: relPath,
          symbol: qualifiedName,
          kind: "function",
          line,
          exported: isExported(node) || locallyExportedNames.has(varName),
        });
        walk(valueNode, fnId, currentClass);
        return;
      }
      if (varName) {
        nodes.push({
          id: `${relPath}#${(currentScope === relPath ? "" : `${currentScope.slice(relPath.length + 1)}.`)}${varName}`,
          filePath: relPath,
          symbol: `${(currentScope === relPath ? "" : `${currentScope.slice(relPath.length + 1)}.`)}${varName}`,
          kind: "variable",
          line,
          exported: isExported(node) || locallyExportedNames.has(varName),
        });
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
            targetId = resolveExport(nsFile, prop);
            confidence = "exact";
          } else {
            // Member calls like obj.method() cannot be type-resolved without a type checker
            targetId = resolveSymbolWithConfidence(prop, currentScope).targetId;
            confidence = "heuristic";
          }
        } else {
          ({ targetId, confidence } = resolveSymbolWithConfidence(fnNode.text, currentScope));
        }
        edges.push({ sourceId: currentScope, targetId, type: "CALLS", line, confidence });
      }
    }

    if (node.type === "new_expression") {
      const ctorNode = node.childForFieldName("constructor");
      if (ctorNode) {
        const { targetId, confidence } = resolveSymbolWithConfidence(ctorNode.text, currentScope);
        edges.push({ sourceId: currentScope, targetId, type: "CALLS", line, confidence });
      }
    }

    for (const child of node.namedChildren) {
      walk(child, currentScope, currentClass);
    }
  }

  walk(tree.rootNode, relPath);
  return { nodes, edges, reexports };
}