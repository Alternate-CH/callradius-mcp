import type Parser from "web-tree-sitter";
import type { NodeKind } from "../../graph/store.js";

export interface SymbolBoundary {
  /** Qualified symbol name (e.g. "CustomerService.buy" or "helper"). */
  symbol: string;
  /** Unqualified declaration name (e.g. "buy" or "helper"). */
  bareName: string;
  kind: NodeKind;
  /** 1-based inclusive start line in source file. */
  startLine: number;
  /** 1-based inclusive end line in source file. */
  endLine: number;
  /** 0-based UTF-16 code-unit offset start (matches Tree-sitter startIndex). */
  startByte: number;
  /** 0-based UTF-16 code-unit offset end (exclusive). */
  endByte: number;
  exported: boolean;
  /** Containing class, struct, impl target, or enclosing function name when nested. */
  parentSymbol?: string;
  language: string;
}

function makeBoundary(
  spanNode: Parser.SyntaxNode,
  opts: {
    symbol: string;
    bareName: string;
    kind: NodeKind;
    exported: boolean;
    parentSymbol?: string;
    language: string;
  }
): SymbolBoundary {
  return {
    symbol: opts.symbol,
    bareName: opts.bareName,
    kind: opts.kind,
    startLine: spanNode.startPosition.row + 1,
    endLine: spanNode.endPosition.row + 1,
    startByte: spanNode.startIndex,
    endByte: spanNode.endIndex,
    exported: opts.exported,
    ...(opts.parentSymbol ? { parentSymbol: opts.parentSymbol } : {}),
    language: opts.language,
  };
}

/**
 * Lift a TypeScript/JS declaration node up to include its `export` statement
 * and/or single-declarator `const`/`let`/`var` statement when appropriate.
 */
function liftTsSpan(node: Parser.SyntaxNode): { spanNode: Parser.SyntaxNode; exported: boolean } {
  let span = node;
  let exported = false;

  // For variable_declarator, lift to lexical_declaration / variable_declaration if it is the sole declarator.
  if (span.type === "variable_declarator" && span.parent) {
    const decl = span.parent;
    if (decl.type === "lexical_declaration" || decl.type === "variable_declaration") {
      const declarators = decl.namedChildren.filter((c) => c.type === "variable_declarator");
      if (declarators.length === 1) {
        span = decl;
      }
    }
  }

  // Lift directly wrapped export_statement (e.g. `export async function foo() {}`, `export class A {}`).
  if (span.parent?.type === "export_statement") {
    span = span.parent;
    exported = true;
  } else {
    // Still detect exported status for multi-declarator `export const a = () => {}, b = () => {}`
    let p = node.parent;
    while (p) {
      if (p.type === "export_statement") {
        exported = true;
        break;
      }
      if (p.type === "statement_block" || p.type === "class_body" || p.type === "program") {
        break;
      }
      p = p.parent;
    }
  }

  return { spanNode: span, exported };
}

