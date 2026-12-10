export interface ImpactHit {
  target: string;
  caller: string;
  type: string;
  line: number;
  depth: number;
}

const useColor = !process.env.NO_COLOR && process.stdout.isTTY;
const c = {
  bold: (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
  cyan: (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s),
  dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
  yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
};

export function formatImpactTree(rootId: string, hits: ImpactHit[]): string {
  if (hits.length === 0) {
    return `${c.bold(rootId)}\n${c.dim("  (no callers or importers found)")}`;
  }

  const byTarget = new Map<string, ImpactHit[]>();
  for (const hit of hits) {
    const list = byTarget.get(hit.target) ?? [];
    list.push(hit);
    byTarget.set(hit.target, list);
  }

  const lines: string[] = [c.bold(c.cyan(rootId))];
  const visited = new Set<string>([rootId]);

  function walk(parentId: string, prefix: string): void {
    const children = byTarget.get(parentId) ?? [];
    children.forEach((hit, idx) => {
      const isLast = idx === children.length - 1;
      const branch = isLast ? "└── " : "├── ";
      const meta = c.dim(`[${hit.type} :L${hit.line}]`);
      const isCycle = visited.has(hit.caller);
      const label = isCycle ? `${c.yellow(hit.caller)} ${c.dim("(cycle)")}` : hit.caller;

      lines.push(`${prefix}${c.dim(branch)}${label} ${meta}`);

      if (!isCycle) {
        visited.add(hit.caller);
        const nextPrefix = prefix + (isLast ? "    " : c.dim("│   "));
        walk(hit.caller, nextPrefix);
      }
    });
  }

  walk(rootId, "");

  const uniqueCallers = new Set(hits.map((h) => h.caller)).size;
  lines.push(c.dim(`\n${uniqueCallers} affected symbol(s) across ${hits.length} edge(s).`));
  return lines.join("\n");
}