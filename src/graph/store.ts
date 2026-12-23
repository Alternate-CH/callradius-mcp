import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type NodeKind = "file" | "function" | "class" | "interface" | "type" | "variable" | "method";
export type EdgeType = "IMPORTS" | "CALLS" | "EXTENDS";
export type EdgeConfidence = "exact" | "heuristic";

export interface GraphNode {
  id: string;
  filePath: string;
  symbol: string;
  kind: NodeKind;
  line: number;
  exported: boolean;
  endLine?: number;
  startByte?: number;
  endByte?: number;
  parentSymbol?: string;
  language?: string;
}

export interface GraphEdge {
  sourceId: string;
  targetId: string;
  type: EdgeType;
  line: number;
  confidence?: EdgeConfidence;
}

export interface BarrelReexport {
  filePath: string;
  sourceFile: string;
  exportedName: string;
  importedName: string;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export class GraphStore {
  private db: Database.Database;

constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("busy_timeout = 5000");
    try {
      this.db.pragma("journal_mode = WAL");
    } catch {
      // Another process is already initializing WAL mode; safe to continue
    }
    this.db.pragma("foreign_keys = ON");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        path       TEXT PRIMARY KEY,
        hash       TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nodes (
        id         TEXT PRIMARY KEY,
        file_path  TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
        symbol     TEXT NOT NULL,
        kind       TEXT NOT NULL,
        line       INTEGER NOT NULL,
        exported   INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS edges (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id  TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        target_id  TEXT NOT NULL,
        type       TEXT NOT NULL,
        line       INTEGER NOT NULL,
        confidence TEXT NOT NULL DEFAULT 'heuristic'
      );

      CREATE TABLE IF NOT EXISTS barrel_reexports (
        file_path     TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
        source_file   TEXT NOT NULL,
        exported_name TEXT NOT NULL,
        imported_name TEXT NOT NULL,
        PRIMARY KEY (file_path, exported_name, source_file)
      );

      CREATE TABLE IF NOT EXISTS barrel_reexport_sources (
        file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_nodes_file ON nodes(file_path);
      CREATE INDEX IF NOT EXISTS idx_nodes_symbol ON nodes(symbol);
      CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id);
      CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id);
      CREATE INDEX IF NOT EXISTS idx_barrel_reexports_source ON barrel_reexports(source_file);
    `);

    const edgeCols = this.db.prepare("PRAGMA table_info(edges)").all() as Array<{ name: string }>;
    if (!edgeCols.some((c) => c.name === "confidence")) {
      this.db.exec("ALTER TABLE edges ADD COLUMN confidence TEXT NOT NULL DEFAULT 'heuristic'");
    }

    // Backward-compatible boundary metadata migrations for existing SQLite indexes
    const nodeCols = this.db.prepare("PRAGMA table_info(nodes)").all() as Array<{ name: string }>;
    const existingNodeCols = new Set(nodeCols.map((c) => c.name));
    const nodeMigrations: Array<[string, string]> = [
      ["end_line", "INTEGER"],
      ["start_byte", "INTEGER"],
      ["end_byte", "INTEGER"],
      ["parent_symbol", "TEXT"],
      ["language", "TEXT"],
    ];
    for (const [colName, colType] of nodeMigrations) {
      if (!existingNodeCols.has(colName)) {
        this.db.exec(`ALTER TABLE nodes ADD COLUMN ${colName} ${colType}`);
      }
    }
  }

  getFileHash(filePath: string): string | undefined {
    const row = this.db
      .prepare("SELECT hash FROM files WHERE path = ?")
      .get(filePath) as { hash: string } | undefined;
    return row?.hash;
  }

  getAllFilePaths(): string[] {
    const rows = this.db.prepare("SELECT path FROM files").all() as { path: string }[];
    return rows.map((r) => r.path);
  }

  replaceFileGraph(
    filePath: string,
    hash: string,
    nodes: GraphNode[],
    edges: GraphEdge[],
    reexports: BarrelReexport[] = [],
  ): void {
    const insertFile = this.db.prepare(`
      INSERT INTO files (path, hash, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, updated_at = excluded.updated_at
    `);
    // NOTE: edges INTO this file's symbols come from other (unchanged) files that will not be
    // re-parsed, so they must survive a re-index. Only this file's own nodes are replaced;
    // its outgoing edges go with them via ON DELETE CASCADE on edges.source_id.
    const deleteNodes = this.db.prepare("DELETE FROM nodes WHERE file_path = ?");
    const deleteReexports = this.db.prepare("DELETE FROM barrel_reexports WHERE file_path = ?");
    const markReexportsIndexed = this.db.prepare(
      "INSERT OR IGNORE INTO barrel_reexport_sources (file_path) VALUES (?)"
    );
    const insertNode = this.db.prepare(`
      INSERT OR IGNORE INTO nodes (
        id, file_path, symbol, kind, line, exported,
        end_line, start_byte, end_byte, parent_symbol, language
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertEdge = this.db.prepare(`
      INSERT INTO edges (source_id, target_id, type, line, confidence)
      VALUES (?, ?, ?, ?, ?)
    `);
    const insertReexport = this.db.prepare(`
      INSERT INTO barrel_reexports (file_path, source_file, exported_name, imported_name)
      VALUES (?, ?, ?, ?)
    `);

    const tx = this.db.transaction(() => {
      insertFile.run(filePath, hash, Date.now());
      deleteReexports.run(filePath);
      markReexportsIndexed.run(filePath);
      deleteNodes.run(filePath);
      for (const n of nodes) {
        insertNode.run(
          n.id,
          n.filePath,
          n.symbol,
          n.kind,
          n.line,
          n.exported ? 1 : 0,
          n.endLine ?? null,
          n.startByte ?? null,
          n.endByte ?? null,
          n.parentSymbol ?? null,
          n.language ?? null
        );
      }
      for (const e of edges) {
        insertEdge.run(e.sourceId, e.targetId, e.type, e.line, e.confidence ?? "heuristic");
      }
      for (const reexport of reexports) {
        insertReexport.run(
          reexport.filePath,
          reexport.sourceFile,
          reexport.exportedName,
          reexport.importedName
        );
      }
    });

    tx();
  }

  getBarrelReexports(filePath?: string): BarrelReexport[] {
    const rows = filePath
      ? this.db
          .prepare(
            `SELECT file_path AS filePath, source_file AS sourceFile,
                    exported_name AS exportedName, imported_name AS importedName
             FROM barrel_reexports WHERE file_path = ? ORDER BY exported_name`
          )
          .all(filePath)
      : this.db
          .prepare(
            `SELECT file_path AS filePath, source_file AS sourceFile,
                    exported_name AS exportedName, imported_name AS importedName
             FROM barrel_reexports ORDER BY file_path, exported_name`
          )
          .all();
    return rows as BarrelReexport[];
  }

  hasBarrelReexportIndex(filePath: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM barrel_reexport_sources WHERE file_path = ?")
        .get(filePath)
    );
  }

  findCallers(
    targetId: string
  ): Array<{ sourceId: string; type: EdgeType; line: number; confidence: EdgeConfidence }> {
    return this.db
      .prepare("SELECT source_id AS sourceId, type, line, confidence FROM edges WHERE target_id = ?")
      .all(targetId) as Array<{
      sourceId: string;
      type: EdgeType;
      line: number;
      confidence: EdgeConfidence;
    }>;
  }

  findCallees(
    sourceId: string
  ): Array<{ targetId: string; type: EdgeType; line: number; confidence: EdgeConfidence }> {
    return this.db
      .prepare(
        "SELECT target_id AS targetId, type, line, confidence FROM edges WHERE source_id = ? ORDER BY line ASC"
      )
      .all(sourceId) as Array<{
      targetId: string;
      type: EdgeType;
      line: number;
      confidence: EdgeConfidence;
    }>;
  }

  getFileSkeleton(
    filePath: string
  ): Array<{ id: string; symbol: string; kind: NodeKind; line: number; exported: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT id, symbol, kind, line, exported
         FROM nodes
         WHERE file_path = ? AND kind != 'file'
         ORDER BY line ASC`
      )
      .all(filePath) as Array<{
      id: string;
      symbol: string;
      kind: NodeKind;
      line: number;
      exported: number;
    }>;
    return rows.map((r) => ({ ...r, exported: Boolean(r.exported) }));
  }

  getNodesInFile(filePath: string): GraphNode[] {
    const rows = this.db
      .prepare(
        `SELECT id, file_path AS filePath, symbol, kind, line, exported,
                end_line AS endLine, start_byte AS startByte, end_byte AS endByte,
                parent_symbol AS parentSymbol, language
         FROM nodes
         WHERE file_path = ? AND kind != 'file'
         ORDER BY line ASC`
      )
      .all(filePath) as Array<{
      id: string;
      filePath: string;
      symbol: string;
      kind: NodeKind;
      line: number;
      exported: number;
      endLine: number | null;
      startByte: number | null;
      endByte: number | null;
      parentSymbol: string | null;
      language: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      filePath: r.filePath,
      symbol: r.symbol,
      kind: r.kind,
      line: r.line,
      exported: Boolean(r.exported),
      ...(r.endLine !== null ? { endLine: r.endLine } : {}),
      ...(r.startByte !== null ? { startByte: r.startByte } : {}),
      ...(r.endByte !== null ? { endByte: r.endByte } : {}),
      ...(r.parentSymbol !== null ? { parentSymbol: r.parentSymbol } : {}),
      ...(r.language !== null ? { language: r.language } : {}),
    }));
  }

  getNodeById(id: string): GraphNode | undefined {
    const row = this.db
      .prepare(
        `SELECT id, file_path AS filePath, symbol, kind, line, exported,
                end_line AS endLine, start_byte AS startByte, end_byte AS endByte,
                parent_symbol AS parentSymbol, language
         FROM nodes
         WHERE id = ?`
      )
      .get(id) as
      | {
          id: string;
          filePath: string;
          symbol: string;
          kind: NodeKind;
          line: number;
          exported: number;
          endLine: number | null;
          startByte: number | null;
          endByte: number | null;
          parentSymbol: string | null;
          language: string | null;
        }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      filePath: row.filePath,
      symbol: row.symbol,
      kind: row.kind,
      line: row.line,
      exported: Boolean(row.exported),
      ...(row.endLine !== null ? { endLine: row.endLine } : {}),
      ...(row.startByte !== null ? { startByte: row.startByte } : {}),
      ...(row.endByte !== null ? { endByte: row.endByte } : {}),
      ...(row.parentSymbol !== null ? { parentSymbol: row.parentSymbol } : {}),
      ...(row.language !== null ? { language: row.language } : {}),
    };
  }

  findNodesForSource(
    query: string,
    options: { filePath?: string; limit?: number } = {}
  ): Array<GraphNode & { matchRank: number }> {
    const limit = options.limit ?? 20;
    const fileClause = options.filePath ? "AND file_path = ?" : "";

    // matchRank: 0 = exact id, 1 = exact symbol, 2 = qualified suffix (.symbol), 3 = partial
    const rows = this.db
      .prepare(
        `SELECT id, file_path AS filePath, symbol, kind, line, exported,
                end_line AS endLine, start_byte AS startByte, end_byte AS endByte,
                parent_symbol AS parentSymbol, language,
                CASE
                  WHEN id = ? THEN 0
                  WHEN symbol = ? THEN 1
                  WHEN symbol LIKE ? ESCAPE '\\' THEN 2
                  ELSE 3
                END AS matchRank
         FROM nodes
         WHERE kind != 'file'
           AND (id = ? OR symbol = ? OR symbol LIKE ? ESCAPE '\\' OR symbol LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\')
           ${fileClause}
         ORDER BY matchRank ASC, exported DESC, line ASC
         LIMIT ?`
      )
      .all(
        query,
        query,
        `%.${escapeLike(query)}`,
        query,
        query,
        `%.${escapeLike(query)}`,
        `%${escapeLike(query)}%`,
        `%${escapeLike(query)}%`,
        ...(options.filePath ? [options.filePath] : []),
        limit
      ) as Array<{
      id: string;
      filePath: string;
      symbol: string;
      kind: NodeKind;
      line: number;
      exported: number;
      endLine: number | null;
      startByte: number | null;
      endByte: number | null;
      parentSymbol: string | null;
      language: string | null;
      matchRank: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      filePath: r.filePath,
      symbol: r.symbol,
      kind: r.kind,
      line: r.line,
      exported: Boolean(r.exported),
      matchRank: r.matchRank,
      ...(r.endLine !== null ? { endLine: r.endLine } : {}),
      ...(r.startByte !== null ? { startByte: r.startByte } : {}),
      ...(r.endByte !== null ? { endByte: r.endByte } : {}),
      ...(r.parentSymbol !== null ? { parentSymbol: r.parentSymbol } : {}),
      ...(r.language !== null ? { language: r.language } : {}),
    }));
  }

  searchSymbols(
    query: string,
    limit = 20
  ): Array<{ id: string; filePath: string; symbol: string; kind: NodeKind; line: number }> {
    return this.db
      .prepare(
        `SELECT id, file_path AS filePath, symbol, kind, line
         FROM nodes
         WHERE symbol LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\'
         ORDER BY exported DESC, line ASC
         LIMIT ?`
      )
      .all(`%${escapeLike(query)}%`, `%${escapeLike(query)}%`, limit) as Array<{
      id: string;
      filePath: string;
      symbol: string;
      kind: NodeKind;
      line: number;
    }>;
  }

  getRepoMap(
    limit = 25
  ): Array<{ id: string; kind: NodeKind; incomingEdges: number }> {
    return this.db
      .prepare(
        `SELECT n.id, n.kind, COUNT(e.id) AS incomingEdges
         FROM nodes n
         LEFT JOIN edges e ON e.target_id = n.id
         WHERE n.exported = 1
         GROUP BY n.id
         ORDER BY incomingEdges DESC, n.id ASC
         LIMIT ?`
      )
      .all(limit) as Array<{ id: string; kind: NodeKind; incomingEdges: number }>;
  }

  removeFile(filePath: string): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM edges WHERE target_id IN (SELECT id FROM nodes WHERE file_path = ?)")
        .run(filePath);
      this.db.prepare("DELETE FROM nodes WHERE file_path = ?").run(filePath);
      this.db.prepare("DELETE FROM files WHERE path = ?").run(filePath);
    });
    tx();
  }

  close(): void {
    this.db.close();
  }
}