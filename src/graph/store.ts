import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type NodeKind = "file" | "function" | "class" | "interface" | "variable" | "method";
export type EdgeType = "IMPORTS" | "CALLS" | "EXTENDS";

export interface GraphNode {
  id: string;
  filePath: string;
  symbol: string;
  kind: NodeKind;
  line: number;
  exported: boolean;
}

export interface GraphEdge {
  sourceId: string;
  targetId: string;
  type: EdgeType;
  line: number;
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
        line       INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_nodes_file ON nodes(file_path);
      CREATE INDEX IF NOT EXISTS idx_nodes_symbol ON nodes(symbol);
      CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id);
      CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id);
    `);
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
  ): void {
    const insertFile = this.db.prepare(`
      INSERT INTO files (path, hash, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, updated_at = excluded.updated_at
    `);
    const deleteIncomingEdges = this.db.prepare(
      "DELETE FROM edges WHERE target_id IN (SELECT id FROM nodes WHERE file_path = ?)"
    );
    const deleteNodes = this.db.prepare("DELETE FROM nodes WHERE file_path = ?");
    const insertNode = this.db.prepare(`
      INSERT OR IGNORE INTO nodes (id, file_path, symbol, kind, line, exported)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertEdge = this.db.prepare(`
      INSERT INTO edges (source_id, target_id, type, line)
      VALUES (?, ?, ?, ?)
    `);

    const tx = this.db.transaction(() => {
      insertFile.run(filePath, hash, Date.now());
      deleteIncomingEdges.run(filePath);
      deleteNodes.run(filePath);
      for (const n of nodes) {
        insertNode.run(n.id, n.filePath, n.symbol, n.kind, n.line, n.exported ? 1 : 0);
      }
      for (const e of edges) {
        insertEdge.run(e.sourceId, e.targetId, e.type, e.line);
      }
    });

    tx();
  }

  findCallers(targetId: string): Array<{ sourceId: string; type: EdgeType; line: number }> {
    return this.db
      .prepare("SELECT source_id AS sourceId, type, line FROM edges WHERE target_id = ?")
      .all(targetId) as Array<{ sourceId: string; type: EdgeType; line: number }>;
  }

  searchSymbols(
    query: string,
    limit = 20
  ): Array<{ id: string; filePath: string; symbol: string; kind: NodeKind; line: number }> {
    return this.db
      .prepare(
        `SELECT id, file_path AS filePath, symbol, kind, line
         FROM nodes
         WHERE symbol LIKE ? OR id LIKE ?
         ORDER BY exported DESC, line ASC
         LIMIT ?`
      )
      .all(`%${query}%`, `%${query}%`, limit) as Array<{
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