import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Node, SourceFile, SyntaxKind } from 'ts-morph';
import { Hunk, newEnd } from './diff.js';
import { CODE_EXT, addedLines, createProject, declName, declarationsIn, resolveDeclarations, toRel } from './graph.js';
import { repoId, shownChange, stiletteHome } from './worktree.js';

export type SymbolKind = 'function' | 'class' | 'method' | 'interface' | 'type' | 'enum' | 'variable' | 'namespace' | 'module';

export interface SymbolNode {
  /** `<file>::<name>` */
  id: string;
  name: string;
  kind: SymbolKind;
  file: string;
  line: number;
  /** Added or changed by the hunks shown; otherwise a neighbour one hop away. */
  changed: boolean;
  /** Ids of the hunks that change it (matches the hunk ids of `step`). */
  hunks: string[];
}

export interface SymbolEdge {
  /** The symbol that uses (calls, references, extends)… */
  from: string;
  /** …this one. */
  to: string;
}

export interface SymbolGraph {
  nodes: SymbolNode[];
  edges: SymbolEdge[];
  /** Neighbours were capped for readability. */
  truncated: boolean;
}

/** Caps that keep the drawing readable on big changes. */
const MAX_NEIGHBOURS = 60;
const MAX_REFS_PER_SYMBOL = 25;
const TOP_LEVEL = '(top level)';

/**
 * The structure of a change at symbol level: the functions, classes, methods and types the hunks
 * change and how they use each other. Unchanged symbols appear only inside the changed files, one
 * hop away (what changed code uses, what uses it); untouched files are left out.
 */
