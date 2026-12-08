import { readFileSync, existsSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cachedSymbolGraph, diffHunks, listCommits, parseDiff, rangeEnds, showChange, startReview, stepTo,
  Navigator, loadState, worktreeDir, emptyCommit, normalizeRange, fileDeps, symbolGraph, unquote,
} from '../src/index.js';
import { Fixture, makeFixture, sh } from './fixture.js';

let fx: Fixture;

beforeAll(() => {
  fx = makeFixture();
  process.env.STILETTE_HOME = fx.home;
});
afterAll(() => fx.cleanup());

const status = (wt: string) => sh(wt, 'status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean).sort();

describe('git basics', () => {
  it('lists range commits oldest first', async () => {
    const cs = await listCommits(fx.repo, 'main..feature');
    expect(cs.map((c) => c.subject)).toEqual([
      'Add ReviewPath model', 'Render review path as markdown', 'Add md format to export command',
      'Fix line mapping for renamed files', 'Remove legacy flag, move string utils',
    ]);
  });

  it('reads a bare branch as what it adds on top of main', async () => {
    expect(await normalizeRange(fx.repo, 'feature')).toBe('main..feature');
    expect(await normalizeRange(fx.repo)).toBe('main..feature'); // names the checked-out branch
    expect(await normalizeRange(fx.repo, 'main..feature')).toBe('main..feature');
    expect(await normalizeRange(fx.repo, 'main')).toBe('main'); // on the base itself, short history: all of it
    const s = await startReview(fx.repo, 'feature');
    expect(s.range).toBe('main..feature');
    expect(s.commits).toHaveLength(5);
  });

  it('resolves range ends via merge-base', async () => {
    const { base, head } = await rangeEnds(fx.repo, 'main..feature');
    expect(base).toBe(fx.shas.root);
    expect(head).toBe(fx.shas.tidy);
  });
});

describe('diff parsing', () => {
  it('parses added, deleted and renamed files', async () => {
    const hs = await diffHunks(fx.repo, fx.shas.fix, fx.shas.tidy);
    const byFile = Object.fromEntries(hs.map((h) => [h.file, h]));
    expect(byFile['src/legacy.ts'].status).toBe('deleted');
    expect(byFile['src/text/strings.ts'].status).toBe('renamed');
    expect(byFile['src/text/strings.ts'].oldFile).toBe('src/util/strings.ts');
  });

  it('gives line numbers of zero-context hunks', async () => {
    const hs = await diffHunks(fx.repo, fx.shas.cli, fx.shas.fix);
    expect(hs.map((h) => [h.newStart, h.newLines])).toEqual([[7, 2], [13, 1], [17, 1]]);
  });

  it('handles quoted paths', () => {
    const hs = parseDiff('diff --git "a/sp ace.ts" "b/sp ace.ts"\n--- "a/sp ace.ts"\n+++ "b/sp ace.ts"\n@@ -1 +1 @@\n-a\n+b\n');
    expect(hs[0].file).toBe('sp ace.ts');
  });
});

describe('worktree review state', () => {
  it('shows a single commit as uncommitted changes on its parent', async () => {
    const wt = await showChange(fx.repo, fx.shas.markdown, fx.shas.cli);
    expect(sh(wt, 'rev-parse', 'HEAD').trim()).toBe(fx.shas.markdown);
    expect(status(wt)).toEqual([' M package.json', ' M src/cli/export.ts']);
    expect(readFileSync(join(wt, 'src/cli/export.ts'), 'utf8')).toContain('toMarkdown(review.path)');
  });

  it('shows added, deleted and renamed files', async () => {
    const wt = await showChange(fx.repo, fx.shas.fix, fx.shas.tidy);
    expect(status(wt)).toEqual([' D src/legacy.ts', ' D src/util/strings.ts', '?? src/text/strings.ts']);
    expect(existsSync(join(wt, 'src/legacy.ts'))).toBe(false);
  });

  it('shows a root commit against an empty base', async () => {
    const wt = await showChange(fx.repo, await emptyCommit(fx.repo), fx.shas.root);
    expect(status(wt).every((l) => l.startsWith('??'))).toBe(true);
    expect(status(wt)).toContain('?? src/store.ts');
  });

  it('waits for a lock another git holds, and removes a stale one', async () => {
    const wt = await showChange(fx.repo, fx.shas.markdown, fx.shas.cli);
    const lock = resolve(wt, sh(wt, 'rev-parse', '--git-path', 'index.lock').trim());
    // Held by "an editor" for a moment.
    writeFileSync(lock, '');
    setTimeout(() => rmSync(lock, { force: true }), 400);
    await showChange(fx.repo, fx.shas.fix, fx.shas.tidy);
    expect(status(wt)).toContain('?? src/text/strings.ts');
    // Left by a git that died long ago.
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    await showChange(fx.repo, fx.shas.markdown, fx.shas.cli);
    expect(existsSync(lock)).toBe(false);
    expect(status(wt)).toEqual([' M package.json', ' M src/cli/export.ts']);
  });

  it('never touches the user checkout', async () => {
    expect(sh(fx.repo, 'status', '--porcelain')).toBe('');
    expect(sh(fx.repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('feature');
    expect(worktreeDir(fx.repo).startsWith(fx.home)).toBe(true);
  });
});

describe('review session', () => {
  it('steps through commits and persists position', async () => {
    const s = await startReview(fx.repo, 'main..feature');
    expect(s.commits).toHaveLength(5);
    const { hunks } = await stepTo(s, 1);
    expect(hunks.map((h) => h.file)).toEqual(['src/export/markdown.ts']);
    expect((await loadState(fx.repo))!.index).toBe(1);
  });

  it('shows each commit as its own change', async () => {
    const s = await startReview(fx.repo, 'main..feature');
    const counts: number[] = [];
    for (let i = 0; i < s.commits.length; i++) counts.push((await stepTo(s, i)).hunks.length);
    expect(counts).toEqual([1, 1, 4, 3, 2]);
  });
});

describe('file dependencies', () => {
  it('shows changed files with what they import and what imports them', async () => {
    const s = await startReview(fx.repo, 'main..feature');
    const { worktree, hunks } = await stepTo(s, -1);
    const d = await fileDeps(worktree, hunks);
    const f = (p: string) => d.files.find((x) => x.path === p)!;

    expect(f('src/cli/export.ts')).toMatchObject({ changed: true, imports: ['src/export/markdown.ts', 'src/store.ts'], importedBy: ['src/cli/index.ts'] });
    expect(f('src/export/markdown.ts')).toMatchObject({ changed: true, imports: ['src/review/path.ts'], importedBy: ['src/cli/export.ts'] });
    expect(f('src/review/path.ts').imports).toEqual(['src/git/diff.ts']);
    // Unchanged neighbours are included, one hop away.
    expect(f('src/store.ts')).toMatchObject({ changed: false, importedBy: ['src/cli/export.ts'] });
    expect(f('src/cli/index.ts')).toMatchObject({ changed: false, imports: ['src/cli/export.ts'] });
    // Deleted and non-code files are listed without links.
    expect(f('src/legacy.ts')).toMatchObject({ changed: true, status: 'deleted', imports: [], importedBy: [] });
    expect(d.files.findIndex((x) => !x.changed)).toBeGreaterThan(d.files.filter((x) => x.changed).length - 1);
    expect(d.truncated).toBe(false);
  });
});

describe('symbol graph', () => {
  it('draws changed symbols and how they use each other, only in touched files', async () => {
    const s = await startReview(fx.repo, 'main..feature');
    const { worktree, hunks } = await stepTo(s, -1);
    const g = await symbolGraph(worktree, hunks);
    const node = (id: string) => g.nodes.find((n) => n.id === id);
    const edge = (from: string, to: string) => g.edges.some((e) => e.from === from && e.to === to);

    // A wholly new class is one node, not its constructor; edits count for the function they are in.
    expect(node('src/review/path.ts::ReviewPath')).toMatchObject({ kind: 'class', changed: true });
    expect(node('src/review/path.ts::ReviewPath.constructor')).toBeUndefined();
    expect(node('src/git/diff.ts::parseHeader')!.hunks).toHaveLength(2);
    // Uses between changed symbols, across files and commits.
    expect(edge('src/cli/export.ts::runExport', 'src/export/markdown.ts::toMarkdown')).toBe(true);
    expect(edge('src/export/markdown.ts::toMarkdown', 'src/review/path.ts::ReviewPath')).toBe(true);
    // Files the change does not touch are left out, with their symbols and arrows.
    const files = new Set(g.nodes.map((n) => n.file));
    for (const n of g.nodes) expect(g.nodes.some((m) => m.changed && m.file === n.file), n.id).toBe(true);
    expect(files.has('src/store.ts')).toBe(false);
    expect(files.has('src/cli/index.ts')).toBe(false);
    expect(g.edges.every((e) => node(e.from) && node(e.to))).toBe(true);
    expect(g.truncated).toBe(false);
  });

  it('caches a graph by its two commits', async () => {
    const s = await startReview(fx.repo, 'main..feature');
    const { worktree, hunks } = await stepTo(s, -1);
    const first = await cachedSymbolGraph(fx.repo, worktree, s.base, s.head, hunks);
    expect(first).toEqual(await symbolGraph(worktree, hunks));
    // Served from the cache: an empty root could not produce it.
    expect(await cachedSymbolGraph(fx.repo, join(fx.home, 'nowhere'), s.base, s.head, hunks)).toEqual(first);
    // A graph built while the worktree holds another change is not cached.
    const other = 'f'.repeat(40);
    await cachedSymbolGraph(fx.repo, worktree, s.base, other, hunks);
    expect((await cachedSymbolGraph(fx.repo, join(fx.home, 'nowhere'), s.base, other, hunks)).nodes).toEqual([]);
  });
});

describe('code navigation', () => {
  it('finds definitions across files, uses, and hover types', async () => {
    const s = await startReview(fx.repo, 'main..feature');
    const { worktree } = await stepTo(s, -1);
    const nav = new Navigator(worktree);
    const src = readFileSync(join(worktree, 'src/cli/export.ts'), 'utf8').split('\n');
    const line = src.findIndex((l) => l.includes('toMarkdown(')) + 1;
    const col = src[line - 1].indexOf('toMarkdown(') + 2;

    const defs = await nav.definition('src/cli/export.ts', line, col);
    expect(defs.map((d) => d.file)).toContain('src/export/markdown.ts');
    const md = readFileSync(join(worktree, 'src/export/markdown.ts'), 'utf8').split('\n');
    const d = defs.find((x) => x.file === 'src/export/markdown.ts')!;
    expect(md[d.line - 1].slice(d.col - 1, d.endCol - 1)).toBe('toMarkdown');

    const refs = await nav.references('src/export/markdown.ts', d.line, d.col);
    expect(refs.some((r) => r.file === 'src/cli/export.ts' && r.line === line)).toBe(true);

    expect((await nav.hover('src/cli/export.ts', line, col))?.text).toMatch(/toMarkdown/);
    // A stale position past the end of a line is clamped, not an error.
    expect(await nav.hover('src/cli/export.ts', line, 999)).not.toBeUndefined();
    expect((await nav.file('src/cli/export.ts')).text).toBe(src.join('\n'));
    await expect(nav.file('../outside.ts')).rejects.toThrow(/Not a file in the review worktree/);
    await expect(nav.file('.git/config')).rejects.toThrow(/Not a file in the review worktree/);
  });
});

describe('test files', () => {
  it('recognises test code and leaves the rest', async () => {
    const { isTestFile } = await import('../src/symbols.js');
    for (const p of ['src/a.test.ts', 'src/a.spec.tsx', 'lib/x_test.js', 'src/a.itest.ts', 'src/__tests__/a.ts', 'test/fixture.ts', 'server/tests/util.ts', 'e2e/login.ts', 'src/__mocks__/db.ts']) {
      expect(isTestFile(p), p).toBe(true);
    }
    for (const p of ['src/testimonials.ts', 'src/latest/a.ts', 'src/contest.tsx', 'src/testing-library.ts', 'src/inspect.ts']) {
      expect(isTestFile(p), p).toBe(false);
    }
  });
});

describe('file diffs', () => {
  it('groups the change per file with context and counts lines like git', async () => {
    const { fileDiffs } = await import('../src/diff.js');
    const files = await fileDiffs(fx.repo, 'main', 'feature');
    const numstat = sh(fx.repo, 'diff', '--numstat', '-M', 'main', 'feature').trim().split('\n').map((l) => l.split('\t'));
    expect(files).toHaveLength(numstat.length);
    for (const [add, del] of numstat) {
      expect(files.some((f) => f.additions === Number(add) && f.deletions === Number(del))).toBe(true);
    }
    const diff = files.find((f) => f.file === 'src/git/diff.ts')!;
    expect(diff.hunks[0].lines.some((l) => l.startsWith(' '))).toBe(true); // context lines
  });
});

describe('review fixes', () => {
  /** A small repo of its own: base commit, then one commit with `files`. */
  const mini = (name: string, base: Record<string, string>, change: Record<string, string>) => {
    const repo = join(fx.home, '..', name);
    mkdirSync(repo, { recursive: true });
    sh(repo, 'init', '-q', '-b', 'main');
    const put = (files: Record<string, string>, msg: string) => {
      for (const [p, text] of Object.entries(files)) {
        mkdirSync(dirname(join(repo, p)), { recursive: true });
        writeFileSync(join(repo, p), text);
      }
      sh(repo, 'add', '-A');
      sh(repo, 'commit', '-q', '-m', msg);
    };
    put(base, 'base');
    put(change, 'change');
    return repo;
  };

  it('makes the same empty base commit every time, in every repo', async () => {
    const sha = 'c5e157235ec3fa254064cf4ebd6af319019a5838';
    expect(await emptyCommit(fx.repo)).toBe(sha);
    await new Promise((r) => setTimeout(r, 1100)); // commit dates have one-second resolution
    expect(await emptyCommit(fx.repo)).toBe(sha);
  });

  it('reads non-ASCII and quoted file names as they are on disk', async () => {
    expect(unquote('"src/k\\303\\244ytt\\303\\244j\\303\\244.ts"')).toBe('src/käyttäjä.ts');
    expect(unquote('"a\\tb \\"c\\" \\\\ d.ts"')).toBe('a\tb "c" \\ d.ts');
    expect(unquote('"🙂\\303\\266.ts"')).toBe('🙂ö.ts');
    expect(unquote('plain.ts')).toBe('plain.ts');
    const repo = mini('unicode', { 'src/a.ts': 'export const a = 1\n' }, { 'src/käyttäjä.ts': 'export const x = 1\n' });
    sh(repo, 'config', 'core.quotePath', 'true');
    sh(repo, 'config', 'diff.noprefix', 'true');
    const hunks = await diffHunks(repo, 'HEAD~1', 'HEAD');
    expect(hunks.map((h) => h.file)).toEqual(['src/käyttäjä.ts']);
  });

  it('draws a wholly new class as one node, with the uses of its methods', async () => {
    const repo = mini('newclass', { 'src/a.ts': 'export function helper() { return 1 }\n' }, {
      'src/a.ts': 'export function helper() { return 2 }\n',
      'src/b.ts': "import { helper } from './a'\n\nexport class Svc {\n  run() {\n    return helper() + 1\n  }\n}\n",
    });
    const g = await symbolGraph(repo, await diffHunks(repo, 'HEAD~1', 'HEAD'));
    expect(g.nodes.map((n) => [n.id, n.changed])).toEqual([['src/a.ts::helper', true], ['src/b.ts::Svc', true]]);
    expect(g.edges).toEqual([{ from: 'src/b.ts::Svc', to: 'src/a.ts::helper' }]);
  });
});
