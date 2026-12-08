import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Commit, baseOf, git, listCommits, normalizeRange, rangeEnds } from './git.js';
import { Hunk, diffHunks } from './diff.js';
import { repoId, showChange, stiletteHome } from './worktree.js';

export interface ReviewState {
  repo: string;
  range: string;
  base: string;
  head: string;
  commits: Commit[];
  /** Index into commits, or -1 when the worktree shows the whole range. */
  index: number;
  /** Reviewed hunk keys (`<file>@<line>`). */
  done: string[];
  notes: Record<string, string>;
}

function statePath(repo: string): string {
  return join(stiletteHome(), 'state', `${repoId(repo)}.json`);
}

export async function loadState(repo: string): Promise<ReviewState | null> {
  const p = statePath(repo);
  if (!existsSync(p)) return null;
  return JSON.parse(await readFile(p, 'utf8'));
}

export async function saveState(s: ReviewState): Promise<void> {
  const p = statePath(s.repo);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, JSON.stringify(s, null, 2));
}

/** Start (or resume) a review. `range` may be `a..b`, a bare branch (`main..branch`), or omitted (current branch). */
export async function startReview(repo: string, input?: string): Promise<ReviewState> {
  const range = await normalizeRange(repo, input);
  const { base, head } = await rangeEnds(repo, range);
  const commits = await listCommits(repo, `${base}..${head}`);
  if (commits.length === 0) throw new Error(`No commits in ${range}`);
  const prev = await loadState(repo);
  const same = prev && prev.base === base && prev.head === head;
  const s: ReviewState = {
    repo, range, base, head, commits,
    index: same ? prev!.index : -1,
    done: same ? prev!.done : [],
    notes: same ? prev!.notes : {},
  };
  await saveState(s);
  return s;
}

/** What the worktree currently shows: one commit, or the whole range. */
export async function currentEnds(s: ReviewState): Promise<{ base: string; head: string; label: string }> {
  if (s.index < 0) return { base: s.base, head: s.head, label: `${s.range} (${s.commits.length} commits)` };
  const c = s.commits[s.index];
  return { base: await baseOf(s.repo, c), head: c.sha, label: `${c.short} ${c.subject}` };
}

/** Move to a commit (index), or -1 for the whole range, and update the worktree. */
export async function stepTo(s: ReviewState, index: number): Promise<{ worktree: string; hunks: Hunk[] }> {
  if (index < -1 || index >= s.commits.length) throw new Error(`No step ${index + 1}; range has ${s.commits.length} commits`);
  s.index = index;
  const { base, head } = await currentEnds(s);
  const worktree = await showChange(s.repo, base, head);
  await saveState(s);
  const hunks = await diffHunks(s.repo, base, head);
  if (index >= 0) hunks.forEach((h) => (h.commit = s.commits[index].sha));
  return { worktree, hunks };
}