export async function symbolGraph(root: string, hunks: Hunk[]): Promise<SymbolGraph> {
  const code = hunks.filter((h) => CODE_EXT.test(h.file) && !isTestFile(h.file) && h.status !== 'deleted' && !h.binary && existsSync(join(root, h.file)));
  if (code.length === 0) return { nodes: [], edges: [], truncated: false };

  const project = createProject(root);
  const files = new Map<string, SourceFile>();
  const fileOf = (rel: string) => {
    let sf = files.get(rel);
    if (!sf) { sf = project.addSourceFileAtPath(join(root, rel)); files.set(rel, sf); }
    return sf;
  };
  for (const h of code) fileOf(h.file);

  const nodes = new Map<string, SymbolNode>();
  const unitIds = new Map<Node, string>();
  const edges = new Map<string, SymbolEdge>();
  let neighbours = 0;
  const changedFiles = new Set(code.map((h) => h.file));
  let truncated = false;

  const addEdge = (from: string, to: string) => {
    if (from !== to) edges.set(`${from}>${to}`, { from, to });
  };
  /** The node for a unit, created on first sight; null when a new neighbour would pass the cap. */
  const nodeFor = (unit: Node, file: string, changed: boolean): SymbolNode | null => {
    const known = unitIds.get(unit);
    if (known) return nodes.get(known)!;
    const name = unitName(unit);
    const id = `${file}::${name}`;
    let n = nodes.get(id);
    if (!n) {
      if (!changed && !changedFiles.has(file)) return null;
      if (!changed && neighbours >= MAX_NEIGHBOURS) { truncated = true; return null; }
      if (!changed) neighbours++;
      n = { id, name, kind: kindOf(unit), file, line: unit.getStartLineNumber(), changed, hunks: [] };
      nodes.set(id, n);
    }
    unitIds.set(unit, id);
    return n;
  };
  const topLevel = (file: string, line: number, changed: boolean): SymbolNode => {
    const id = `${file}::${TOP_LEVEL}`;
    let n = nodes.get(id);
    if (!n) { n = { id, name: TOP_LEVEL, kind: 'module', file, line, changed, hunks: [] }; nodes.set(id, n); }
    return n;
  };

  // 1. Changed symbols: the innermost named units each hunk touches.
  const hunkUnits = new Map<string, SymbolNode[]>();
  for (const h of code) {
    const sf = fileOf(h.file);
    const units = pickUnits(unique(declarationsIn(sf, h.newStart, newEnd(h)).map(unitOf).filter((u): u is Node => !!u)), h.newStart, newEnd(h));
    const touched: SymbolNode[] = units.map((u) => nodeFor(u, h.file, true)!);
    if (touched.length === 0 && hasNonImportChange(sf, h)) touched.push(topLevel(h.file, h.newStart, true));
    for (const n of touched) if (!n.hunks.includes(h.id)) n.hunks.push(h.id);
    hunkUnits.set(h.id, touched);
  }

  // A changed unit stands for everything inside it: a wholly new class is one node, so a use
  // from or to one of its methods is a use from or to the class (not a separate, dashed method).
  const stepOneUnits = new Set(unitIds.keys());
  const lift = (u: Node | null): Node | null => {
    if (!u) return null;
    for (const cur of [u, ...u.getAncestors()]) if (stepOneUnits.has(cur)) return cur;
    return u;
  };

  // 2. Uses from changed lines: identifiers resolve to declarations; link their units.
  for (const h of code) {
    const sf = fileOf(h.file);
    const lines = addedLines(h);
    for (const id of sf.getDescendantsOfKind(SyntaxKind.Identifier)) {
      if (!lines.has(id.getStartLineNumber()) || id.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)) continue;
      const ownUnit = lift(unitOf(id));
      const from = ownUnit ? unitIds.get(ownUnit) : nodes.get(`${h.file}::${TOP_LEVEL}`)?.id;
      if (!from) continue;
      for (const decl of resolveDeclarations(id)) {
        const unit = lift(unitOf(decl));
        if (!unit || unit === ownUnit || (ownUnit && ownUnit.getAncestors().includes(unit))) continue;
        const file = toRel(root, decl.getSourceFile().getFilePath());
        if (!file || isTestFile(file) || decl.getSourceFile().isDeclarationFile()) continue;
        const target = nodeFor(unit, file, false);
        if (target) addEdge(from, target.id);
      }
    }
  }

  // 3. Callers: uses of changed symbols anywhere in the changed files. Only those files are
  //    drawn, so they are all that is searched (a project-wide find-references was most of the
  //    remaining time). Identifiers are matched by name first, and only those are resolved.
  const changedUnits = new Map<Node, SymbolNode>();
  for (const [unit, id] of unitIds) { const n = nodes.get(id)!; if (n.changed) changedUnits.set(unit, n); }
  const wanted = new Set([...changedUnits.keys()].map(refName).filter((x): x is string => !!x));
  const taken = new Map<SymbolNode, number>();
  for (const file of changedFiles) {
    for (const ref of fileOf(file).getDescendantsOfKind(SyntaxKind.Identifier)) {
      if (!wanted.has(ref.getText())) continue;
      if (ref.getFirstAncestorByKind(SyntaxKind.ImportDeclaration) || ref.getFirstAncestorByKind(SyntaxKind.ExportDeclaration)) continue;
      const decls = resolveDeclarations(ref);
      // `new X()` uses X's constructor too.
      if (Node.isNewExpression(ref.getParent())) {
        for (const d of [...decls]) if (Node.isClassDeclaration(d)) decls.push(...d.getConstructors());
      }
      for (const decl of decls) {
        const unit = lift(unitOf(decl));
        const target = unit && changedUnits.get(unit);
        if (!unit || !target) continue;
        const refUnit = lift(unitOf(ref));
        if (refUnit === unit || (refUnit && (refUnit.getAncestors().includes(unit) || unit.getAncestors().includes(refUnit)))) continue;
        if ((taken.get(target) ?? 0) >= MAX_REFS_PER_SYMBOL) { truncated = true; continue; }
        const caller = refUnit ? nodeFor(refUnit, file, false) : topLevel(file, ref.getStartLineNumber(), false);
        if (!caller) continue;
        addEdge(caller.id, target.id);
        taken.set(target, (taken.get(target) ?? 0) + 1);
      }
    }
  }

  // Only files the change touches: a neighbour stays if it sits in one of them.
  const touched = new Set([...nodes.values()].filter((n) => n.changed).map((n) => n.file));
  const all = [...nodes.values()].filter((n) => touched.has(n.file));
  const kept = new Set(all.map((n) => n.id));
  all.sort((a, b) => Number(b.changed) - Number(a.changed) || a.file.localeCompare(b.file) || a.line - b.line);
  return { nodes: all, edges: [...edges.values()].filter((e) => kept.has(e.from) && kept.has(e.to)), truncated };
}

/** Bump when symbolGraph's output changes, so graphs cached by an older version are not reused. */
const GRAPH_VERSION = 2;

/**
 * symbolGraph for base→head, cached on disk: a graph depends only on the two commits, so a commit
 * seen once opens at once. `root` must hold head's files when the graph is not cached yet.
 */
export async function cachedSymbolGraph(repo: string, root: string, base: string, head: string, hunks: Hunk[]): Promise<SymbolGraph> {
  const dir = join(stiletteHome(), 'cache', repoId(repo));
  const file = join(dir, `structure-v${GRAPH_VERSION}-${base.slice(0, 12)}-${head.slice(0, 12)}.json`);
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { /* not cached yet */ }
  // A step to another commit while the graph is built rewrites the files under it: such a graph
  // is returned (the caller drops it) but never cached.
  const shown = `${base} ${head}`;
  const before = await shownChange(root).catch(() => null);
  const graph = await symbolGraph(root, hunks);
  if (before !== shown || (await shownChange(root).catch(() => null)) !== shown) return graph;
  // Best effort: a cache that cannot be written only costs the next visit its speed.
  const tmp = `${file}.${process.pid}.tmp`;
  await mkdir(dir, { recursive: true })
    .then(() => writeFile(tmp, JSON.stringify(graph)))
    .then(() => rename(tmp, file))
    .catch(() => {});
  return graph;
}

