/**
 * Code navigation for the in-app code viewer: go to definition, find references and hover types
 * in the review worktree, answered by the TypeScript language service. Meant to live in one
 * long-running process (`stilette serve`) so the project is parsed once per change shown, not once
 * per click.
 */
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Project, ts } from 'ts-morph';
import { git } from './git.js';
import { CODE_EXT, createProject, toRel } from './graph.js';
import { shownChange } from './worktree.js';

/** A place in the worktree. Lines and columns count from 1, as editors show them. */
export interface Loc { file: string; line: number; col: number; endLine: number; endCol: number }
export interface HoverInfo { text: string; doc: string }

const CODE_GLOBS = ['*.ts', '*.tsx', '*.mts', '*.cts', '*.js', '*.jsx', '*.mjs', '*.cjs'];

/** The innermost token at a position. */
function findToken(sf: ts.SourceFile, pos: number): ts.Node | undefined {
  const visit = (n: ts.Node): ts.Node | undefined =>
    pos >= n.getStart(sf) && pos < n.getEnd() ? (ts.forEachChild(n, visit) ?? n) : undefined;
  return visit(sf);
}

/** Files larger than this are shown without being parsed (generated bundles and the like). */
const MAX_PARSE_BYTES = 2_000_000;

export class Navigator {
  private project: Project | null = null;
  private shown: string | null = null;

  constructor(private root: string) {}

  /** The text of a worktree file. */
  async file(path: string): Promise<{ file: string; text: string }> {
    const abs = this.abs(path);
    return { file: path, text: await readFile(abs, 'utf8') };
  }

  async definition(path: string, line: number, col: number): Promise<Loc[]> {
    const at = await this.at(path, line, col);
    if (!at) return [];
    const defs = at.ls.getDefinitionAtPosition(at.abs, at.pos) ?? [];
    return this.locs(at.ls, defs);
  }

  /**
   * Where a symbol is used, across the worktree. Only files that contain the name can use it:
   * `git grep` finds those, and only they are added to the project, which is much faster than
   * parsing the whole repo.
   */
  async references(path: string, line: number, col: number): Promise<Loc[]> {
    const at = await this.at(path, line, col);
    if (!at) return [];
    const node = findToken(at.ls.getProgram()!.getSourceFile(at.abs)!, at.pos);
    if (node && ts.isIdentifier(node)) {
      const project = this.project!;
      for (const rel of await this.filesNaming(node.text)) {
        const abs = join(this.root, rel);
        if (!project.getSourceFile(abs)) {
          try { if ((await stat(abs)).size <= MAX_PARSE_BYTES) project.addSourceFileAtPath(abs); } catch { /* gone */ }
        }
      }
    }
    const ls = this.project!.getLanguageService().compilerObject;
    return this.locs(ls, ls.getReferencesAtPosition(at.abs, at.pos) ?? []);
  }

  /** Code files in the worktree (tracked or new) that contain `name` as a word. */
  private async filesNaming(name: string): Promise<string[]> {
    const out = await git(this.root, ['grep', '-l', '-w', '-F', '--untracked', '-e', name, '--', ...CODE_GLOBS]).catch(() => '');
    return out.split('\n').filter((f) => f && CODE_EXT.test(f) && !f.includes('node_modules/'));
  }

  async hover(path: string, line: number, col: number): Promise<HoverInfo | null> {
    const at = await this.at(path, line, col);
    if (!at) return null;
    const info = at.ls.getQuickInfoAtPosition(at.abs, at.pos);
    if (!info) return null;
    const text = ts.displayPartsToString(info.displayParts);
    const tags = (info.tags ?? []).map((t) => `@${t.name} ${ts.displayPartsToString(t.text)}`.trim());
    const doc = [ts.displayPartsToString(info.documentation), ...tags].filter(Boolean).join('\n\n');
    return text ? { text, doc } : null;
  }

  /** The language service and offset for a 1-based position, with the file in the project. */
  private async at(path: string, line: number, col: number) {
    const abs = this.abs(path);
    if (!CODE_EXT.test(abs)) return null;
    const project = await this.current();
    if (!project.getSourceFile(abs)) {
      if ((await stat(abs)).size > MAX_PARSE_BYTES) return null;
      project.addSourceFileAtPath(abs);
    }
    const ls = project.getLanguageService().compilerObject;
    const program = ls.getProgram();
    const file = program?.getSourceFile(abs);
    if (!file) return null;
    const lineCount = file.getLineStarts().length;
    if (line < 1 || line > lineCount) return null;
    // A column past the line's end (stale position after a step) would trip TypeScript's asserts.
    const starts = file.getLineStarts();
    const lineEnd = line < starts.length ? starts[line] - 1 : file.text.length;
    const pos = Math.min(starts[line - 1] + Math.max(col - 1, 0), Math.max(lineEnd, starts[line - 1]));
    return { ls, abs, pos };
  }

  /** A project for what the worktree holds now: rebuilt after a step to another commit. */
  private async current(): Promise<Project> {
    const shown = await shownChange(this.root).catch(() => null);
    if (!this.project || shown !== this.shown) {
      this.project = createProject(this.root);
      this.shown = shown;
    }
    return this.project;
  }

  private locs(ls: ts.LanguageService, spans: readonly { fileName: string; textSpan: ts.TextSpan }[]): Loc[] {
    const program = ls.getProgram();
    const out: Loc[] = [];
    const seen = new Set<string>();
    for (const s of spans) {
      const file = toRel(this.root, s.fileName);
      const sf = program?.getSourceFile(s.fileName);
      if (!file || !sf) continue;
      const a = sf.getLineAndCharacterOfPosition(s.textSpan.start);
      const b = sf.getLineAndCharacterOfPosition(s.textSpan.start + s.textSpan.length);
      const key = `${file}:${a.line}:${a.character}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ file, line: a.line + 1, col: a.character + 1, endLine: b.line + 1, endCol: b.character + 1 });
    }
    return out;
  }

  /** An absolute path inside the worktree; anything else is refused. */
  private abs(path: string): string {
    const abs = resolve(this.root, path);
    const rel = relative(this.root, abs);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('.git')) throw new Error(`Not a file in the review worktree: ${path}`);
    return abs;
  }
}
