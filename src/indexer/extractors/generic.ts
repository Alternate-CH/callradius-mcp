import type Parser from "web-tree-sitter";
import type { GraphEdge, GraphNode, NodeKind } from "../../graph/store.js";

export interface LangSpec {
  declTypes: Record<string, NodeKind>;
  callTypes: string[];
  importTypes: string[];
}

export const LANG_SPECS: Record<string, LangSpec> = {
  rust: {
    declTypes: { function_item: "function", struct_item: "class", trait_item: "interface" },
    callTypes: ["call_expression"],
    importTypes: ["use_declaration"],
  },
  go: {
    declTypes: { function_declaration: "function", method_declaration: "function", type_spec: "interface" },
    callTypes: ["call_expression"],
    importTypes: ["import_spec"],
  },
  java: {
    declTypes: { method_declaration: "function", class_declaration: "class", interface_declaration: "interface" },
    callTypes: ["method_invocation", "object_creation_expression"],
    importTypes: ["import_declaration"],
  },
  c: {
    declTypes: { function_definition: "function", struct_specifier: "class" },
    callTypes: ["call_expression"],
    importTypes: ["preproc_include"],
  },
  cpp: {
    declTypes: { function_definition: "function", class_specifier: "class", struct_specifier: "class" },
    callTypes: ["call_expression"],
    importTypes: ["preproc_include"],
  },
};

function extractDeclarationName(node: Parser.SyntaxNode): string | undefined {
  const direct = node.childForFieldName("name")?.text;
  if (direct) return direct;

  // C/C++ function_definition stores the identifier inside a nested declarator field
  if (node.type === "function_definition") {
    let current: Parser.SyntaxNode | null = node.childForFieldName("declarator");
    while (current) {
      if (current.type === "identifier" || current.type === "field_identifier") {
        return current.text;
      }
      if (current.type === "qualified_identifier") {
        return current.childForFieldName("name")?.text ?? current.text;
      }
      if (
        current.type === "function_declarator" ||
        current.type === "pointer_declarator" ||
        current.type === "reference_declarator"
      ) {
        current = current.childForFieldName("declarator");
        continue;
      }
      current = current.namedChildren[0] ?? null;
    }
  }

  return undefined;
}

export function extractGenericGraph(
  relPath: string,
  tree: Parser.Tree,
  spec: LangSpec
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [
    { id: relPath, filePath: relPath, symbol: relPath, kind: "file", line: 1, exported: true },
  ];
  const edges: GraphEdge[] = [];
  const localSymbols = new Map<string, string>();

  for (const imp of tree.rootNode.descendantsOfType(spec.importTypes)) {
    const cleaned = imp.text.replace(/^(use|import|#include)\s+/, "").replace(/[;"<>]/g, "").trim();
    if (cleaned) {
      edges.push({ sourceId: relPath, targetId: cleaned, type: "IMPORTS", line: imp.startPosition.row + 1 });
    }
  }

  for (const decl of tree.rootNode.descendantsOfType(Object.keys(spec.declTypes))) {
    const name = extractDeclarationName(decl);
    if (name) localSymbols.set(name, `${relPath}#${name}`);
  }

  function walk(node: Parser.SyntaxNode, scope: string): void {
    const line = node.startPosition.row + 1;
    const kind = spec.declTypes[node.type];

    if (kind) {
      const symbol = extractDeclarationName(node);
      if (symbol) {
        const id = `${relPath}#${symbol}`;
        nodes.push({ id, filePath: relPath, symbol, kind, line, exported: true });
        for (const child of node.namedChildren) walk(child, id);
        return;
      }
    }

    if (spec.callTypes.includes(node.type)) {
      const fnNode =
        node.childForFieldName("function") ??
        node.childForFieldName("name") ??
        node.childForFieldName("type");
      if (fnNode) {
        const raw = fnNode.text.split(/\.|::/).pop() ?? fnNode.text;
        edges.push({ sourceId: scope, targetId: localSymbols.get(raw) ?? raw, type: "CALLS", line });
      }
    }

    for (const child of node.namedChildren) walk(child, scope);
  }

  walk(tree.rootNode, relPath);
  return { nodes, edges };
}