import { invoke } from '@tauri-apps/api/core';

export interface Commit { sha: string; short: string; author: string; date: string; subject: string; parents: string[] }
export interface Review { repo: string; range: string; base: string; head: string; commits: Commit[]; index: number; worktree: string }
export interface HunkRef { id: string; file: string; status: 'added' | 'deleted' | 'modified' | 'renamed'; newStart: number; newLines: number; commit?: string }
export interface Step { index: number; label: string; worktree: string; hunks: HunkRef[] }
export interface Editor { id: string; name: string; bin: string }
export interface DepFile { path: string; changed: boolean; status?: HunkRef['status']; line?: number; imports: string[]; importedBy: string[] }
export interface FileDeps { files: DepFile[]; truncated: boolean }
export interface SymbolNode { id: string; name: string; kind: string; file: string; line: number; changed: boolean; hunks: string[] }
export interface SymbolGraph { nodes: SymbolNode[]; edges: { from: string; to: string }[]; truncated: boolean }
export interface DiffHunk { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }
export interface FileDiff { file: string; oldFile: string; status: HunkRef['status']; binary: boolean; additions: number; deletions: number; hunks: DiffHunk[]; omitted: number }
/** The selected change: its file, first new line, how many lines it spans (0 for a pure deletion), hunk id. */
export interface Focus { file: string | null; line: number; lines: number; hunk: string | null }
export interface Status { range: string; index: number; label: string; worktree: string; editor: Editor | null }

/** Editor chosen in the app (shared by its windows); passed to every CLI call. Empty = CLI default. */
export const currentEditor = () => localStorage.getItem('stilette.editor') ?? '';
export const setEditor = (id: string) => localStorage.setItem('stilette.editor', id);

/** Run the stilette CLI for `repo` and parse its JSON output. */
async function run<T>(repo: string, args: string[]): Promise<T> {
  const editor = currentEditor();
  const out = await invoke<string>('stilette', { repo, args: [...args, ...(editor ? ['--editor', editor] : []), '--json'] });
  return JSON.parse(out) as T;
}

/** A place in the review worktree; lines and columns count from 1. */
export interface Loc { file: string; line: number; col: number; endLine: number; endCol: number }
export interface HoverInfo { text: string; doc: string }

let codeSeq = 0;
/** Ask the repository's code server (`stilette serve`, kept running by the app). */
async function code<T>(repo: string, method: string, params: object): Promise<T> {
  const out = await invoke<string>('code', { repo, request: JSON.stringify({ id: ++codeSeq, method, params }) });
  const answer = JSON.parse(out) as { result?: T; error?: string };
  if (answer.error) throw new Error(answer.error);
  return answer.result as T;
}

export const codeApi = {
  file: (repo: string, file: string) => code<{ file: string; text: string }>(repo, 'file', { file }),
  definition: (repo: string, file: string, line: number, col: number) => code<Loc[]>(repo, 'definition', { file, line, col }),
  references: (repo: string, file: string, line: number, col: number) => code<Loc[]>(repo, 'references', { file, line, col }),
  hover: (repo: string, file: string, line: number, col: number) => code<HoverInfo | null>(repo, 'hover', { file, line, col }),
};

export const api = {
  // The app checks changes out without opening the editor: that waits until a file is asked for.
  start: (repo: string, range?: string) => run<Review>(repo, range ? ['start', range, '--no-open'] : ['start', '--no-open']),
  log: (repo: string) => run<Review>(repo, ['log']),
  status: (repo: string) => run<Status>(repo, ['status']),
  step: (repo: string, where: string) => run<Step>(repo, ['step', where, '--no-open']),
  goto: (repo: string, file: string, line: number) => run<unknown>(repo, ['goto', `${file}:${line}`]),
  deps: (repo: string) => run<FileDeps & { label: string }>(repo, ['deps']),
  diff: (repo: string) => run<{ label: string; files: FileDiff[] }>(repo, ['diff']),
  structure: (repo: string) => run<SymbolGraph & { label: string }>(repo, ['structure']),
  editors: () => run<{ editors: Editor[]; chosen: Editor | null }>('', ['editors']),
};
