import { useEffect, useRef, useState } from 'react';
import { codeApi, FileDiff } from './api';
import { monaco } from './monaco';

/** What to show: a file and a line. `seq` makes asking for the same place again move there again. */
export interface CodeTarget { file: string; line: number; col?: number; seq: number }

type Place = { file: string; line: number; col: number };

const uriOf = (file: string) => monaco.Uri.from({ scheme: 'file', path: `/${file}` });
const fileOf = (uri: monaco.Uri) => uri.path.replace(/^\//, '');

/**
 * What the providers and the editor opener (registered once, for every viewer) talk to: the
 * repository and viewer that are on screen.
 */
const ctx: {
  repo: string | null;
  ensure(file: string): Promise<monaco.editor.ITextModel>;
  navigate(file: string, line: number, col: number): void;
} = { repo: null, ensure: () => Promise.reject(new Error('No code viewer')), navigate: () => {} };

let registered = false;
function registerProviders() {
  if (registered) return;
  registered = true;
  const langs = ['typescript', 'javascript'];
  const where = (model: monaco.editor.ITextModel, p: monaco.Position) => [ctx.repo!, fileOf(model.uri), p.lineNumber, p.column] as const;
  const toLocation = async (l: { file: string; line: number; col: number; endLine: number; endCol: number }) => {
    // Peek and go-to need the target's text as a model.
    await ctx.ensure(l.file);
    return { uri: uriOf(l.file), range: new monaco.Range(l.line, l.col, l.endLine, l.endCol) };
  };
  for (const lang of langs) {
    monaco.languages.registerDefinitionProvider(lang, {
      provideDefinition: async (model, p) => (ctx.repo ? Promise.all((await codeApi.definition(...where(model, p))).map(toLocation)) : []),
    });
    monaco.languages.registerReferenceProvider(lang, {
      provideReferences: async (model, p) => (ctx.repo ? Promise.all((await codeApi.references(...where(model, p))).map(toLocation)) : []),
    });
    monaco.languages.registerHoverProvider(lang, {
      provideHover: async (model, p) => {
        if (!ctx.repo) return null;
        const info = await codeApi.hover(...where(model, p));
        if (!info) return null;
        const contents = [{ value: `\`\`\`typescript\n${info.text}\n\`\`\`` }];
        if (info.doc) contents.push({ value: info.doc });
        return { contents };
      },
    });
  }
  // Go to definition in another file: show it in the viewer, with history.
  monaco.editor.registerEditorOpener({
    openCodeEditor(_source, resource, selection) {
      const pos = selection && 'startLineNumber' in selection
        ? { line: selection.startLineNumber, col: selection.startColumn }
        : { line: selection?.lineNumber ?? 1, col: selection?.column ?? 1 };
      ctx.navigate(fileOf(resource), pos.line, pos.col);
      return true;
    },
  });
}

/** Added lines (green), and where lines were deleted (red mark), from the file's diff. */
function changeDecorations(fd: FileDiff | undefined): monaco.editor.IModelDeltaDecoration[] {
  if (!fd) return [];
  const out: monaco.editor.IModelDeltaDecoration[] = [];
  for (const h of fd.hunks) {
    let n = h.newStart;
    let deletedAt: number | null = null;
    for (const l of h.lines) {
      if (l.startsWith('+')) {
        out.push({ range: new monaco.Range(n, 1, n, 1), options: { isWholeLine: true, className: 'cv-added', linesDecorationsClassName: 'cv-added-bar', overviewRuler: { color: '#3D9A6A', position: monaco.editor.OverviewRulerLane.Left } } });
        n++;
      } else if (l.startsWith('-')) {
        deletedAt ??= n;
      } else if (l.startsWith(' ')) {
        if (deletedAt !== null) out.push(deleted(deletedAt));
        deletedAt = null;
        n++;
      }
    }
    if (deletedAt !== null) out.push(deleted(deletedAt));
  }
  return out;
}
const deleted = (line: number): monaco.editor.IModelDeltaDecoration => ({
  range: new monaco.Range(Math.max(line - 1, 1), 1, Math.max(line - 1, 1), 1),
  options: { linesDecorationsClassName: 'cv-deleted-mark', overviewRuler: { color: '#C2412D', position: monaco.editor.OverviewRulerLane.Left } },
});

/**
 * The code viewer: the review worktree's files, read-only, with the change marked. ⌘-click or
 * F12 goes to a definition, ⇧F12 lists the uses, hovering shows types; Back / Forward retrace.
 */
export default function CodeView({ repo, view, target, files, onExternal }: {
  repo: string; view: string; target: CodeTarget | null; files: FileDiff[] | null; onExternal(file: string, line: number): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const models = useRef(new Map<string, Promise<monaco.editor.ITextModel>>());
  const decorations = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const history = useRef<{ back: Place[]; forward: Place[] }>({ back: [], forward: [] });
  const filesRef = useRef(files);
  filesRef.current = files;
  const [here, setHere] = useState<Place | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, redraw] = useState(0);

  const ensure = (file: string) => {
    let m = models.current.get(file);
    if (!m) {
      m = codeApi.file(repo, file).then(({ text }) => monaco.editor.getModel(uriOf(file)) ?? monaco.editor.createModel(text, undefined, uriOf(file)));
      m.catch(() => models.current.delete(file));
      models.current.set(file, m);
    }
    return m;
  };

  /** Show a place. `record`: remember where we were, for Back. */
  const show = async (file: string, line: number, col = 1, record = true) => {
    const ed = editor.current;
    if (!ed) return;
    setError(null);
    let model: monaco.editor.ITextModel;
    try { model = await ensure(file); } catch (e) { setError(String(e)); return; }
    const cur = ed.getModel();
    if (record && cur) {
      const p = ed.getPosition();
      history.current.back.push({ file: fileOf(cur.uri), line: p?.lineNumber ?? 1, col: p?.column ?? 1 });
      history.current.forward = [];
    }
    if (cur !== model) {
      ed.setModel(model);
      decorations.current?.clear();
      decorations.current = ed.createDecorationsCollection(changeDecorations(filesRef.current?.find((f) => f.file === file)));
    }
    ed.setPosition({ lineNumber: line, column: col });
    ed.revealLineInCenterIfOutsideViewport(line);
    ed.focus();
    setHere({ file, line, col });
    redraw((n) => n + 1);
  };

  const go = (dir: 'back' | 'forward') => {
    const ed = editor.current;
    const h = history.current;
    const to = h[dir].pop();
    const cur = ed?.getModel();
    if (!to || !ed || !cur) return;
    const p = ed.getPosition();
    h[dir === 'back' ? 'forward' : 'back'].push({ file: fileOf(cur.uri), line: p?.lineNumber ?? 1, col: p?.column ?? 1 });
    show(to.file, to.line, to.col, false);
  };

  // The editor, once.
  useEffect(() => {
    registerProviders();
    const ed = monaco.editor.create(host.current!, {
      readOnly: true,
      domReadOnly: true,
      theme: 'stilette',
      fontFamily: '"JetBrains Mono", ui-monospace, monospace',
      fontSize: 12.5,
      lineHeight: 20,
      minimap: { enabled: false },
      automaticLayout: true,
      scrollBeyondLastLine: false,
      stickyScroll: { enabled: true },
      renderValidationDecorations: 'off',
      definitionLinkOpensInPeek: false,
      model: null,
    });
    editor.current = ed;
    ed.onDidChangeCursorPosition((e) => setHere((h) => (h ? { ...h, line: e.position.lineNumber, col: e.position.column } : h)));
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.LeftArrow, () => go('back'));
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.RightArrow, () => go('forward'));
    return () => { ed.dispose(); editor.current = null; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // The viewer on screen answers the providers.
  useEffect(() => {
    ctx.repo = repo;
    ctx.ensure = ensure;
    ctx.navigate = (file, line, col) => { show(file, line, col); };
  });

  // Another commit: the files on disk changed, so drop every loaded file and the history.
  useEffect(() => {
    const old = models.current;
    models.current = new Map();
    history.current = { back: [], forward: [] };
    editor.current?.setModel(null);
    setHere(null);
    for (const m of old.values()) m.then((x) => x.dispose(), () => {});
  }, [view]);

  useEffect(() => {
    if (!target) return;
    show(target.file, target.line, target.col ?? 1).then(() => {
      // Warm the language service in the background: the first lookup parses the project.
      codeApi.hover(repo, target.file, 1, 1).catch(() => {});
    });
  }, [target?.seq, view]); // eslint-disable-line react-hooks/exhaustive-deps

  const { back, forward } = history.current;
  return (
    <div className="code-view">
      <div className="code-bar">
        <button className="ghost small-btn" onClick={() => go('back')} disabled={back.length === 0} title="Back (⌥←)" aria-label="Back">‹</button>
        <button className="ghost small-btn" onClick={() => go('forward')} disabled={forward.length === 0} title="Forward (⌥→)" aria-label="Forward">›</button>
        <span className="mono small code-path" title={here?.file}>{here ? `${here.file}:${here.line}` : ''}</span>
        <span className="small muted code-hint">⌘-click or F12: definition · ⇧F12: uses · hover: type</span>
        {here && <button className="ghost small-btn" onClick={() => onExternal(here.file, here.line)}>Open in editor</button>}
      </div>
      {error && <div className="notice error">{error}</div>}
      {!target && !here && <div className="empty pane-empty"><p className="muted">Pick a file in the diff or a symbol in the structure to read it here.</p></div>}
      <div ref={host} className="code-host" />
    </div>
  );
}
