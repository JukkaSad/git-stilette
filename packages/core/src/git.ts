import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const pexec = promisify(execFile);

/** git's well-known empty tree object. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * Settings every call runs with, whatever the user's config says: paths come out as plain UTF-8
 * (not octal-escaped), so file names in git's output match the files on disk.
 */
const FIXED_CONFIG = ['-c', 'core.quotePath=false'];

export async function git(cwd: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): Promise<string> {
  const opts = { cwd, maxBuffer: 256 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) };
  const argv = [...FIXED_CONFIG, ...args];
  if (input !== undefined) {
    return new Promise((resolve, reject) => {
      const child = execFile('git', argv, opts, (err, stdout, stderr) => {
        if (err) reject(new GitError(args, stderr || err.message));
        else resolve(stdout);
      });
      child.stdin!.end(input);
    });
  }
  try {
    const { stdout } = await pexec('git', argv, opts);
    return stdout;
  } catch (e: any) {
    throw new GitError(args, e.stderr || e.message);
  }
}

export class GitError extends Error {
  constructor(public args: string[], public stderr: string) {
    super(`git ${args.join(' ')} failed: ${String(stderr).trim()}`);
  }
}

export async function repoRoot(cwd: string): Promise<string> {
  return (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
}

export async function resolveRev(repo: string, rev: string): Promise<string> {
  return (await git(repo, ['rev-parse', '--verify', `${rev}^{commit}`])).trim();
}

export interface Commit {
  sha: string;
  short: string;
  author: string;
  date: string;
  subject: string;
  parents: string[];
}

const SEP = '\x1f';

/**
 * Commits in `range` (e.g. `main..feature`), oldest first, following first parents
 * so that a merged branch is reviewed as its merge commits on the mainline.
 */
export async function listCommits(repo: string, range: string): Promise<Commit[]> {
  const out = await git(repo, [
    'log', '--reverse', '--first-parent', `--format=%H${SEP}%h${SEP}%an${SEP}%aI${SEP}%P${SEP}%s`, range, '--',
  ]);
  return out.split('\n').filter(Boolean).map((line) => {
    const [sha, short, author, date, parents, ...subject] = line.split(SEP);
    return { sha, short, author, date, subject: subject.join(SEP), parents: parents ? parents.split(' ') : [] };
  });
}

/** Commit to diff a commit against: its first parent, or an empty commit for a root commit. */
export async function baseOf(repo: string, commit: Commit): Promise<string> {
  return commit.parents[0] ?? (await emptyCommit(repo));
}

/**
 * Fixed identity and dates, so the empty base commit has the same sha on every call (review
 * state and cached graphs are keyed by it) and does not depend on the user's git identity.
 */
const EMPTY_COMMIT_ENV = {
  GIT_AUTHOR_NAME: 'Git Stilette', GIT_AUTHOR_EMAIL: 'stilette@localhost', GIT_AUTHOR_DATE: '1970-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Git Stilette', GIT_COMMITTER_EMAIL: 'stilette@localhost', GIT_COMMITTER_DATE: '1970-01-01T00:00:00Z',
};

/** An (unreferenced) commit with the empty tree, so a root commit can be shown as all-added. Deterministic. */
export async function emptyCommit(repo: string): Promise<string> {
  const out = await git(repo, ['-c', 'commit.gpgSign=false', 'commit-tree', EMPTY_TREE, '-m', 'stilette: empty base'], undefined, EMPTY_COMMIT_ENV);
  return out.trim();
}

const BASE_BRANCHES = ['main', 'master', 'origin/main', 'origin/master'];

/** The first base branch that `rev` has diverged from, or null when `rev` is on all of them. */
async function detectBase(repo: string, rev: string): Promise<string | null> {
  const head = await resolveRev(repo, rev);
  for (const base of BASE_BRANCHES) {
    try {
      await resolveRev(repo, base);
      const mb = (await git(repo, ['merge-base', base, head])).trim();
      if (mb !== head) return base;
    } catch { /* branch missing or unrelated history: try next */ }
  }
  return null;
}

/**
 * Turn what the user typed into an explicit range. `a..b` and `a...b` stay as they are.
 * A bare rev (a branch, tag or sha) means "what it adds on top of main/master": `main..rev`.
 * A rev that is on the base branch itself gets its last 10 commits (or its whole history if shorter).
 */
export async function normalizeRange(repo: string, range = 'HEAD'): Promise<string> {
  if (range.includes('..')) return range;
  // Name the checked-out branch instead of HEAD, so the review says what it is about
  // and stays on that branch if the user switches branches later.
  if (range === 'HEAD') range = (await currentBranch(repo)) ?? 'HEAD';
  const base = await detectBase(repo, range);
  if (base) return `${base}..${range}`;
  const count = Number((await git(repo, ['rev-list', '--count', range])).trim());
  return count > 10 ? `${range}~10..${range}` : range;
}

/** The checked-out branch's short name, or null on a detached HEAD. */
export async function currentBranch(repo: string): Promise<string | null> {
  try {
    return (await git(repo, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim() || null;
  } catch {
    return null;
  }
}

/** Split `a..b` / `a...b` into endpoints; a bare rev means its whole history (see normalizeRange). */
export async function rangeEnds(repo: string, range: string): Promise<{ base: string; head: string }> {
  const m = /^(.*?)\.\.\.?(.*)$/.exec(range);
  if (!m) return { base: await emptyCommit(repo), head: await resolveRev(repo, range) };
  const head = await resolveRev(repo, m[2] || 'HEAD');
  const left = await resolveRev(repo, m[1] || 'HEAD');
  const base = (await git(repo, ['merge-base', left, head])).trim();
  return { base, head };
}
