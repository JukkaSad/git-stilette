import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export type EditorId = 'zed' | 'code' | 'cursor';

export interface Location { file: string; line?: number; column?: number }

export interface Editor {
  id: EditorId;
  name: string;
  /** Path of the editor's command-line launcher. */
  bin: string;
}

interface EditorDef {
  id: EditorId;
  name: string;
  /** Command names to look for on PATH. */
  commands: string[];
  /** Launchers inside macOS app bundles, relative to an Applications folder. */
  bundled: string[];
  /** Arguments that open `root` (reusing its window) and jump to each location. */
  args(root: string, locs: string[]): string[];
}

// VS Code and Cursor share a CLI: -r reuses the window, -g opens file:line:col.
const vscodeArgs = (root: string, locs: string[]) => ['-r', root, ...locs.flatMap((l) => ['-g', l])];

const EDITORS: EditorDef[] = [
  {
    id: 'zed', name: 'Zed', commands: ['zed', 'zeditor'],
    bundled: ['Zed.app/Contents/MacOS/cli', 'Zed Preview.app/Contents/MacOS/cli'],
    // Zed reuses the window that already has `root` open.
    args: (root, locs) => [root, ...locs],
  },
  {
    id: 'code', name: 'VS Code', commands: ['code'],
    bundled: ['Visual Studio Code.app/Contents/Resources/app/bin/code'],
    args: vscodeArgs,
  },
  {
    id: 'cursor', name: 'Cursor', commands: ['cursor'],
    bundled: ['Cursor.app/Contents/Resources/app/bin/cursor'],
    args: vscodeArgs,
  },
];

export const EDITOR_IDS = EDITORS.map((e) => e.id);

function locate(def: EditorDef): string | null {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    for (const name of def.commands) {
      const p = join(dir, name);
      if (dir && existsSync(p)) return p;
    }
  }
  // App bundles are searched in /Applications and ~/Applications (override with STILETTE_APP_DIRS).
  const appDirs = process.env.STILETTE_APP_DIRS?.split(delimiter) ?? ['/Applications', join(homedir(), 'Applications')];
  for (const apps of appDirs) {
    for (const rel of def.bundled) {
      const p = join(apps, rel);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

/** Every supported editor that is installed, in preference order (Zed, VS Code, Cursor). */
export function installedEditors(): Editor[] {
  return EDITORS.flatMap((d) => {
    const bin = locate(d);
    return bin ? [{ id: d.id, name: d.name, bin }] : [];
  });
}

/**
 * The editor to use: `preferred` (e.g. a --editor flag), else $STILETTE_EDITOR, else the first
 * installed one. Returns null when the chosen editor (or, with no choice, any editor) is missing.
 */
export function findEditor(preferred?: string): Editor | null {
  const want = preferred || process.env.STILETTE_EDITOR;
  if (want) {
    const def = EDITORS.find((d) => d.id === want);
    if (!def) throw new Error(`Unknown editor "${want}". Choose one of: ${EDITOR_IDS.join(', ')}`);
    const bin = locate(def);
    return bin ? { id: def.id, name: def.name, bin } : null;
  }
  return installedEditors()[0] ?? null;
}

export function editorName(id: string): string {
  return EDITORS.find((d) => d.id === id)?.name ?? id;
}

export function locationArg(root: string, loc: Location): string {
  const path = join(root, loc.file);
  if (!loc.line) return path;
  return `${path}:${loc.line}${loc.column ? `:${loc.column}` : ''}`;
}

/** The command line that opens `root` in `editor` and jumps to `locations`. */
export function editorCommand(editor: Editor, root: string, locations: Location[] = []): string[] {
  const def = EDITORS.find((d) => d.id === editor.id)!;
  return [editor.bin, ...def.args(root, locations.map((l) => locationArg(root, l)))];
}

/**
 * Open the worktree in the editor (reusing its window) and jump to the locations.
 * Returns the editor used, or null when none is available, so callers can print paths instead.
 */
export function openInEditor(root: string, locations: Location[] = [], preferred?: string): Editor | null {
  const editor = findEditor(preferred);
  if (!editor) return null;
  const [bin, ...args] = editorCommand(editor, root, locations);
  const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {}); // a broken launcher must not crash the CLI
  child.unref();
  return editor;
}
