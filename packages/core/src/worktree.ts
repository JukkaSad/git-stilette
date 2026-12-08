import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, symlink, lstat, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { git, GitError } from './git.js';

/** Where Stilette keeps worktrees and review state. Override with STILETTE_HOME. */
export function stiletteHome(): string {
  if (process.env.STILETTE_HOME) return process.env.STILETTE_HOME;
  if (platform() === 'darwin') return join(homedir(), 'Library', 'Application Support', 'GitStilette');
  if (platform() === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'GitStilette');
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'git-stilette');
}

export function repoId(repo: string): string {
  return `${basename(repo)}-${createHash('sha1').update(repo).digest('hex').slice(0, 10)}`;
}

export function worktreeDir(repo: string): string {
  return join(stiletteHome(), 'wt', repoId(repo));
}

/** Create (once) a detached worktree that Stilette fully owns. */
export async function ensureWorktree(repo: string): Promise<string> {
  const dir = worktreeDir(repo);
  if (existsSync(join(dir, '.git'))) return dir;
  await mkdir(dirname(dir), { recursive: true });
  await git(repo, ['worktree', 'prune']);
  await git(repo, ['worktree', 'add', '--detach', '--force', dir, 'HEAD']);
  return dir;
}

export async function removeWorktree(repo: string): Promise<void> {
  const dir = worktreeDir(repo);
  if (existsSync(dir)) await git(repo, ['worktree', 'remove', '--force', dir]);
  await git(repo, ['worktree', 'prune']);
}

/**
 * Put the worktree in the "review state": HEAD (and index) at `base`, files on disk at `head`.
 * An editor then shows exactly base→head as uncommitted changes, while every file
 * holds real code at `head`, so language servers navigate the reviewed version.
 */
export async function showChange(repo: string, base: string, head: string): Promise<string> {
  const wt = await ensureWorktree(repo);
  await writeShown(wt, null);
  await wtGit(wt, ['reset', '--hard', '-q']);
  await wtGit(wt, ['clean', '-fdq']);
  await wtGit(wt, ['checkout', '-q', '--detach', base]);
  // No-overlay restore of the whole tree: writes head's files and deletes those head lacks.
  await wtGit(wt, ['restore', '--source', head, '--worktree', '--', ':/']);
  // Files added by head are untracked now; restore leaves them in place. Files removed
  // by head but tracked at base were deleted by the no-overlay restore.
  await linkNodeModules(repo, wt);
  await writeShown(wt, `${base} ${head}`);
  return wt;
}

/** Where the worktree records which change it holds (inside its git dir, out of the editor's sight). */
async function shownFile(wt: string): Promise<string> {
  return resolve(wt, (await git(wt, ['rev-parse', '--git-path', 'stilette-shown'])).trim());
}

async function writeShown(wt: string, value: string | null): Promise<void> {
  const file = await shownFile(wt);
  if (value === null) await unlink(file).catch(() => {});
  else await writeFile(file, value);
}

/** "<base> <head>" of the change the worktree holds; null while a step is rewriting it. */
export async function shownChange(wt: string): Promise<string | null> {
  return readFile(await shownFile(wt), 'utf8').catch(() => null);
}

const LOCK_WAIT_MS = 15_000;
const STALE_LOCK_MS = 10_000;

/**
 * Run git in the review worktree, waiting out index.lock. Editors run `git status` and
 * fetches in the worktree they have open, and those hold the lock for a moment. The
 * worktree is Stilette's own, so a lock that stays put is left by a git that died
 * (for example one killed mid-checkout) and is removed.
 */
async function wtGit(wt: string, args: string[]): Promise<string> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      return await git(wt, args);
    } catch (e) {
      if (!(e instanceof GitError) || !/index\.lock'?: File exists/.test(e.stderr) || Date.now() > deadline) throw e;
      const lock = resolve(wt, (await git(wt, ['rev-parse', '--git-path', 'index.lock'])).trim());
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > STALE_LOCK_MS) await unlink(lock).catch(() => {});
      else await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/** Symlink node_modules from the user's checkout so TS tooling resolves packages in the worktree. */
async function linkNodeModules(repo: string, wt: string): Promise<void> {
  const candidates = ['.', ...(await workspaceDirs(repo))];
  for (const rel of candidates) {
    const src = join(repo, rel, 'node_modules');
    const dst = join(wt, rel, 'node_modules');
    if (!existsSync(src) || !existsSync(join(wt, rel))) continue;
    try { await lstat(dst); continue; } catch { /* missing: link it */ }
    // A junction on Windows: directory symlinks there need admin rights or developer mode.
    await symlink(src, dst, platform() === 'win32' ? 'junction' : 'dir').catch(() => {});
  }
}

async function workspaceDirs(repo: string): Promise<string[]> {
  const out: string[] = [];
  for (const top of ['packages', 'apps', 'client', 'server', 'libs']) {
    const p = join(repo, top);
    if (!existsSync(p)) continue;
    if (existsSync(join(p, 'node_modules'))) out.push(top);
    for (const e of await readdir(p, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory() && existsSync(join(p, e.name, 'node_modules'))) out.push(join(top, e.name));
    }
  }
  return out;
}
