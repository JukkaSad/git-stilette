import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Aino', GIT_AUTHOR_EMAIL: 'aino@example.com',
      GIT_COMMITTER_NAME: 'Aino', GIT_COMMITTER_EMAIL: 'aino@example.com',
    },
  });
}

function write(repo: string, files: Record<string, string | null>) {
  for (const [p, content] of Object.entries(files)) {
    const abs = join(repo, p);
    if (content === null) rmSync(abs);
    else {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
  }
}

function commit(repo: string, msg: string, files: Record<string, string | null>) {
  write(repo, files);
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-q', '-m', msg);
  return sh(repo, 'rev-parse', 'HEAD').trim();
}

export interface Fixture { repo: string; home: string; shas: Record<string, string>; cleanup(): void }

/**
 * main: root commit (store + diff + config)
 * feature (5 commits): ReviewPath → toMarkdown → runExport chain, a rename-aware
 * line-mapping fix across two hunks, a deleted file, a renamed file, a package.json bump.
 */
export function makeFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'stilette-')));
  const repo = join(base, 'review-tool');
  const home = join(base, 'home');
  mkdirSync(repo);
  sh(repo, 'init', '-q', '-b', 'main');
  const shas: Record<string, string> = {};

  shas.root = commit(repo, 'Initial import', {
    'package.json': '{\n  "name": "review-tool",\n  "version": "0.2.0",\n  "bin": {\n    "review": "dist/cli/index.js"\n  }\n}\n',
    'tsconfig.json': '{ "compilerOptions": { "strict": true, "module": "ESNext", "moduleResolution": "Bundler", "target": "ES2022" }, "include": ["src"] }\n',
    'src/git/diff.ts': [
      'export interface Hunk { file: string; start: number; oldStart: number; newStart: number; renamedFrom?: string; oldStartInSource?: number }',
      'export interface HunkHeader { oldStart: number; newStart: number; renamedFrom?: string }',
      'const HEADER_RE = /@@ -(\\d+),?(\\d*) \\+(\\d+)/',
      'const RENAME_RE = /rename from (.*)/',
      '',
      'export function mapLine(h: Hunk, line: number): number {',
      '  return h.newStart + (line - h.oldStart)',
      '}',
      '',
      'export function parseHeader(raw: string): HunkHeader {',
      '  const m = HEADER_RE.exec(raw)!',
      '  return {',
      '    oldStart: +m[1],',
      '    newStart: +m[3],',
      '  }',
      '}',
      '',
    ].join('\n'),
    'src/store.ts': 'export interface Review { range: string; path: any }\nexport async function loadReview(range: string): Promise<Review> {\n  return { range, path: null }\n}\nexport async function writeOut(text: string, file?: string) {\n  console.log(file, text)\n}\n',
    'src/cli/export.ts': "import { loadReview } from '../store'\n\nexport interface ExportArgs { range: string; format: string; file?: string }\n\nexport async function runExport(args: ExportArgs) {\n  const review = await loadReview(args.range)\n  console.log(JSON.stringify(review, null, 2))\n}\n",
    'src/legacy.ts': 'export const LEGACY = true\n',
    'src/cli/index.ts': "import { runExport } from './export'\n\nrunExport({ range: process.argv[2], format: 'md' })\n",
    'src/util/strings.ts': 'export function pad(s: string) {\n  return s.padStart(4)\n}\n',
  });
  sh(repo, 'checkout', '-q', '-b', 'feature');

  shas.path = commit(repo, 'Add ReviewPath model', {
    'src/review/path.ts': "import type { Hunk } from '../git/diff'\n\nexport interface ReviewStop {\n  hunk: Hunk\n  note?: string\n  done: boolean\n}\n\nexport class ReviewPath {\n  constructor(public readonly title: string, public stops: ReviewStop[] = []) {}\n}\n",
  });
  shas.markdown = commit(repo, 'Render review path as markdown', {
    'src/export/markdown.ts': "import { ReviewPath } from '../review/path'\n\nexport function toMarkdown(path: ReviewPath): string {\n  const lines = ['# ' + path.title, '']\n  path.stops.forEach((s, i) => {\n    lines.push(`- [${s.done ? 'x' : ' '}] ${i + 1}. ${s.hunk.file}:${s.hunk.start}`)\n  })\n  return lines.join('\\n')\n}\n",
  });
  shas.cli = commit(repo, 'Add md format to export command', {
    'src/cli/export.ts': "import { loadReview, writeOut } from '../store'\nimport { toMarkdown } from '../export/markdown'\n\nexport interface ExportArgs { range: string; format: string; file?: string }\n\nexport async function runExport(args: ExportArgs) {\n  const review = await loadReview(args.range)\n  const out = args.format === 'md'\n    ? toMarkdown(review.path)\n    : JSON.stringify(review, null, 2)\n  await writeOut(out, args.file)\n}\n",
    'package.json': '{\n  "name": "review-tool",\n  "version": "0.3.0",\n  "bin": {\n    "review-export": "dist/cli/export.js",\n    "review": "dist/cli/index.js"\n  }\n}\n',
  });
  shas.fix = commit(repo, 'Fix line mapping for renamed files', {
    'src/git/diff.ts': [
      'export interface Hunk { file: string; start: number; oldStart: number; newStart: number; renamedFrom?: string; oldStartInSource?: number }',
      'export interface HunkHeader { oldStart: number; newStart: number; renamedFrom?: string }',
      'const HEADER_RE = /@@ -(\\d+),?(\\d*) \\+(\\d+)/',
      'const RENAME_RE = /rename from (.*)/',
      '',
      'export function mapLine(h: Hunk, line: number): number {',
      '  const base = h.renamedFrom ? h.oldStartInSource ?? h.oldStart : h.oldStart',
      '  return h.newStart + (line - base)',
      '}',
      '',
      'export function parseHeader(raw: string): HunkHeader {',
      '  const m = HEADER_RE.exec(raw)!',
      '  const rename = RENAME_RE.exec(raw)',
      '  return {',
      '    oldStart: +m[1],',
      '    newStart: +m[3],',
      '    renamedFrom: rename?.[1],',
      '  }',
      '}',
      '',
    ].join('\n'),
  });
  shas.tidy = commit(repo, 'Remove legacy flag, move string utils', {
    'src/legacy.ts': null,
    'src/util/strings.ts': null,
    'src/text/strings.ts': 'export function pad(s: string) {\n  return s.padStart(4)\n}\n',
  });

  return { repo, home, shas, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}
