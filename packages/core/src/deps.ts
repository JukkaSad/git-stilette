import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { ts } from 'ts-morph';
import { FileStatus, Hunk } from './diff.js';
import { git } from './git.js';

const CODE_EXT = /\.(c|m)?(t|j)sx?$/;
const CODE_PATHSPECS = ['*.ts', '*.tsx', '*.js', '*.jsx', '*.mts', '*.cts', '*.mjs', '*.cjs'];
/** Most candidate importers to parse; past this the result is marked truncated. */
const MAX_IMPORTERS = 400;

export interface DepFile {
  path: string;
  /** Changed in what the review shows (a commit or the whole range). */
  changed: boolean;
  status?: FileStatus;
  /** First changed line, to jump to. */
  line?: number;
  /** Project files this file imports (only those in the result). */
  imports: string[];
  /** Project files that import this file (only those in the result). */
  importedBy: string[];
}

export interface FileDeps {
  files: DepFile[];
  /** Some importers may be missing because there were too many candidates. */
  truncated: boolean;
}

/**
 * The file-level import graph around a change: every changed file, the project files it imports,
 * and the files that import it (one hop each way). Reads files from `root`, the review worktree.
 */
export async function fileDeps(root: string, hunks: Hunk[]): Promise<FileDeps> {
  const nodes = new Map<string, DepFile & { importSet: Set<string>; byset: Set<string> }>();
  const node = (path: string) => {
    let n = nodes.get(path);
    if (!n) {
      n = { path, changed: false, imports: [], importedBy: [], importSet: new Set(), byset: new Set() };
      nodes.set(path, n);
    }
    return n;
  };
  const link = (from: string, to: string) => {
    if (from === to) return;
    node(from).importSet.add(to);
    node(to).byset.add(from);
  };

  for (const h of hunks) {
    const n = node(h.file);
    if (n.changed) continue;
    n.changed = true;
    n.status = h.status;
    n.line = h.newStart > 0 ? h.newStart : 1;
  }

  const resolver = new Resolver(root);
  const code = [...nodes.values()]
    .filter((n) => n.changed && n.status !== 'deleted' && CODE_EXT.test(n.path) && existsSync(join(root, n.path)))
    .map((n) => n.path);
  const codeSet = new Set(code);

  // Outgoing: what each changed file imports.
  for (const file of code) for (const dep of resolver.imports(file)) link(file, dep);

  // Incoming: files whose import specifiers end in a changed file's name, confirmed by resolution.
  let candidates = await importCandidates(root, code);
  candidates = candidates.filter((c) => !codeSet.has(c));
  const truncated = candidates.length > MAX_IMPORTERS;
  for (const c of candidates.slice(0, MAX_IMPORTERS)) {
    for (const dep of resolver.imports(c)) if (codeSet.has(dep)) link(c, dep);
  }

  const files = [...nodes.values()].map(({ importSet, byset, ...n }) => ({
    ...n, imports: [...importSet].sort(), importedBy: [...byset].sort(),
  }));
  files.sort((a, b) => Number(b.changed) - Number(a.changed) || a.path.localeCompare(b.path));
  return { files, truncated };
}

/** The name an import specifier ends with for this file: `src/a/foo.ts` → foo, `src/a/index.ts` → a. */
function stemOf(path: string): string {
  const name = basename(path).replace(CODE_EXT, '');
  return name === 'index' ? basename(dirname(path)) : name;
}

async function importCandidates(root: string, files: string[]): Promise<string[]> {
  const stems = [...new Set(files.map(stemOf))].filter(Boolean);
  if (stems.length === 0) return [];
  const escaped = stems.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // A quoted specifier ending in the stem, optionally with an extension or /index.
  const pattern = `['"]([^'"]*/)?(${escaped.join('|')})(/index)?(\\.[a-z]+)?['"]`;
  try {
    const out = await git(root, ['grep', '-l', '-I', '--untracked', '-E', pattern, '--', ...CODE_PATHSPECS]);
    return out.split('\n').filter(Boolean).sort();
  } catch {
    return []; // git grep exits 1 when nothing matches
  }
}

/** Resolves a file's imports the way TypeScript would, using the nearest tsconfig/jsconfig. */
class Resolver {
  private options = new Map<string, ts.CompilerOptions>();
  private cache = new Map<string, string[]>();

  constructor(private root: string) {}

  imports(file: string): string[] {
    const hit = this.cache.get(file);
    if (hit) return hit;
    const abs = join(this.root, file);
    let text = '';
    try { text = readFileSync(abs, 'utf8'); } catch { /* unreadable: no imports */ }
    const opts = this.optionsFor(dirname(abs));
    const out = new Set<string>();
    for (const ref of ts.preProcessFile(text, true, true).importedFiles) {
      const r = ts.resolveModuleName(ref.fileName, abs, opts, ts.sys).resolvedModule;
      if (!r || r.isExternalLibraryImport) continue;
      const rel = relative(this.root, r.resolvedFileName);
      if (rel.startsWith('..') || rel.split(sep).includes('node_modules')) continue;
      out.add(rel.split(sep).join('/'));
    }
    const list = [...out];
    this.cache.set(file, list);
    return list;
  }

  private optionsFor(dir: string): ts.CompilerOptions {
    const cached = this.options.get(dir);
    if (cached) return cached;
    let opts: ts.CompilerOptions | undefined;
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const cfg = join(dir, name);
      if (!existsSync(cfg)) continue;
      const parsed = ts.getParsedCommandLineOfConfigFile(cfg, {}, {
        ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {},
      });
      if (parsed) { opts = { allowJs: true, ...parsed.options }; break; }
    }
    if (!opts) {
      const parent = dirname(dir);
      opts = dir === this.root || parent === dir || !dir.startsWith(this.root)
        ? { allowJs: true, moduleResolution: ts.ModuleResolutionKind.Node10 }
        : this.optionsFor(parent);
    }
    this.options.set(dir, opts);
    return opts;
  }
}
