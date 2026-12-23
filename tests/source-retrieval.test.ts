import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphStore } from "../src/graph/store.js";
import { indexRepository } from "../src/indexer/parser.js";
import { getSymbolSource } from "../src/graph/source-retrieval.js";
import { isSensitivePath, scanRepository } from "../src/indexer/scanner.js";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "callradius-src-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("getSymbolSource — symbol extraction (TypeScript & JS)", () => {
  it("applies nested .gitignore rules during indexing and source retrieval", async () => {
    const repo = makeTempRepo();
    mkdirSync(join(repo, "src", "private-dir"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "root-secret.ts\nsrc/*.ts\nblocked-dir/\nsrc/private-dir/\n");
    writeFileSync(join(repo, "root-secret.ts"), `export function rootSecret() {}\n`);
    writeFileSync(join(repo, "src", ".gitignore"), "private.ts\n!public.ts\n");
    writeFileSync(join(repo, "src", "private.ts"), `export function privateFn() {}\n`);
    writeFileSync(join(repo, "src", "public.ts"), `export function publicFn() {}\n`);
    writeFileSync(join(repo, "src", "private-dir", ".gitignore"), "!secret.ts\n");
    writeFileSync(join(repo, "src", "private-dir", "secret.ts"), `export function hiddenFn() {}\n`);

    const scanned = scanRepository(repo).map((file) => file.relPath);
    expect(scanned).toContain("src/public.ts");
    expect(scanned).not.toContain("root-secret.ts");
    expect(scanned).not.toContain("src/private.ts");
    expect(scanned).not.toContain("src/private-dir/secret.ts");

    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    const result = await getSymbolSource(repo, store, {
      mode: "range",
      filePath: "src/private.ts",
      startLine: 1,
      endLine: 1,
    });
    expect(result.errors?.[0]).toContain("ignored");
    store.close();
  });

  it("extracts exact, async, arrow, expression, class, method, constructor, nested, and type declarations", async () => {
    const repo = makeTempRepo();
    const code = [
      `export interface OrderItem {`,
      `  sku: string;`,
      `  qty: number;`,
      `}`,
      ``,
      `export type OrderId = string;`,
      ``,
      `export async function Customer_buy_trigger(item: OrderItem): Promise<OrderId> {`,
      `  function nestedValidate(qty: number) {`,
      `    return qty > 0;`,
      `  }`,
      `  if (!nestedValidate(item.qty)) {`,
      `    throw new Error("bad qty");`,
      `  }`,
      `  return helperArrow(item.sku);`,
      `}`,
      ``,
      `const helperArrow = (sku: string) => {`,
      `  return "ord-" + sku;`,
      `};`,
      ``,
      `export const exprFn = function (x: number) {`,
      `  return x * 2;`,
      `};`,
      ``,
      `export class CustomerService {`,
      `  private prefix: string;`,
      `  constructor(prefix: string) {`,
      `    this.prefix = prefix;`,
      `  }`,
      `  async purchase(sku: string) {`,
      `    return this.prefix + ":" + sku;`,
      `  }`,
      `}`,
      ``,
      `function nonExported() {`,
      `  return 42;`,
      `}`,
    ].join("\n");
    writeFileSync(join(repo, "src", "purchase.ts"), code);

    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    // Async exported function
    const fnRes = await getSymbolSource(repo, store, {
      symbol: "Customer_buy_trigger",
      includeLineNumbers: false,
    });
    expect(fnRes.matches).toHaveLength(1);
    expect(fnRes.matches![0]).toMatchObject({
      symbol: "Customer_buy_trigger",
      kind: "function",
      filePath: "src/purchase.ts",
      startLine: 8,
      endLine: 16,
      matchType: "exact",
      confidence: "exact",
      exported: true,
      truncated: false,
    });
    expect(fnRes.matches![0]!.source).toContain("export async function Customer_buy_trigger");
    expect(fnRes.matches![0]!.source).toContain("return helperArrow(item.sku);");
    expect(fnRes.matches![0]!.source).not.toContain("const helperArrow");

    // Nested function with parentSymbol
    const nestedRes = await getSymbolSource(repo, store, {
      symbol: "nestedValidate",
      filePath: "src/purchase.ts",
      includeLineNumbers: false,
    });
    expect(nestedRes.matches).toHaveLength(1);
    expect(nestedRes.matches![0]).toMatchObject({
      symbol: "Customer_buy_trigger.nestedValidate",
      parentSymbol: "Customer_buy_trigger",
      startLine: 9,
      endLine: 11,
    });

    // Arrow function
    const arrowRes = await getSymbolSource(repo, store, {
      symbol: "helperArrow",
      includeLineNumbers: false,
    });
    expect(arrowRes.matches).toHaveLength(1);
    expect(arrowRes.matches![0]!.source).toBe(
      `const helperArrow = (sku: string) => {\n  return "ord-" + sku;\n};`
    );

    // Function expression
    const exprRes = await getSymbolSource(repo, store, {
      symbol: "exprFn",
      includeLineNumbers: false,
    });
    expect(exprRes.matches).toHaveLength(1);
    expect(exprRes.matches![0]!.source).toContain("export const exprFn = function");
    expect(exprRes.matches![0]!.startLine).toBe(22);
    expect(exprRes.matches![0]!.endLine).toBe(24);

    // Class declaration
    const classRes = await getSymbolSource(repo, store, {
      symbol: "CustomerService",
      includeLineNumbers: false,
    });
    expect(classRes.matches).toHaveLength(1);
    expect(classRes.matches![0]).toMatchObject({
      kind: "class",
      startLine: 26,
      endLine: 34,
    });

    // Class method & constructor with parentSymbol
    const methodRes = await getSymbolSource(repo, store, {
      symbol: "purchase",
      includeLineNumbers: false,
    });
    expect(methodRes.matches).toHaveLength(1);
    expect(methodRes.matches![0]).toMatchObject({
      symbol: "CustomerService.purchase",
      kind: "method",
      parentSymbol: "CustomerService",
      startLine: 31,
      endLine: 33,
    });

    const ctorRes = await getSymbolSource(repo, store, {
      symbol: "constructor",
      filePath: "src/purchase.ts",
      includeLineNumbers: false,
    });
    expect(ctorRes.matches).toHaveLength(1);
    expect(ctorRes.matches![0]).toMatchObject({
      symbol: "CustomerService.constructor",
      kind: "method",
      parentSymbol: "CustomerService",
      startLine: 28,
      endLine: 30,
    });

    // Non-exported function
    const privRes = await getSymbolSource(repo, store, {
      symbol: "nonExported",
      includeLineNumbers: false,
    });
    expect(privRes.matches).toHaveLength(1);
    expect(privRes.matches![0]).toMatchObject({
      exported: false,
      startLine: 36,
      endLine: 38,
    });

    // Interface & type alias via filePath + Tree-sitter
    const ifaceRes = await getSymbolSource(repo, store, {
      symbol: "OrderItem",
      filePath: "src/purchase.ts",
      includeLineNumbers: false,
    });
    expect(ifaceRes.matches).toHaveLength(1);
    expect(ifaceRes.matches![0]).toMatchObject({
      kind: "interface",
      startLine: 1,
      endLine: 4,
    });

    const typeRes = await getSymbolSource(repo, store, {
      symbol: "OrderId",
      filePath: "src/purchase.ts",
      includeLineNumbers: false,
    });
    expect(typeRes.matches).toHaveLength(1);
    expect(typeRes.matches![0]).toMatchObject({
      kind: "type",
      startLine: 6,
      endLine: 6,
    });

    store.close();
  });

  it("handles multiple symbols with identical names across files and disambiguates with filePath", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "a.ts"),
      `export function validate(x: string) {\n  return x.length > 0;\n}\n`
    );
    writeFileSync(
      join(repo, "src", "b.ts"),
      `export function validate(x: number) {\n  return x > 0;\n}\n`
    );

    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const all = await getSymbolSource(repo, store, { symbol: "validate" });
    expect(all.matches).toHaveLength(2);
    expect(all.matches!.map((m) => m.filePath).sort()).toEqual(["src/a.ts", "src/b.ts"]);

    const onlyB = await getSymbolSource(repo, store, {
      symbol: "validate",
      filePath: "src/b.ts",
    });
    expect(onlyB.matches).toHaveLength(1);
    expect(onlyB.matches![0]!.filePath).toBe("src/b.ts");

    store.close();
  });

  it("includes compact caller and related symbol summaries when requested and returns suggestions when missing", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "lib.ts"),
      `export function leaf() { return 1; }\n` +
        `export function Customer_buy_trigger() { return leaf(); }\n`
    );
    writeFileSync(
      join(repo, "src", "api.ts"),
      `import { Customer_buy_trigger } from "./lib.js";\n` +
        `export function route() { return Customer_buy_trigger(); }\n`
    );

    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const res = await getSymbolSource(repo, store, {
      symbol: "Customer_buy_trigger",
      includeCallers: true,
      maxCallers: 5,
      includeRelated: true,
    });
    expect(res.matches).toHaveLength(1);
    expect(res.matches![0]!.callers).toEqual([
      expect.objectContaining({
        sourceId: "src/api.ts#route",
        type: "CALLS",
        confidence: "exact",
      }),
    ]);
    expect(res.matches![0]!.related).toEqual([
      expect.objectContaining({
        targetId: "src/lib.ts#leaf",
        type: "CALLS",
      }),
    ]);

    const missing = await getSymbolSource(repo, store, { symbol: "Customer_buy_trigg" });
    expect(missing.matches!.some((m) => m.matchType === "exact")).toBe(false);
    expect(missing.note).toBeUndefined(); // partial match returned

    const totallyMissing = await getSymbolSource(repo, store, { symbol: "doesNotExistAnywhere" });
    expect(totallyMissing.matches).toHaveLength(0);
    expect(totallyMissing.note).toContain("No symbol found");

    store.close();
  });
});

