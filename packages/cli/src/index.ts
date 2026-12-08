#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  Hunk, ReviewState, git, diffHunks, fileDeps, fileDiffs, cachedSymbolGraph, currentEnds, findEditor, installedEditors, loadState, EDITOR_IDS,
  openInEditor, Navigator, removeWorktree, repoId, repoRoot, startReview, stepTo, stiletteHome, worktreeDir, locationArg, UnsafeEditorArgument,
} from '@stilette/core';

const HELP = `git-stilette: step through a branch commit by commit and review each change.

Usage: stilette <command> [args] [--repo <dir>] [--editor zed|code|cursor] [--no-open]

  start [range]        Start reviewing a range and show all of it. range: a..b, or a branch
                       (reviewed against main/master), or nothing for the current branch.
  log                  List the commits in the review; ▶ marks the current one.
  step [where]         Show one commit as uncommitted changes in the review worktree.
                       where: next (default) | prev | first | last | all | <n> | <sha>
  deps                 Changed files with what they import and what imports them (one hop).
  structure            Changed functions/classes/types and how they use each other (test code
                       and files the change does not touch are left out).
  diff                 The change shown, per file with context (--json: hunks per file).
  goto <file:line>     Jump the editor to a location in the review worktree.
  editors              List the supported editors that are installed.
  status               Show the review and worktree location.
  clean                Remove the review worktree and cached graphs.
  serve                Answer code-navigation requests (file, definition, references, hover)
                       as JSON lines on stdin/stdout, for the app's code viewer.

Every command takes --json for machine output.

Editor: --editor, else $STILETTE_EDITOR, else the first installed of Zed, VS Code, Cursor.

Stilette never touches your checkout: it uses its own worktree under
${stiletteHome()}.`;