const TEST_DIR = /(^|\/)(__tests__|__mocks__|__fixtures__|tests?|specs?|e2e|cypress|playwright)\//;
const TEST_NAME = /[._-](i?test|spec|e2e)\.[cm]?[jt]sx?$/;

/** Test code (`*.test.ts`, `*.itest.ts`, `*.spec.tsx`, `__tests__/`, `test/`, `e2e/`, …): left out of the structure graph. */
export function isTestFile(path: string): boolean {
  return TEST_DIR.test(path) || TEST_NAME.test(path);
}

/** The named unit a node belongs to: a function, class, method, interface, type, enum or top-level variable. */
export function unitOf(n: Node): Node | null {
  for (let cur: Node | undefined = n; cur; cur = cur.getParent()) {
    // A constructor parameter property (`constructor(public title: string)`) is a member of the class.
    if (Node.isParameterDeclaration(cur) && cur.isParameterProperty()) {
      return cur.getFirstAncestorByKind(SyntaxKind.ClassDeclaration) ?? null;
    }
    if (isUnit(cur)) return cur;
  }
  return null;
}

function isUnit(n: Node): boolean {
  switch (n.getKind()) {
    case SyntaxKind.FunctionDeclaration:
    case SyntaxKind.ClassDeclaration:
    case SyntaxKind.InterfaceDeclaration:
    case SyntaxKind.TypeAliasDeclaration:
    case SyntaxKind.EnumDeclaration:
    case SyntaxKind.ModuleDeclaration:
      return true;
    case SyntaxKind.MethodDeclaration:
    case SyntaxKind.GetAccessor:
    case SyntaxKind.SetAccessor:
    case SyntaxKind.Constructor:
      return Node.isClassDeclaration(n.getParent()) || Node.isClassExpression(n.getParent());
    case SyntaxKind.VariableDeclaration:
      return (n as any).getVariableStatement?.()?.getParent() === n.getSourceFile();
    default:
      return false;
  }
}

/** The identifier text a use of this unit has: its own name, or the class name for `new X()`. */
function refName(n: Node): string | undefined {
  if (Node.isConstructorDeclaration(n)) return n.getParentIfKind(SyntaxKind.ClassDeclaration)?.getName();
  return (n as any).getName?.() as string | undefined;
}

function unitName(n: Node): string {
  return declName(n) ?? (Node.isFunctionDeclaration(n) || Node.isClassDeclaration(n) ? 'default' : '(anonymous)');
}

function kindOf(n: Node): SymbolKind {
  switch (n.getKind()) {
    case SyntaxKind.FunctionDeclaration: return 'function';
    case SyntaxKind.ClassDeclaration: return 'class';
    case SyntaxKind.InterfaceDeclaration: return 'interface';
    case SyntaxKind.TypeAliasDeclaration: return 'type';
    case SyntaxKind.EnumDeclaration: return 'enum';
    case SyntaxKind.ModuleDeclaration: return 'namespace';
    case SyntaxKind.VariableDeclaration: {
      const init = (n as any).getInitializer?.();
      return init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init)) ? 'function' : 'variable';
    }
    default: return 'method';
  }
}

/**
 * Which touched units a hunk changes. A unit wholly inside the hunk (e.g. a newly added class)
 * counts as itself, not its members; a unit the hunk only edits part of counts through the
 * innermost units it touches (an edit in a method counts for the method, not its class).
 */
function pickUnits(units: Node[], start: number, end: number): Node[] {
  const whole = new Set(units.filter((u) => u.getStartLineNumber() >= start && u.getEndLineNumber() <= end));
  return units.filter((u) => {
    if (u.getAncestors().some((a) => whole.has(a))) return false; // inside a wholly changed unit
    if (whole.has(u)) return true;
    return !units.some((v) => v !== u && v.getAncestors().includes(u));
  });
}

/** Whether the hunk changes a top-level statement that is not an import/re-export (and not inside a unit). */
function hasNonImportChange(sf: SourceFile, h: Hunk): boolean {
  const lines = addedLines(h);
  return sf.getStatements().some((st) => {
    if (Node.isImportDeclaration(st) || (Node.isExportDeclaration(st) && st.hasModuleSpecifier())) return false;
    for (let l = st.getStartLineNumber(); l <= st.getEndLineNumber(); l++) if (lines.has(l)) return true;
    return false;
  });
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}
