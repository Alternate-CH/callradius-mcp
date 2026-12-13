import type { EdgeConfidence, GraphStore } from "./store.js";

export interface ImpactHit {
  target: string;
  caller: string;
  type: string;
  line: number;
  depth: number;
  confidence: EdgeConfidence;
}

export function collectImpact(store: GraphStore, rootId: string, maxDepth = 2): ImpactHit[] {
  const visited = new Set<string>([rootId]);
  const queue: Array<{ id: string; depth: number }> = [{ id: rootId, depth: 0 }];
  const hits: ImpactHit[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;

    for (const edge of store.findCallers(current.id)) {
      hits.push({
        target: current.id,
        caller: edge.sourceId,
        type: edge.type,
        line: edge.line,
        depth: current.depth + 1,
        confidence: edge.confidence,
      });
      if (!visited.has(edge.sourceId)) {
        visited.add(edge.sourceId);
        queue.push({ id: edge.sourceId, depth: current.depth + 1 });
      }
    }
  }

  return hits;
}
