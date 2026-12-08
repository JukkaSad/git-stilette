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
  /** Launchers of the Windows per-user install, relative to %LOCALAPPDATA%\\Programs. */
  windows: string[];
  /** Arguments that open `root` (reusing its window) and jump to each location. */
  args(root: string, locs: string[]): string[];
}

// VS Code and Cursor share a CLI: -r reuses the window, -g opens file:line:col.
const vscodeArgs = (root: string, locs: string[]) => ['-r', root, ...locs.flatMap((l) => ['-g', l])];

const EDITORS: EditorDef[] = [
  {
    id: 'zed', name: 'Zed', commands: ['zed', 'zeditor'],
    bundled: ['Zed.app/Contents/MacOS/cli', 'Zed Preview.app/Contents/MacOS/cli'],
    windows: ['Zed/bin/zed.exe'],
    // Zed reuses the window that already has `root` open.
    args: (root, locs) => [root, ...locs],
  },
  {
    id: 'code', name: 'VS Code', commands: ['code'],
    bundled: ['Visual Studio Code.app/Contents/Resources/app/bin/code'],
    windows: ['Microsoft VS Code/bin/code.cmd'],
    args: vscodeArgs,
  },
  {
    id: 'cursor', name: 'Cursor', commands: ['cursor'],
    bundled: ['Cursor.app/Contents/Resources/app/bin/cursor'],
    windows: ['cursor/resources/app/bin/cursor.cmd'],
    args: vscodeArgs,
  },
];

export const EDITOR_IDS = EDITORS.map((e) => e.id);

const WINDOWS = process.platform === 'win32';
/** On Windows a command is found with one of PATHEXT's extensions (code.cmd, zed.exe). */
const EXTENSIONS = WINDOWS ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];

function locate(def: EditorDef): string | null {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    for (const name of def.commands) {
      for (const ext of EXTENSIONS) {
        const p = join(dir, name + ext.toLowerCase());
        if (dir && existsSync(p)) return p;
      }
    }
  }
  // Installs outside PATH: app bundles in /Applications and ~/Applications on macOS, the per-user
  // install in %LOCALAPPDATA%\\Programs on Windows. STILETTE_APP_DIRS replaces those folders.
  const defaults = WINDOWS
    ? (process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Programs')] : [])
    : ['/Applications', join(homedir(), 'Applications')];
  const appDirs = process.env.STILETTE_APP_DIRS?.split(delimiter) ?? defaults;
  for (const apps of appDirs) {
    for (const rel of WINDOWS ? def.windows : def.bundled) {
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
 * The cmd.exe command line that runs a .cmd/.bat launcher with `parts` (launcher first).
 * Inside double quotes cmd.exe still expands %VAR%, and a `"` in an argument ends the quoting,
 * after which & | < > run commands. Arguments include file names from the reviewed branch, so
 * any part containing those (or a control character) is refused instead of escaped.
 */
export class UnsafeEditorArgument extends Error {}

export function cmdCommandLine(parts: string[]): string {
  const bad = parts.find((p) => /["%\x00-\x1f]/.test(p));
  if (bad !== undefined) throw new UnsafeEditorArgument(`Not opening the editor: cmd.exe cannot be given ${JSON.stringify(bad)} safely`);
  return `"${parts.map((p) => `"${p}"`).join(' ')}"`;
}

/**
 * Open the worktree in the editor (reusing its window) and jump to the locations.
 * Returns the editor used, or null when none is available, so callers can print paths instead.
 * Throws UnsafeEditorArgument when a path cannot be passed to the launcher safely.
 */
export function openInEditor(root: string, locations: Location[] = [], preferred?: string): Editor | null {
  const editor = findEditor(preferred);
  if (!editor) return null;
  const [bin, ...args] = editorCommand(editor, root, locations);
  // Windows starts .cmd launchers (VS Code, Cursor) only through cmd.exe. /d skips AutoRun,
  // /v:off keeps ! literal, /s /c runs the quoted line as is.
  const child = WINDOWS && /\.(cmd|bat)$/i.test(bin)
    ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/v:off', '/s', '/c', cmdCommandLine([bin, ...args])], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true, windowsHide: true })
    : spawn(bin, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {}); // a broken launcher must not crash the CLI
  child.unref();
  return editor;
}