describe("getSymbolSource — syntax correctness", () => {
  it("handles braces in strings, comments, template literals, nested blocks, multiline declarations, and Unicode", async () => {
    const repo = makeTempRepo();
    const code = [
      `export async function trickySyntax(`,
      `  input: string,`,
      `  count: number`,
      `): Promise<string> {`,
      `  // closing brace in comment: } } }`,
      `  /* opening { and closing } inside block comment */`,
      `  const s1 = "} not the end {";`,
      `  const s2 = 'another } brace';`,
      `  const tpl = \`value -> \${count > 0 ? "{ok}" : "{bad}"} 🚀\`;`,
      `  if (input.length > 0) {`,
      `    try {`,
      `      return s1 + s2 + tpl;`,
      `    } catch {`,
      `      return "fallback";`,
      `    }`,
      `  }`,
      `  return "empty";`,
      `}`,
      ``,
      `export function afterTricky() {`,
      `  return true;`,
      `}`,
    ].join("\n");
    writeFileSync(join(repo, "src", "tricky.ts"), code);

    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const res = await getSymbolSource(repo, store, {
      symbol: "trickySyntax",
      includeLineNumbers: false,
    });
    expect(res.matches).toHaveLength(1);
    expect(res.matches![0]!.startLine).toBe(1);
    expect(res.matches![0]!.endLine).toBe(18);
    expect(res.matches![0]!.source).toContain("🚀");
    expect(res.matches![0]!.source).toContain(`return "empty";`);
    expect(res.matches![0]!.source).not.toContain("afterTricky");

    store.close();
  });
});

