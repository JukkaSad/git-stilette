import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { api, FileDiff, Focus, SymbolGraph } from './api';
import DiffView from './DiffView';
import StructureGraph from './StructureGraph';
import type { CodeTarget } from './CodeView';

// Monaco is large: load it the first time the Code tab is opened.
const CodeView = lazy(() => import('./CodeView'));

type Tab = 'structure' | 'diff' | 'code';
type Diff = { label: string; files: FileDiff[] };
type Graph = SymbolGraph & { label: string };

const savedTab = (): Tab => {
  const t = localStorage.getItem('stilette.previewTab');
  return t === 'structure' || t === 'code' ? t : 'diff';
};

/**
 * The right side of the window: the change shown as a diff, or its symbol structure.
 * `view` names what the review worktree shows (repo, base..head, commit); a new value reloads.
 */
export default function Preview({ repo, view, focus }: { repo: string | null; view: string | null; focus: Focus }) {
  const [tab, setTab] = useState<Tab>(savedTab);
  const [diff, setDiff] = useState<Diff | null>(null);
  const [graph, setGraph] = useState<Graph | null>(null);
  const [busy, setBusy] = useState<Record<Tab, boolean>>({ diff: false, structure: false, code: false });
  const [codeTarget, setCodeTarget] = useState<CodeTarget | null>(null);
  const codeSeq = useRef(0);
  // The Code tab stays mounted once opened, so its place and history survive tab switches.
  const [codeOpened, setCodeOpened] = useState(() => savedTab() === 'code');
  useEffect(() => { if (tab === 'code') setCodeOpened(true); }, [tab]);
  const [error, setError] = useState<string | null>(null);

  // Each load is numbered per tab so a slow answer for an older commit cannot replace a newer one.
  const seq = useRef<Record<Tab, number>>({ diff: 0, structure: 0, code: 0 });
  const load = useCallback(async (r: string, which: Tab) => {
    const n = ++seq.current[which];
    const current = () => n === seq.current[which];
    setBusy((b) => ({ ...b, [which]: true }));
    setError(null);
    try {
      if (which === 'structure') { const g = await api.structure(r); if (current()) setGraph(g); }
      else { const d = await api.diff(r); if (current()) setDiff(d); }
    } catch (e) { if (current()) setError(String(e)); } finally { if (current()) setBusy((b) => ({ ...b, [which]: false })); }
  }, []);

  // Another commit is shown: load both tabs at once. The structure takes seconds on a big repo,
  // so it is built while the diff is read, and is ready (and cached) by the time it is opened.
  useEffect(() => {
    setDiff(null);
    setGraph(null);
    setCodeTarget(null);
    if (repo && view) { load(repo, 'diff'); load(repo, 'structure'); }
  }, [repo, view, load]);
  useEffect(() => { localStorage.setItem('stilette.previewTab', tab); }, [tab]);

  /** Read a place in the Code tab. */
  const read = (file: string, line: number) => {
    setCodeTarget({ file, line: Math.max(line, 1), seq: ++codeSeq.current });
    setTab('code');
  };
  /** Open a place in the external editor (Zed, VS Code or Cursor). */
  const openExternal = (file: string, line: number) => repo && api.goto(repo, file, Math.max(line, 1)).catch((e) => setError(String(e)));
  // The Code tab with nothing picked yet starts at the first change.
  useEffect(() => {
    if (tab !== 'code' || codeTarget || !diff) return;
    const first = diff.files.find((f) => !f.binary && f.status !== 'deleted' && f.hunks.length);
    if (first) setCodeTarget({ file: first.file, line: first.hunks[0].newStart, seq: ++codeSeq.current });
  }, [tab, codeTarget, diff]);
  const label = tab === 'structure' ? graph?.label : diff?.label;
  const changedSymbols = graph?.nodes.filter((n) => n.changed).length ?? 0;

  return (
    <section className="pane" aria-label="Change">
      <header className="pane-head">
        <div className="tabs" role="tablist" aria-label="View">
          <button role="tab" aria-selected={tab === 'diff'} onClick={() => setTab('diff')}>Diff</button>
          <button role="tab" aria-selected={tab === 'structure'} onClick={() => setTab('structure')}>Structure</button>
          <button role="tab" aria-selected={tab === 'code'} onClick={() => setTab('code')}>Code</button>
        </div>
        <div className="small muted pane-label" title={label}>{label ?? (view ? 'Loading…' : '')}</div>
        {view && tab !== 'code' && <button className="ghost small-btn" onClick={() => repo && load(repo, tab)} disabled={busy[tab]}>{busy[tab] ? 'Loading…' : 'Refresh'}</button>}
      </header>
      {error && <div className="notice error">{error}</div>}

      {!view && (
        <div className="empty pane-empty">
          <p className="muted">Start a review on the left. The diff and the structure of the commit you pick show here.</p>
        </div>
      )}

      {view && tab === 'diff' && diff && <DiffView files={diff.files} focus={focus} onOpen={read} />}

      {view && tab === 'structure' && !graph && busy.structure && <div className="deps-legend small muted">Reading the code. This can take a few seconds on a large repo.</div>}
      {view && tab === 'structure' && graph && (
        <>
          <div className="deps-legend small muted">
            {changedSymbols} changed symbols in {new Set(graph.nodes.map((n) => n.file)).size} files · tests left out
          </div>
          <StructureGraph graph={graph} onOpen={(n) => read(n.file, n.line)} />
        </>
      )}

      {view && repo && codeOpened && (
        <div className="code-tab" hidden={tab !== 'code'}>
          <Suspense fallback={<div className="deps-legend small muted">Loading the code viewer…</div>}>
            <CodeView repo={repo} view={view} target={codeTarget} files={diff?.files ?? null} onExternal={openExternal} />
          </Suspense>
        </div>
      )}
    </section>
  );
}