function extractTsBoundaries(tree: Parser.Tree, language: string): SymbolBoundary[] {
  const results: SymbolBoundary[] = [];

  function walk(node: Parser.SyntaxNode, parentSymbol?: string): void {
    if (
      node.type === "function_declaration" ||
      node.type === "generator_function_declaration" ||
      node.type === "class_declaration" ||
      node.type === "interface_declaration" ||
      node.type === "type_alias_declaration"
    ) {
      const nameNode =
        node.childForFieldName("name") ??
        node.namedChildren.find(
          (c) => c.type === "identifier" || c.type === "type_identifier"
        );
      if (nameNode) {
        const bareName = nameNode.text;
        const kind: NodeKind =
          node.type === "class_declaration"
            ? "class"
            : node.type === "interface_declaration"
            ? "interface"
            : node.type === "type_alias_declaration"
            ? "type"
            : "function";
        const { spanNode, exported } = liftTsSpan(node);
        const symbol =
          parentSymbol && (kind === "function" || kind === "class")
            ? `${parentSymbol}.${bareName}`
            : bareName;

        results.push(
          makeBoundary(spanNode, {
            symbol,
            bareName,
            kind,
            exported,
            parentSymbol,
            language,
          })
        );

        const nextParent =
          node.type === "class_declaration" ||
          node.type === "function_declaration" ||
          node.type === "generator_function_declaration"
            ? symbol
            : parentSymbol;
        for (const child of node.namedChildren) {
          walk(child, nextParent);
        }
        return;
      }
    }

    if (node.type === "method_definition") {
      const nameNode = node.childForFieldName("name");
      if (nameNode) {
        const bareName = nameNode.text;
        const symbol = parentSymbol ? `${parentSymbol}.${bareName}` : bareName;
        results.push(
          makeBoundary(node, {
            symbol,
            bareName,
            kind: "method",
            exported: false,
            parentSymbol,
            language,
          })
        );
        for (const child of node.namedChildren) {
          walk(child, symbol);
        }
        return;
      }
    }

    if (node.type === "variable_declarator") {
      const nameNode = node.childForFieldName("name");
      const valueNode = node.childForFieldName("value");
      if (
        nameNode &&
        valueNode &&
        (valueNode.type === "arrow_function" ||
          valueNode.type === "function_expression" ||
          valueNode.type === "generator_function")
      ) {
        const bareName = nameNode.text;
        const { spanNode, exported } = liftTsSpan(node);
        const symbol = parentSymbol ? `${parentSymbol}.${bareName}` : bareName;
        results.push(
          makeBoundary(spanNode, {
            symbol,
            bareName,
            kind: "function",
            exported,
            parentSymbol,
            language,
          })
        );
        walk(valueNode, symbol);
        return;
      }
    }

    for (const child of node.namedChildren) {
      walk(child, parentSymbol);
    }
  }

  walk(tree.rootNode);
  return results;
}

function extractPythonBoundaries(tree: Parser.Tree): SymbolBoundary[] {
  const results: SymbolBoundary[] = [];

  function walk(node: Parser.SyntaxNode, parentSymbol?: string, classSymbol?: string): void {
    if (node.type === "function_definition" || node.type === "class_definition") {
      const nameNode = node.childForFieldName("name");
      if (nameNode) {
        const bareName = nameNode.text;
        const isClass = node.type === "class_definition";
        const kind: NodeKind =
          isClass ? "class" : classSymbol && parentSymbol === classSymbol ? "method" : "function";
        const spanNode =
          node.parent?.type === "decorated_definition" ? node.parent : node;
        const symbol = parentSymbol ? `${parentSymbol}.${bareName}` : bareName;
        results.push(
          makeBoundary(spanNode, {
            symbol,
            bareName,
            kind,
            exported: !parentSymbol && !bareName.startsWith("_"),
            parentSymbol,
            language: "python",
          })
        );
        const qualifiedSymbol = parentSymbol ? `${parentSymbol}.${bareName}` : bareName;
        for (const child of node.namedChildren) {
          walk(child, qualifiedSymbol, isClass ? qualifiedSymbol : classSymbol);
        }
        return;
      }
    }

    for (const child of node.namedChildren) {
      walk(child, parentSymbol, classSymbol);
    }
  }

  walk(tree.rootNode);
  return results;
}