describe("getSymbolSource — multi-language extraction", () => {
  it("extracts JavaScript functions accurately", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "util.js"),
      `export function greet(name) {\n  return \`hi \${name} }\`;\n}\nexport function other() { return 1; }\n`
    );
    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const res = await getSymbolSource(repo, store, { symbol: "greet", includeLineNumbers: false });
    expect(res.matches).toHaveLength(1);
    expect(res.matches![0]).toMatchObject({ language: "javascript", startLine: 1, endLine: 3 });
    expect(res.matches![0]!.source).not.toContain("other");
    store.close();
  });

  it("extracts Python decorated functions, async functions, classes, and methods", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "service.py"),
      [
        `def decorator(fn):`,
        `    return fn`,
        ``,
        `@decorator`,
        `async def fetch_data(url):`,
        `    return f"{url} }}"`,
        ``,
        `class Worker:`,
        `    def run(self):`,
        `        return 42`,
      ].join("\n")
    );
    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const fnRes = await getSymbolSource(repo, store, {
      symbol: "fetch_data",
      includeLineNumbers: false,
    });
    expect(fnRes.matches).toHaveLength(1);
    expect(fnRes.matches![0]).toMatchObject({
      language: "python",
      startLine: 4,
      endLine: 6,
    });
    expect(fnRes.matches![0]!.source).toContain("@decorator");

    const methodRes = await getSymbolSource(repo, store, {
      symbol: "run",
      includeLineNumbers: false,
    });
    expect(methodRes.matches).toHaveLength(1);
    expect(methodRes.matches![0]).toMatchObject({
      language: "python",
      parentSymbol: "Worker",
      startLine: 9,
      endLine: 10,
    });
    store.close();
  });

  it("extracts Rust functions, attributes, structs, and impl methods", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "lib.rs"),
      [
        `pub struct Engine {`,
        `    pub speed: u32,`,
        `}`,
        ``,
        `impl Engine {`,
        `    #[allow(dead_code)]`,
        `    pub fn start(&self) -> u32 {`,
        `        self.speed`,
        `    }`,
        `}`,
      ].join("\n")
    );
    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const startRes = await getSymbolSource(repo, store, {
      symbol: "start",
      includeLineNumbers: false,
    });
    expect(startRes.matches).toHaveLength(1);
    expect(startRes.matches![0]).toMatchObject({
      language: "rust",
      parentSymbol: "Engine",
      startLine: 6,
      endLine: 9,
    });
    expect(startRes.matches![0]!.source).toContain("#[allow(dead_code)]");
    store.close();
  });

  it("extracts Go functions and receiver methods", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "server.go"),
      [
        `package main`,
        ``,
        `type Server struct {`,
        `  Port int`,
        `}`,
        ``,
        `func (s *Server) Listen() int {`,
        `  return s.Port`,
        `}`,
      ].join("\n")
    );
    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const res = await getSymbolSource(repo, store, { symbol: "Listen", includeLineNumbers: false });
    expect(res.matches).toHaveLength(1);
    expect(res.matches![0]).toMatchObject({
      language: "go",
      parentSymbol: "Server",
      startLine: 7,
      endLine: 9,
    });
    store.close();
  });

  it("extracts Java classes and methods", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "Greeter.java"),
      [
        `public class Greeter {`,
        `  public String hello(String name) {`,
        `    return "hi " + name + " }";`,
        `  }`,
        `}`,
      ].join("\n")
    );
    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const res = await getSymbolSource(repo, store, { symbol: "hello", includeLineNumbers: false });
    expect(res.matches).toHaveLength(1);
    expect(res.matches![0]).toMatchObject({
      language: "java",
      parentSymbol: "Greeter",
      startLine: 2,
      endLine: 4,
    });
    store.close();
  });

  it("extracts C and C++ functions and classes", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "calc.c"),
      `int add(int a, int b) {\n  return a + b;\n}\n`
    );
    writeFileSync(
      join(repo, "src", "box.cpp"),
      `class Box {\npublic:\n  int size() {\n    return 10;\n  }\n};\n`
    );
    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const cRes = await getSymbolSource(repo, store, { symbol: "add", includeLineNumbers: false });
    expect(cRes.matches).toHaveLength(1);
    expect(cRes.matches![0]).toMatchObject({ language: "c", startLine: 1, endLine: 3 });

    const cppRes = await getSymbolSource(repo, store, { symbol: "size", includeLineNumbers: false });
    expect(cppRes.matches).toHaveLength(1);
    expect(cppRes.matches![0]).toMatchObject({
      language: "cpp",
      parentSymbol: "Box",
      startLine: 3,
      endLine: 5,
    });
    store.close();
  });
});

