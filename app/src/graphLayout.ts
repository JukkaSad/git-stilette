import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import type { SymbolGraph, SymbolNode } from './api';

const NODE_H = 44;
const CHAR_W = 7.4;

export interface Box { id: string; x: number; y: number; w: number; h: number }
export interface Placed extends Box { node: SymbolNode }
export interface FileBox extends Box { file: string; changed: boolean }
export interface Route { from: string; to: string; points: { x: number; y: number }[] }
export interface Layout { nodes: Placed[]; files: FileBox[]; routes: Route[]; width: number; height: number }

export const shortPath = (p: string) => p.split('/').slice(-3).join('/');
export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Layered top-down layout with one box per file: users above what they use. */
export async function layout(graph: SymbolGraph): Promise<Layout> {
  const byFile = new Map<string, SymbolNode[]>();
  for (const n of graph.nodes) byFile.set(n.file, [...(byFile.get(n.file) ?? []), n]);

  const root: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'DOWN',
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.layered.spacing.nodeNodeBetweenLayers': '36',
      'elk.spacing.nodeNode': '20',
      'elk.padding': '[top=16,left=16,bottom=16,right=16]',
    },
    children: [...byFile.entries()].map(([file, nodes]) => ({
      id: `file:${file}`,
      layoutOptions: {
        'elk.padding': '[top=30,left=10,bottom=10,right=10]',
        'elk.nodeSize.constraints': 'MINIMUM_SIZE',
        'elk.nodeSize.minimum': `(${Math.min(shortPath(file).length * 6.6 + 24, 320)}, 60)`,
      },
      children: nodes.map((n) => ({
        id: n.id,
        width: Math.min(Math.max(clip(n.name, 34).length * CHAR_W, n.kind.length * 6.4) + 26, 290),
        height: NODE_H,
      })),
    })),
    edges: graph.edges.map((e, i): ElkExtendedEdge => ({ id: `e${i}`, sources: [e.from], targets: [e.to] })),
  };

  // elkjs is large: load it the first time a graph is drawn.
  const { default: ELK } = await import('elkjs/lib/elk.bundled.js');
  const out = await new ELK().layout(root);
  const offset = new Map<string, { x: number; y: number }>([['root', { x: 0, y: 0 }]]);
  const nodesById = new Map(graph.nodes.map((n) => [n.id, n]));
  const nodes: Placed[] = [];
  const files: FileBox[] = [];
  for (const fb of out.children ?? []) {
    const fx = fb.x ?? 0;
    const fy = fb.y ?? 0;
    offset.set(fb.id, { x: fx, y: fy });
    const file = fb.id.slice('file:'.length);
    const kids = fb.children ?? [];
    files.push({ id: fb.id, file, x: fx, y: fy, w: fb.width ?? 0, h: fb.height ?? 0, changed: kids.some((k) => nodesById.get(k.id)?.changed) });
    for (const k of kids) {
      nodes.push({ id: k.id, x: fx + (k.x ?? 0), y: fy + (k.y ?? 0), w: k.width ?? 0, h: k.height ?? 0, node: nodesById.get(k.id)! });
    }
  }
  const routes: Route[] = (out.edges ?? []).flatMap((e, i) => {
    const off = offset.get((e as ElkExtendedEdge & { container?: string }).container ?? 'root') ?? { x: 0, y: 0 };
    return (e.sections ?? []).map((s) => ({
      from: graph.edges[i].from,
      to: graph.edges[i].to,
      points: [s.startPoint, ...(s.bendPoints ?? []), s.endPoint].map((p) => ({ x: p.x + off.x, y: p.y + off.y })),
    }));
  });
  return { nodes, files, routes, width: out.width ?? 0, height: out.height ?? 0 };
}

