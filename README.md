# Git Stilette

Step through a branch commit by commit and review each change: as a GitHub-style diff with a file
tree, and as a graph of the functions, classes and types it changes and how they use each other.

Stilette is not an editor. When you want to dig into a file, it opens **Zed**, **VS Code** or
**Cursor** on Stilette's own git worktree, with HEAD at the parent and the files at the reviewed
commit, so the editor shows the change as ordinary uncommitted edits (gutter markers, Git/Source
Control panel) while go-to-definition works on the real code. Your own checkout is never touched.

## Setup

```sh
npm install
npm run build          # core + CLI
npm test               # vitest, against a generated fixture repo
```

Editor: pass `--editor zed|code|cursor`, or set `STILETTE_EDITOR`; otherwise Stilette uses the
first installed of Zed, VS Code, Cursor (`stilette editors` lists them). It finds each editor's
launcher on PATH or inside its app in /Applications or ~/Applications. Without one, it prints the
paths to open.

## Downloads

Every commit to `main` builds the app for macOS (universal: Apple silicon and Intel, `.dmg`) and
Windows (`.exe` installer) and runs the tests on both: open the commit's **Build** run under
Actions and download the artifact. The app needs **Node.js 20+** and **git** on the machine; it
looks for them on the PATH your login shell sets up, so nvm and Homebrew installs work.

The builds are not signed yet:
- macOS: after copying the app to Applications, run
  `xattr -dr com.apple.quarantine "/Applications/Git Stilette.app"` once (otherwise macOS says
  the app is damaged), then open it.
- Windows: SmartScreen warns about an unknown publisher; choose More info → Run anyway.

To build locally: `npm run bundle && cd app && npx tauri build`.

## CLI

```sh
alias stilette="node $PWD/packages/cli/dist/index.js"
cd ~/code/some-repo
stilette start main..my-branch   # whole range in the review worktree, opens the editor
stilette step                    # next commit (also: prev | first | last | all | <n> | <sha>)
stilette diff                    # the change shown, per file (--json for the app)
stilette structure               # changed symbols and how they use each other
stilette deps                    # changed files: what they import, what uses them
stilette goto src/a.ts:12        # jump the editor to a line in the review worktree
stilette status | log | editors | clean
```

Every command takes `--json`; `--no-open` checks out without opening the editor.

## Desktop app

```sh
npm run app            # builds the CLI, then `tauri dev`
```

One window that calls the CLI: **Stilette | Diff / Structure**.

- **Stilette** (left, collapsible): repository, range and editor, the commits of the range (plus
  "Whole range"). Keys: n / p next or previous commit, j / k move between changes (the diff
  scrolls to the change), o or Enter open the selected change in
  the editor. The app never opens the editor by itself; o, or Open in the diff, does.
- **Diff**: the change per file, GitHub style (unified, 3 lines of context, red/green lines).
  A file tree on its left (filter box, folder chains joined, resizable, collapsible) jumps to a
  file and marks the one in view. The diff scrolls to the selected change and marks its lines.
  Lock files and very large files start folded. Click a line number, or a file's View code
  button, to read it in the Code tab.
- **Structure**: a graph of the changed functions, classes, methods, types and variables, boxed by
  file, with arrows from user to used. Only files the change touches appear; unchanged symbols in
  them that changed code uses or is used by are dashed. Test code is left out. A legend sits in the
  corner. Click (or hover) a symbol to light it and what it uses or is used by, fading the rest;
  double-click or Open reads it in the Code tab. Drag to pan, pinch or ⌘-scroll to zoom.
- **Code**: a read-only code viewer (Monaco) on the review worktree, with the change marked
  (green lines added, a red mark where lines were deleted). ⌘-click or F12 goes to a definition,
  ⇧F12 peeks at every use, hovering shows a symbol's type; Back / Forward (⌥← / ⌥→) retrace.
  These come from `stilette serve`, a process the app keeps running per repository that holds
  the TypeScript project in memory: the first lookup after a commit change takes a couple of
  seconds, later ones milliseconds. Uses are searched in files that contain the name
  (`git grep`), tests included. Library code is not loaded, so library types show as `any`.
  Open in editor hands the place to Zed, VS Code or Cursor for real editing.

The app finds Node through `STILETTE_NODE`, captured when you run `npm run app`.

## Layout

- `packages/core`: git + worktree stepping (`worktree.ts`), diff parsing (`diff.ts`), ts-morph
  helpers (`graph.ts`), symbol graph (`symbols.ts`), file import graph (`deps.ts`), review state
  (`review.ts`), editor launchers (`editor.ts`).
- `packages/cli`: the `stilette` command.
- `app`: Tauri 2 + React shell over the CLI.

State and worktrees live in `~/Library/Application Support/GitStilette` (override with `STILETTE_HOME`).

## Limits

- The structure graph understands TypeScript/JavaScript only and leaves out test code
  (`*.test.*`, `*.spec.*`, `*.itest.*`, `__tests__/`, `test/`, `tests/`, `e2e/`, …).
- It takes several seconds on a large repo (ts-morph loads the changed files and what they
  import). Callers are capped at 25 per symbol and 60 unchanged symbols in all.
- `stilette deps` resolves imports with TypeScript's rules and the nearest tsconfig/jsconfig.
  "Used by" is found by searching for import paths ending in the file's name, so re-exports
  through barrels count only for the barrel itself.