describe("getSymbolSource — text and range modes", () => {
  it("finds text occurrences with context lines and distinguishes definitions from usages", async () => {
    const repo = makeTempRepo();
    const lines = [
      `// line 1`,
      `// line 2`,
      `// line 3`,
      `export function trigger() {`,
      `  return 1;`,
      `}`,
      `// line 7`,
      `// line 8`,
      `export function caller() {`,
      `  return trigger();`,
      `}`,
    ];
    writeFileSync(join(repo, "src", "flow.ts"), lines.join("\n"));

    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const res = await getSymbolSource(repo, store, {
      mode: "text",
      query: "trigger",
      contextLines: 2,
    });
    expect(res.textMatches).toHaveLength(2);
    expect(res.textMatches![0]).toMatchObject({
      filePath: "src/flow.ts",
      line: 4,
      startLine: 2,
      endLine: 6,
      isDefinition: true,
      definitionSymbol: "trigger",
    });
    expect(res.textMatches![1]).toMatchObject({
      filePath: "src/flow.ts",
      line: 10,
      startLine: 8,
      endLine: 11,
      isDefinition: false,
    });

    const empty = await getSymbolSource(repo, store, { mode: "text", query: "NO_SUCH_TOKEN" });
    expect(empty.textMatches).toHaveLength(0);
    expect(empty.note).toContain("No text occurrences");

    store.close();
  });

  it("retrieves valid line ranges and rejects invalid ranges", async () => {
    const repo = makeTempRepo();
    writeFileSync(join(repo, "src", "r.ts"), `a\nb\nc\nd\ne\n`);
    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const ok = await getSymbolSource(repo, store, {
      mode: "range",
      filePath: "src/r.ts",
      startLine: 2,
      endLine: 4,
      includeLineNumbers: false,
    });
    expect(ok.range).toMatchObject({
      startLine: 2,
      endLine: 4,
      source: "b\nc\nd",
      truncated: false,
    });

    const inverted = await getSymbolSource(repo, store, {
      mode: "range",
      filePath: "src/r.ts",
      startLine: 4,
      endLine: 2,
    });
    expect(inverted.errors?.[0]).toContain("Invalid line range");

    const pastEof = await getSymbolSource(repo, store, {
      mode: "range",
      filePath: "src/r.ts",
      startLine: 99,
      endLine: 105,
    });
    expect(pastEof.errors?.[0]).toContain("exceeds total lines");

    store.close();
  });
});