function extractRustBoundaries(tree: Parser.Tree): SymbolBoundary[] {
  const results: SymbolBoundary[] = [];

  function walk(node: Parser.SyntaxNode, implTarget?: string): void {
    if (node.type === "impl_item") {
      const typeNode = node.childForFieldName("type");
      const targetName = typeNode?.text.replace(/<.*>$/, "").trim();
      for (const child of node.namedChildren) {
        walk(child, targetName || implTarget);
      }
      return;
    }

    const kindMap: Record<string, NodeKind> = {
      function_item: implTarget ? "method" : "function",
      struct_item: "class",
      trait_item: "interface",
      enum_item: "type",
      type_item: "type",
    };

    const kind = kindMap[node.type];
    if (kind) {
      const nameNode = node.childForFieldName("name");
      if (nameNode) {
        const bareName = nameNode.text;
        const symbol = implTarget && node.type === "function_item"
          ? `${implTarget}.${bareName}`
          : bareName;
        const isPub = node.children.some((c) => c.type === "visibility_modifier");

        // Include immediately preceding Rust attribute items (`#[...]`) when contiguous
        let startByte = node.startIndex;
        let startLine = node.startPosition.row + 1;
        let prev = node.previousNamedSibling;
        while (prev && prev.type === "attribute_item") {
          startByte = prev.startIndex;
          startLine = prev.startPosition.row + 1;
          prev = prev.previousNamedSibling;
        }

        results.push({
          symbol,
          bareName,
          kind,
          startLine,
          endLine: node.endPosition.row + 1,
          startByte,
          endByte: node.endIndex,
          exported: isPub,
          ...(implTarget && node.type === "function_item" ? { parentSymbol: implTarget } : {}),
          language: "rust",
        });

        if (node.type === "function_item" || node.type === "trait_item") {
          for (const child of node.namedChildren) {
            walk(child, bareName);
          }
        }
        return;
      }
    }

    for (const child of node.namedChildren) {
      walk(child, implTarget);
    }
  }

  walk(tree.rootNode);
  return results;
}

function extractGoReceiverName(node: Parser.SyntaxNode): string | undefined {
  const receiver = node.childForFieldName("receiver");
  if (!receiver) return undefined;
  const match = receiver.text.match(/\*?\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/);
  return match?.[1];
}

function extractGoBoundaries(tree: Parser.Tree): SymbolBoundary[] {
  const results: SymbolBoundary[] = [];

  function walk(node: Parser.SyntaxNode): void {
    if (node.type === "function_declaration") {
      const nameNode = node.childForFieldName("name");
      if (nameNode) {
        const bareName = nameNode.text;
        results.push(
          makeBoundary(node, {
            symbol: bareName,
            bareName,
            kind: "function",
            exported: /^[A-Z]/.test(bareName),
            language: "go",
          })
        );
      }
      return;
    }

    if (node.type === "method_declaration") {
      const nameNode = node.childForFieldName("name");
      if (nameNode) {
        const bareName = nameNode.text;
        const receiver = extractGoReceiverName(node);
        const symbol = receiver ? `${receiver}.${bareName}` : bareName;
        results.push(
          makeBoundary(node, {
            symbol,
            bareName,
            kind: "method",
            exported: /^[A-Z]/.test(bareName),
            parentSymbol: receiver,
            language: "go",
          })
        );
      }
      return;
    }

    if (node.type === "type_spec") {
      const nameNode = node.childForFieldName("name");
      const typeNode = node.childForFieldName("type");
      if (nameNode) {
        const bareName = nameNode.text;
        const kind: NodeKind =
          typeNode?.type === "struct_type"
            ? "class"
            : typeNode?.type === "interface_type"
            ? "interface"
            : "type";
        let spanNode = node;
        if (node.parent?.type === "type_declaration") {
          const specs = node.parent.namedChildren.filter((c) => c.type === "type_spec");
          if (specs.length === 1) spanNode = node.parent;
        }
        results.push(
          makeBoundary(spanNode, {
            symbol: bareName,
            bareName,
            kind,
            exported: /^[A-Z]/.test(bareName),
            language: "go",
          })
        );
      }
      return;
    }

    for (const child of node.namedChildren) {
      walk(child);
    }
  }

  walk(tree.rootNode);
  return results;
}

