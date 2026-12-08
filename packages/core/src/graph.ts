/** TypeScript helpers (ts-morph) shared by the symbol graph: projects, declarations, name resolution. */
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { Node, Project, ResolutionHostFactory, SourceFile, SyntaxKind, ts } from 'ts-morph';
import { Hunk } from './diff.js';

export const CODE_EXT = /\.(c|m)?(t|j)sx?$/;

const DECL_KINDS = new Set<SyntaxKind>([
  SyntaxKind.FunctionDeclaration, SyntaxKind.ClassDeclaration, SyntaxKind.InterfaceDeclaration,
  SyntaxKind.TypeAliasDeclaration, SyntaxKind.EnumDeclaration, SyntaxKind.MethodDeclaration,
  SyntaxKind.PropertyDeclaration, SyntaxKind.PropertySignature, SyntaxKind.MethodSignature,
  SyntaxKind.VariableDeclaration, SyntaxKind.GetAccessor, SyntaxKind.SetAccessor, SyntaxKind.Constructor,
  SyntaxKind.ModuleDeclaration,
]);

/**
 * A ts-morph project for the worktree, using its root tsconfig when there is one. Files are added
 * on demand. Imports resolve only to the repo's own code: the graph never shows library code, and
 * loading node_modules typings (and every @types package) was most of the time spent, often
 * 80% of the files the program parsed.
 */
export function createProject(root: string): Project {
  const tsconfig = join(root, 'tsconfig.json');
  return new Project({
    ...(existsSync(tsconfig) ? { tsConfigFilePath: tsconfig, skipAddingFilesFromTsConfig: true } : {
      compilerOptions: { allowJs: true, jsx: ts.JsxEmit.Preserve, esModuleInterop: true },
    }),
    skipFileDependencyResolution: false,
    resolutionHost: ownCodeOnly,
  });
}

const inNodeModules = (path: string) => /[\\/]node_modules[\\/]/.test(path);

/** Module resolution that skips packages and type references: they resolve to nothing (any). */
const ownCodeOnly: ResolutionHostFactory = (host, options) => ({
  resolveModuleNames: (names, containingFile) => names.map((name) => {
    const r = ts.resolveModuleName(name, containingFile, options(), host).resolvedModule;
    return r && !inNodeModules(r.resolvedFileName) ? r : undefined;
  }),
  resolveTypeReferenceDirectives: (names) => names.map(() => undefined),
});

export function addedLines(h: Hunk): Set<number> {
  const out = new Set<number>();
  let n = h.newStart;
  for (const l of h.lines) {
    if (l.startsWith('+')) out.add(n++);
    else if (l.startsWith(' ')) n++;
  }
  // A pure deletion still "touches" the line where it happened.
  if (out.size === 0 && h.newLines === 0) out.add(h.newStart);
  return out;
}

export function declarationsIn(sf: SourceFile, start: number, end: number): Node[] {
  const out: Node[] = [];
  sf.forEachDescendant((node) => {
    if (!DECL_KINDS.has(node.getKind())) return;
    const s = node.getStartLineNumber();
    const e = node.getEndLineNumber();
    if (s <= end && e >= start) out.push(node);
  });
  return out;
}

export function declName(n: Node): string | undefined {
  const own = (n as any).getName?.() as string | undefined;
  if (n.getKind() === SyntaxKind.Constructor) {
    const cls = n.getParentIfKind(SyntaxKind.ClassDeclaration);
    return `${cls?.getName() ?? 'class'}.constructor`;
  }
  const parent = n.getParent();
  if (own && parent && (Node.isClassDeclaration(parent) || Node.isInterfaceDeclaration(parent))) {
    return `${parent.getName() ?? '?'}.${own}`;
  }
  return own;
}

export function resolveDeclarations(id: Node): Node[] {
  const sym = id.getSymbol();
  if (!sym) return [];
  const out: Node[] = [];
  const local = sym.getDeclarations()[0];
  if (local) out.push(local);
  if (sym.isAlias()) {
    const target = sym.getAliasedSymbol()?.getDeclarations()[0];
    if (target) out.push(target);
  }
  // Skip a declaration's own name (that's a definition, not a use).
  return out.filter((d) => !(d.getSourceFile() === id.getSourceFile() && (d as any).getNameNode?.() === id));
}

export function toRel(root: string, abs: string): string | null {
  const r = relative(root, abs);
  if (r.startsWith('..') || r.includes(`node_modules${sep}`)) return null;
  return r.split(sep).join('/');
}
