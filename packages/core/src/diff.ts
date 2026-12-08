import { git } from './git.js';

export type FileStatus = 'added' | 'deleted' | 'modified' | 'renamed';

export interface Hunk {
  /** Stable id within one diff: `<file>#<index>`. */
  id: string;
  file: string;
  oldFile: string;
  status: FileStatus;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Diff body lines, each starting with '+', '-' or ' '. */
  lines: string[];
  /** Commit sha that introduced the hunk, when known. */
  commit?: string;
  binary?: boolean;
}

/** Last line of the hunk in the new file (inclusive). For pure deletions this equals newStart. */
export function newEnd(h: Hunk): number {
  return h.newLines === 0 ? h.newStart : h.newStart + h.newLines - 1;
}

export async function diffHunks(repo: string, from: string, to: string, context = 0): Promise<Hunk[]> {
  // The parser expects git's default format: pin what user config could change about it.
  const out = await git(repo, [
    '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.suppressBlankEmpty=false',
    'diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '-M', `-U${context}`, from, to, '--',
  ]);
  return parseDiff(out);
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** Undo git's C-style path quoting: `"a\\303\\244.ts"` → `aä.ts` (octal escapes are UTF-8 bytes). */
export function unquote(p: string): string {
  if (!(p.length >= 2 && p.startsWith('"') && p.endsWith('"'))) return p;
  const body = p.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const ch = String.fromCodePoint(body.codePointAt(i)!);
    if (ch.length === 2) i++; // a character outside the BMP takes two UTF-16 units
    if (ch !== '\\' || i + 1 >= body.length) { bytes.push(...Buffer.from(ch, 'utf8')); continue; }
    const next = body[++i];
    const oct = /^[0-7]{3}/.exec(body.slice(i, i + 3));
    if (oct) { bytes.push(parseInt(oct[0], 8)); i += 2; }
    else if (next in C_ESCAPES) bytes.push(C_ESCAPES[next]);
    else bytes.push(...Buffer.from('\\' + next, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripPrefix(p: string): string {
  p = unquote(p.trim());
  return p.replace(/^[ab]\//, '');
}

export function parseDiff(text: string): Hunk[] {
  const hunks: Hunk[] = [];
  const lines = text.split('\n');
  let file = '';
  let oldFile = '';
  let status: FileStatus = 'modified';
  let current: Hunk | null = null;
  let perFile = 0;

  const startFile = (header: string) => {
    // "diff --git a/x b/y": paths may be quoted; refine below from ---/+++ or rename lines.
    const m = /^diff --git (".*?"|\S+) (".*?"|\S+)$/.exec(header);
    oldFile = m ? stripPrefix(m[1]) : '';
    file = m ? stripPrefix(m[2]) : '';
    status = 'modified';
    current = null;
    perFile = 0;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) { startFile(line); continue; }
    if (current && (line.startsWith('+') || line.startsWith('-') || line.startsWith(' '))) {
      (current as Hunk).lines.push(line);
      continue;
    }
    if (line.startsWith('\\ No newline')) continue;
    if (line.startsWith('new file mode')) { status = 'added'; continue; }
    if (line.startsWith('deleted file mode')) { status = 'deleted'; continue; }
    if (line.startsWith('rename from ')) { oldFile = unquote(line.slice(12)); status = 'renamed'; continue; }
    if (line.startsWith('rename to ')) { file = unquote(line.slice(10)); status = 'renamed'; continue; }
    if (line.startsWith('--- ')) { const p = line.slice(4); if (p !== '/dev/null') oldFile = stripPrefix(p); continue; }
    if (line.startsWith('+++ ')) { const p = line.slice(4); if (p !== '/dev/null') file = stripPrefix(p); continue; }
    if (line.startsWith('Binary files')) {
      hunks.push({ id: `${file}#${perFile++}`, file, oldFile, status, oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines: [], binary: true });
      continue;
    }
    const m = HUNK_RE.exec(line);
    if (m) {
      current = {
        id: `${file}#${perFile++}`,
        file, oldFile, status,
        oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    // Pure rename with no content change: no hunk header follows.
  }
  // A file-level change with no hunks (pure rename / mode change / empty file) still deserves a stop.
  return withFileOnlyEntries(text, hunks);
}

function withFileOnlyEntries(text: string, hunks: Hunk[]): Hunk[] {
  const seen = new Set(hunks.map((h) => h.file));
  const out = [...hunks];
  const blocks = text.split(/^(?=diff --git )/m).filter((b) => b.startsWith('diff --git'));
  for (const b of blocks) {
    if (/^@@ /m.test(b) || /^Binary files/m.test(b)) continue;
    const parsed = parseHeaderOnly(b);
    if (parsed && !seen.has(parsed.file)) {
      out.push({ id: `${parsed.file}#0`, ...parsed, oldStart: 0, oldLines: 0, newStart: 1, newLines: 0, lines: [] });
    }
  }
  return out;
}

function parseHeaderOnly(block: string): { file: string; oldFile: string; status: FileStatus } | null {
  const first = block.split('\n')[0];
  const m = /^diff --git (".*?"|\S+) (".*?"|\S+)$/.exec(first);
  if (!m) return null;
  let oldFile = stripPrefix(m[1]);
  let file = stripPrefix(m[2]);
  let status: FileStatus = 'modified';
  const rf = /^rename from (.*)$/m.exec(block);
  const rt = /^rename to (.*)$/m.exec(block);
  if (rf && rt) { oldFile = unquote(rf[1]); file = unquote(rt[1]); status = 'renamed'; }
  if (/^new file mode/m.test(block)) status = 'added';
  if (/^deleted file mode/m.test(block)) status = 'deleted';
  return { file, oldFile, status };
}

export interface FileDiff {
  file: string;
  oldFile: string;
  status: Hunk['status'];
  binary: boolean;
  additions: number;
  deletions: number;
  /** Hunks with context, like `git diff`; their lines start with '+', '-' or ' '. */
  hunks: Pick<Hunk, 'oldStart' | 'oldLines' | 'newStart' | 'newLines' | 'lines'>[];
  /** Lines left out of a very large file (only the first MAX_FILE_LINES are kept). */
  omitted: number;
}

const MAX_FILE_LINES = 3000;

/** The change per file, as a review tool shows it: hunks with `context` lines around them. */
export async function fileDiffs(repo: string, from: string, to: string, context = 3): Promise<FileDiff[]> {
  const byFile = new Map<string, FileDiff>();
  for (const h of await diffHunks(repo, from, to, context)) {
    let f = byFile.get(h.file);
    if (!f) {
      f = { file: h.file, oldFile: h.oldFile, status: h.status, binary: !!h.binary, additions: 0, deletions: 0, hunks: [], omitted: 0 };
      byFile.set(h.file, f);
    }
    if (h.lines.length === 0) continue;
    f.additions += h.lines.filter((l) => l.startsWith('+')).length;
    f.deletions += h.lines.filter((l) => l.startsWith('-')).length;
    const kept = f.hunks.reduce((n, x) => n + x.lines.length, 0);
    if (kept + h.lines.length > MAX_FILE_LINES) { f.omitted += h.lines.length; continue; }
    f.hunks.push({ oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines, lines: h.lines });
  }
  return [...byFile.values()];
}