function extractJavaBoundaries(tree: Parser.Tree): SymbolBoundary[] {
  const results: SymbolBoundary[] = [];

  function walk(node: Parser.SyntaxNode, parentSymbol?: string): void {
    const kindMap: Record<string, NodeKind> = {
      class_declaration: "class",
      interface_declaration: "interface",
      enum_declaration: "type",
      record_declaration: "class",
      method_declaration: "method",
      constructor_declaration: "method",
    };

    const kind = kindMap[node.type];
    if (kind) {
      const nameNode = node.childForFieldName("name");
      if (nameNode) {
        const bareName = nameNode.text;
        const isMember = node.type === "method_declaration" || node.type === "constructor_declaration";
        const symbol = isMember && parentSymbol ? `${parentSymbol}.${bareName}` : bareName;
        const modifiers = node.namedChildren.find((c) => c.type === "modifiers");
        const exported = Boolean(modifiers?.text.includes("public"));
        results.push(
          makeBoundary(node, {
            symbol,
            bareName,
            kind,
            exported,
            parentSymbol: isMember ? parentSymbol : undefined,
            language: "java",
          })
        );
        const nextParent = isMember ? parentSymbol : bareName;
        for (const child of node.namedChildren) {
          walk(child, nextParent);
        }
        return;
      }
    }

    for (const child of node.namedChildren) {
      walk(child, parentSymbol);
    }
  }

  walk(tree.rootNode);
  return results;
}

function extractCDeclaratorName(node: Parser.SyntaxNode): { bareName: string; parentSymbol?: string } | null {
  let current: Parser.SyntaxNode | null = node;
  while (current) {
    if (current.type === "identifier" || current.type === "field_identifier") {
      return { bareName: current.text };
    }
    if (current.type === "qualified_identifier") {
      const scope = current.childForFieldName("scope")?.text;
      const name = current.childForFieldName("name")?.text;
      if (name) return { bareName: name, parentSymbol: scope };
    }
    if (current.type === "function_declarator") {
      current = current.childForFieldName("declarator");
      continue;
    }
    if (current.type === "pointer_declarator" || current.type === "reference_declarator") {
      current = current.childForFieldName("declarator");
      continue;
    }
    current = current.namedChildren[0] ?? null;
  }
  return null;
}

function extractCBoundaries(tree: Parser.Tree, language: "c" | "cpp"): SymbolBoundary[] {
  const results: SymbolBoundary[] = [];

  function walk(node: Parser.SyntaxNode, parentSymbol?: string): void {
    if (node.type === "function_definition") {
      const declarator = node.childForFieldName("declarator");
      const parsed = declarator ? extractCDeclaratorName(declarator) : null;
      if (parsed) {
        const owner = parsed.parentSymbol ?? parentSymbol;
        const symbol = owner ? `${owner}.${parsed.bareName}` : parsed.bareName;
        results.push(
          makeBoundary(node, {
            symbol,
            bareName: parsed.bareName,
            kind: owner ? "method" : "function",
            exported: true,
            parentSymbol: owner,
            language,
          })
        );
      }
      return;
    }

    if (node.type === "struct_specifier" || node.type === "class_specifier") {
      const hasBody = node.namedChildren.some((c) => c.type === "field_declaration_list");
      const nameNode = node.childForFieldName("name");
      if (hasBody && nameNode) {
        const bareName = nameNode.text;
        results.push(
          makeBoundary(node, {
            symbol: bareName,
            bareName,
            kind: "class",
            exported: true,
            language,
          })
        );
        for (const child of node.namedChildren) {
          walk(child, bareName);
        }
        return;
      }
    }

    for (const child of node.namedChildren) {
      walk(child, parentSymbol);
    }
  }

  walk(tree.rootNode);
  return results;
}

/**
 * Extract accurate Tree-sitter declaration boundaries for any supported language.
 */
export function extractSymbolBoundaries(tree: Parser.Tree, language: string): SymbolBoundary[] {
  switch (language) {
    case "typescript":
    case "tsx":
    case "javascript":
      return extractTsBoundaries(tree, language);
    case "python":
      return extractPythonBoundaries(tree);
    case "rust":
      return extractRustBoundaries(tree);
    case "go":
      return extractGoBoundaries(tree);
    case "java":
      return extractJavaBoundaries(tree);
    case "c":
    case "cpp":
      return extractCBoundaries(tree, language);
    default:
      return [];
  }
}
