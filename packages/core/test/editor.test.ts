import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cmdCommandLine, editorCommand, findEditor, UnsafeEditorArgument } from '../src/index.js';

const saved = { ...process.env };
afterEach(() => {
  for (const k of ['PATH', 'STILETTE_EDITOR', 'STILETTE_APP_DIRS']) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

/** A launcher's file name: Windows finds commands by extension (code.cmd). */
const bin = (n: string) => (process.platform === 'win32' ? `${n}.cmd` : n);

function fakeBins(...names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'stilette-bin-'));
  for (const n of names) { writeFileSync(join(dir, bin(n)), '#!/bin/sh\n'); chmodSync(join(dir, bin(n)), 0o755); }
  return dir;
}

describe('editor launch commands', () => {
  const loc = [{ file: 'src/a.ts', line: 12 }];

  it('opens Zed with the worktree and file:line', () => {
    expect(editorCommand({ id: 'zed', name: 'Zed', bin: '/z' }, '/wt', loc)).toEqual(['/z', '/wt', `${join('/wt', 'src/a.ts')}:12`]);
  });

  it('opens VS Code and Cursor in a reused window with -g', () => {
    expect(editorCommand({ id: 'code', name: 'VS Code', bin: '/c' }, '/wt', loc)).toEqual(['/c', '-r', '/wt', '-g', `${join('/wt', 'src/a.ts')}:12`]);
    expect(editorCommand({ id: 'cursor', name: 'Cursor', bin: '/k' }, '/wt')).toEqual(['/k', '-r', '/wt']);
  });
});

describe('choosing an editor', () => {
  it('honours a preference, then STILETTE_EDITOR, then install order', () => {
    const dir = fakeBins('code', 'cursor');
    try {
      process.env.PATH = dir;
      process.env.STILETTE_APP_DIRS = dir; // ignore editors installed on this machine
      delete process.env.STILETTE_EDITOR;
      expect(findEditor()?.id).toBe('code'); // Zed missing: first installed wins
      expect(findEditor('cursor')?.bin).toBe(join(dir, bin('cursor')));
      process.env.STILETTE_EDITOR = 'cursor';
      expect(findEditor()?.id).toBe('cursor');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects unknown editors', () => {
    expect(() => findEditor('vim')).toThrow(/Unknown editor/);
  });
});

describe('cmd.exe command line for .cmd launchers', () => {
  it('quotes every part, and the whole line once more for /s /c', () => {
    expect(cmdCommandLine(['C:\\VS Code\\bin\\code.cmd', '-g', 'C:\\wt\\a & b (1).ts:3']))
      .toBe('""C:\\VS Code\\bin\\code.cmd" "-g" "C:\\wt\\a & b (1).ts:3""');
  });

  it('refuses parts that would break out of the quotes or expand variables', () => {
    for (const evil of ['x" & calc & ".ts', '%COMSPEC%.ts', 'a\nb.ts']) {
      expect(() => cmdCommandLine(['code.cmd', `C:\\wt\\${evil}`])).toThrow(UnsafeEditorArgument);
    }
  });
});