let quiet = false;
let editorPref: string | undefined;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      'no-open': { type: 'boolean', default: false },
      editor: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [cmd, ...args] = positionals;
  quiet = !!values.json;
  editorPref = values.editor;
  if (editorPref && !EDITOR_IDS.includes(editorPref as never)) throw new Error(`Unknown editor "${editorPref}". Choose one of: ${EDITOR_IDS.join(', ')}`);

  if (cmd === 'editors') {
    const list = installedEditors();
    const chosen = findEditor(editorPref);
    if (values.json) return console.log(JSON.stringify({ editors: list, chosen }));
    if (!list.length) return console.log('No supported editor found (Zed, VS Code or Cursor).');
    for (const e of list) console.log(`${e.id === chosen?.id ? '▶' : ' '} ${e.id.padEnd(7)} ${e.name.padEnd(8)} ${e.bin}`);
    return;
  }
  if (!cmd || values.help) return console.log(HELP);

  const repo = await repoRoot(expandDir(values.repo ?? process.cwd()));
  const open = !values['no-open'];

  switch (cmd) {
    case 'start': {
      const s = await startReview(repo, args[0]);
      const range = s.range;
      const { worktree } = await stepTo(s, -1);
      if (values.json) {
        reveal(worktree, [], open);
        return console.log(JSON.stringify({ ...s, worktree }));
      }
      console.log(`Reviewing ${range}: ${s.commits.length} ${s.commits.length === 1 ? 'commit' : 'commits'}.`);
      printLog(s);
      reveal(worktree, [], open);
      console.log('\nNext: `stilette step` to go commit by commit, `stilette diff` or `stilette structure` to read the change.');
      return;
    }
    case 'log': {
      const s = await need(repo);
      return values.json ? console.log(JSON.stringify({ ...s, worktree: worktreeDir(repo) })) : printLog(s);
    }
    case 'status': {
      const s = await need(repo);
      const { label } = await currentEnds(s);
      const editor = findEditor(editorPref);
      if (values.json) return console.log(JSON.stringify({ range: s.range, index: s.index, label, worktree: worktreeDir(repo), editor }));
      console.log(`Range:    ${s.range}\nShowing:  ${label}\nWorktree: ${worktreeDir(repo)}\nEditor:   ${editor ? `${editor.name} (${editor.bin})` : missingEditor()}`);
      return;
    }
    case 'step': {
      const s = await need(repo);
      const index = target(s, args[0] ?? 'next');
      const { worktree, hunks } = await stepTo(s, index);
      const { label } = await currentEnds(s);
      reveal(worktree, hunks[0] ? [{ file: hunks[0].file, line: hunks[0].newStart }] : [], open);
      if (values.json) return console.log(JSON.stringify({ index, label, worktree, hunks: hunks.map(slim) }));
      console.log(index < 0 ? `Whole range: ${label}` : `[${index + 1}/${s.commits.length}] ${label}`);
      for (const h of hunks) console.log(`  ${statusMark(h)} ${h.file}:${h.newStart}`);
      return;
    }
    case 'deps': {
      const s = await need(repo);
      const { base, head, label } = await currentEnds(s);
      const d = await fileDeps(worktreeDir(repo), await diffHunks(repo, base, head));
      if (values.json) return console.log(JSON.stringify({ label, ...d }));
      console.log(`Dependencies of ${label}${d.truncated ? ' (some importers omitted: too many candidates)' : ''}`);
      for (const f of d.files.filter((x) => x.changed)) {
        console.log(`\n${statusMark({ status: f.status ?? 'modified' } as Hunk)} ${f.path}`);
        const mark = (p: string) => (d.files.find((x) => x.path === p)?.changed ? `${p} *` : p);
        if (f.imports.length) console.log(`   imports  ${f.imports.map(mark).join('\n            ')}`);
        if (f.importedBy.length) console.log(`   used by  ${f.importedBy.map(mark).join('\n            ')}`);
      }
      console.log('\n* = also changed');
      return;
    }
    case 'diff': {
      const s = await need(repo);
      const { base, head, label } = await currentEnds(s);
      const files = await fileDiffs(repo, base, head);
      if (values.json) return console.log(JSON.stringify({ label, files }));
      // Plain text: let git print it, with colour when on a terminal.
      process.stdout.write(await git(repo, ['diff', process.stdout.isTTY ? '--color' : '--no-color', '-M', base, head]));
      return;
    }
    case 'structure': {
      const s = await need(repo);
      const { base, head, label } = await currentEnds(s);
      const g = await cachedSymbolGraph(repo, worktreeDir(repo), base, head, await diffHunks(repo, base, head));
      if (values.json) return console.log(JSON.stringify({ label, ...g }));
      const byId = new Map(g.nodes.map((n) => [n.id, n]));
      const show = (id: string) => { const n = byId.get(id)!; return `${n.name}${n.changed ? ' *' : ''} (${n.file}:${n.line})`; };
      console.log(`Structure of ${label}${g.truncated ? ' (neighbours capped)' : ''}`);
      for (const n of g.nodes.filter((x) => x.changed)) {
        console.log(`\n${n.kind} ${n.name}  ${n.file}:${n.line}`);
        const uses = g.edges.filter((e) => e.from === n.id).map((e) => show(e.to));
        const usedBy = g.edges.filter((e) => e.to === n.id).map((e) => show(e.from));
        if (uses.length) console.log(`   uses     ${uses.join('\n            ')}`);
        if (usedBy.length) console.log(`   used by  ${usedBy.join('\n            ')}`);
      }
      console.log('\n* = also changed');
      return;
    }
    case 'goto': {
      const m = /^(.*?):(\d+)$/.exec(args[0] ?? '');
      if (!m) throw new Error('Usage: stilette goto <file>:<line>');
      reveal(worktreeDir(repo), [{ file: m[1], line: Number(m[2]) }], open);
      if (values.json) console.log(JSON.stringify({ file: m[1], line: Number(m[2]) }));
      return;
    }
    case 'serve':
      return serve(worktreeDir(repo));
    case 'clean': {
      await removeWorktree(repo);
      await rm(join(stiletteHome(), 'cache', repoId(repo)), { recursive: true, force: true });
      console.log('Removed the review worktree and its cached graphs.');
      return;
    }
    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

/** Expand a leading ~ (the app passes paths as typed, without a shell) and check the folder exists. */
function expandDir(dir: string): string {
  const p = dir.trim().replace(/^~(?=$|\/)/, homedir());
  if (!existsSync(p)) throw new Error(`Folder not found: ${p}`);
  return p;
}

function missingEditor(): string {
  const want = editorPref || process.env.STILETTE_EDITOR;
  return want
    ? `${want} not found: install its command-line launcher, or pick another with --editor`
    : 'no editor found: install Zed, VS Code or Cursor';
}

async function need(repo: string): Promise<ReviewState> {
  const s = await loadState(repo);
  if (!s) throw new Error('No review in progress. Run `stilette start [range]` first.');
  return s;
}

function target(s: ReviewState, where: string): number {
  const last = s.commits.length - 1;
  switch (where) {
    case 'next': return Math.min(s.index + 1, last);
    case 'prev': return Math.max(s.index - 1, 0);
    case 'first': return 0;
    case 'last': return last;
    case 'all': return -1;
  }
  if (/^\d+$/.test(where)) return Number(where) - 1;
  const i = s.commits.findIndex((c) => c.sha.startsWith(where));
  if (i < 0) throw new Error(`${where} is not a commit in ${s.range}`);
  return i;
}

function printLog(s: ReviewState) {
  s.commits.forEach((c, i) => {
    const mark = i === s.index ? '▶' : ' ';
    console.log(`${mark} ${String(i + 1).padStart(2)}. ${c.short}  ${c.subject}  (${c.author})`);
  });
  if (s.index < 0) console.log('  (showing the whole range)');
}

function statusMark(h: Hunk): string {
  return { added: 'A', deleted: 'D', modified: 'M', renamed: 'R' }[h.status];
}

function reveal(worktree: string, locs: { file: string; line?: number }[], open: boolean) {
  let unsafe: string | null = null;
  try {
    if (open && openInEditor(worktree, locs, editorPref)) return;
  } catch (e) {
    if (!(e instanceof UnsafeEditorArgument)) throw e;
    unsafe = e.message;
  }
  if (unsafe) console.error(unsafe);
  if (quiet) return;
  const targets = locs.length ? locs.map((l) => locationArg(worktree, l)) : [worktree];
  if (open && !unsafe) console.log(`(${missingEditor()})`);
  for (const t of targets) console.log(`→ ${t}`);
}

const slim = (h: Hunk) => ({ id: h.id, file: h.file, status: h.status, newStart: h.newStart, newLines: h.newLines, commit: h.commit });

main().catch((e) => {
  console.error(`stilette: ${e.message ?? e}`);
  process.exit(1);
});

/**
 * One JSON request per stdin line: {"id", "method", "params"}; one JSON answer per stdout line:
 * {"id", "result"} or {"id", "error"}. Requests are answered in order. Ends when stdin closes,
 * that is when the app that started it quits.
 */
async function serve(root: string): Promise<void> {
  const { createInterface } = await import('node:readline');
  const nav = new Navigator(root);
  type P = { file: string; line: number; col: number };
  const methods: Record<string, (p: any) => Promise<unknown>> = {
    file: (p: { file: string }) => nav.file(p.file),
    definition: (p: P) => nav.definition(p.file, p.line, p.col),
    references: (p: P) => nav.references(p.file, p.line, p.col),
    hover: (p: P) => nav.hover(p.file, p.line, p.col),
  };
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let id: unknown = null;
    try {
      const req = JSON.parse(line);
      id = req.id;
      const fn = methods[req.method];
      if (!fn) throw new Error(`Unknown method: ${req.method}`);
      process.stdout.write(JSON.stringify({ id, result: (await fn(req.params ?? {})) ?? null }) + '\n');
    } catch (e: any) {
      if (process.env.STILETTE_DEBUG) console.error(e?.stack ?? e);
      process.stdout.write(JSON.stringify({ id, error: String(e?.message ?? e) }) + '\n');
    }
  }
}