describe("getSymbolSource — reliability, security, truncation, and legacy DB compatibility", () => {
  it("handles stale modified files, deleted symbols, missing files, and unsupported languages", async () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "src", "mod.ts"),
      `export function greet() {\n  return "v1";\n}\n`
    );
    writeFileSync(join(repo, "src", "notes.txt"), "plain text");

    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    // Edit file WITHOUT re-indexing -> staleness detected & fresh source returned
    writeFileSync(
      join(repo, "src", "mod.ts"),
      `export function greet() {\n  return "v2";\n}\n`
    );
    const staleRes = await getSymbolSource(repo, store, {
      symbol: "greet",
      includeLineNumbers: false,
    });
    expect(staleRes.matches).toHaveLength(1);
    expect(staleRes.matches![0]!.stale).toBe(true);
    expect(staleRes.matches![0]!.source).toContain(`"v2"`);

    // Delete symbol from file -> no crash, empty matches
    writeFileSync(join(repo, "src", "mod.ts"), `export const x = 1;\n`);
    const deletedSym = await getSymbolSource(repo, store, { symbol: "greet" });
    expect(deletedSym.matches).toHaveLength(0);

    // Delete file completely -> graceful error
    rmSync(join(repo, "src", "mod.ts"));
    const missingFile = await getSymbolSource(repo, store, { symbol: "greet" });
    expect(missingFile.matches).toHaveLength(0);
    expect(missingFile.errors?.[0]).toMatch(/does not exist|not found/i);

    // Unsupported language
    const unsupported = await getSymbolSource(repo, store, {
      symbol: "plain",
      filePath: "src/notes.txt",
    });
    expect(unsupported.matches).toHaveLength(0);
    expect(unsupported.errors?.[0]).toContain("Unsupported language");

    store.close();
  });

  it("enforces truncation controls without silently dropping lines", async () => {
    const repo = makeTempRepo();
    const body = Array.from({ length: 40 }, (_, i) => `  const v${i} = ${i};`).join("\n");
    writeFileSync(
      join(repo, "src", "long.ts"),
      `export function longFn() {\n${body}\n  return v0;\n}\n`
    );
    const store = new GraphStore(join(repo, ".callradius", "index.db"));
    await indexRepository(repo, store);

    const res = await getSymbolSource(repo, store, {
      symbol: "longFn",
      maxLines: 10,
    });
    expect(res.truncated).toBe(true);
    expect(res.matches![0]).toMatchObject({
      startLine: 1,
      endLine: 43,
      totalLines: 43,
      truncated: true,
    });
    expect(res.matches![0]!.truncationReason).toContain("maxLines");
    store.close();
  });

  it("blocks path traversal, sensitive credential files, large files, and symlink escapes", async () => {
    const base = makeTempRepo();
    const repo = join(base, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(base, "secret.ts"), `export function secret() { return "NO"; }\n`);
    writeFileSync(join(repo, ".env"), `API_KEY=TOP_SECRET\n`);
    writeFileSync(join(repo, "src", "big.ts"), "export function x() {}\n" + " ".repeat(1_100_000));

    const store = new GraphStore(join(repo, ".callradius", "index.db"));

    expect(isSensitivePath(".env")).toBe(true);
    expect(isSensitivePath("config/.env.production")).toBe(true);
    expect(isSensitivePath("keys/id_rsa")).toBe(true);
    expect(isSensitivePath("certs/server.pem")).toBe(true);
    expect(isSensitivePath("src/env.ts")).toBe(false);

    const trav = await getSymbolSource(repo, store, {
      mode: "range",
      filePath: "../secret.ts",
      startLine: 1,
      endLine: 1,
    });
    expect(trav.errors?.[0]).toContain("escapes");

    const envRes = await getSymbolSource(repo, store, {
      mode: "range",
      filePath: ".env",
      startLine: 1,
      endLine: 1,
    });
    expect(envRes.errors?.[0]).toContain("sensitive");

    const bigRes = await getSymbolSource(repo, store, {
      mode: "range",
      filePath: "src/big.ts",
      startLine: 1,
      endLine: 1,
    });
    expect(bigRes.errors?.[0]).toContain("maximum allowed size");

    // Symlink escape attempt (skip if OS disallows symlink creation without privileges)
    try {
      symlinkSync(join(base, "secret.ts"), join(repo, "src", "link.ts"));
      const symRes = await getSymbolSource(repo, store, {
        mode: "range",
        filePath: "src/link.ts",
        startLine: 1,
        endLine: 1,
      });
      expect(symRes.errors?.[0]).toContain("Symlinks are not allowed");
    } catch {
      // Unprivileged Windows environment cannot create symlinks
    }

    store.close();
  });

  it("migrates legacy pre-upgrade SQLite databases without losing data", async () => {
    const repo = makeTempRepo();
    const dbPath = join(repo, ".callradius", "index.db");
    mkdirSync(join(repo, ".callradius"), { recursive: true });
    writeFileSync(
      join(repo, "src", "legacy.ts"),
      `export function legacyFn() {\n  return "preserved";\n}\n`
    );

    // Create a legacy v1.0.0 schema database without end_line/start_byte/end_byte/parent_symbol/language
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY,
        file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
        symbol TEXT NOT NULL,
        kind TEXT NOT NULL,
        line INTEGER NOT NULL,
        exported INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE edges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL,
        type TEXT NOT NULL,
        line INTEGER NOT NULL
      );
      INSERT INTO files VALUES ('src/legacy.ts', 'oldhash', 1);
      INSERT INTO nodes VALUES ('src/legacy.ts#legacyFn', 'src/legacy.ts', 'legacyFn', 'function', 1, 1);
    `);
    raw.close();

    const store = new GraphStore(dbPath);
    expect(store.searchSymbols("legacyFn")).toHaveLength(1);

    // Even before re-indexing, getSymbolSource falls back to single-file Tree-sitter parsing!
    const res = await getSymbolSource(repo, store, {
      symbol: "legacyFn",
      includeLineNumbers: false,
    });
    expect(res.matches).toHaveLength(1);
    expect(res.matches![0]!.source).toContain(`return "preserved";`);
    expect(res.matches![0]!.stale).toBe(true);

    store.close();
  });
});
