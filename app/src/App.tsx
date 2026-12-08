import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, currentEditor, Editor, Focus, HunkRef, Review, setEditor, Status } from './api';
import Preview from './Preview';

const base = (p: string) => p.split('/').pop() ?? p;
/** What `step` takes for a review index: -1 is the whole range. */
const where = (index: number) => (index < 0 ? 'all' : String(index + 1));

export default function App() {
  const [repo, setRepo] = useState(() => localStorage.getItem('stilette.repo') ?? '');
  const [range, setRange] = useState(() => localStorage.getItem('stilette.range') ?? '');
  const [review, setReview] = useState<Review | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [hunks, setHunks] = useState<HunkRef[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editors, setEditors] = useState<Editor[]>([]);
  const [editorId, setEditorId] = useState(currentEditor());
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('stilette.sideCollapsed') === '1');
  useEffect(() => { localStorage.setItem('stilette.sideCollapsed', collapsed ? '1' : '0'); }, [collapsed]);

  // One git operation at a time: a click during a checkout is ignored, not run alongside it.
  const running = useRef(false);
  const guard = useCallback(async <T,>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
    if (running.current) return;
    running.current = true;
    setBusy(label);
    setError(null);
    try { return await fn(); } catch (e) { setError(String(e)); } finally { running.current = false; setBusy(null); }
  }, []);

  useEffect(() => {
    api.editors().then(({ editors, chosen }) => {
      setEditors(editors);
      // A remembered editor that is no longer installed falls back to the CLI's choice.
      if (!editors.some((e) => e.id === currentEditor())) { setEditor(''); setEditorId(chosen?.id ?? ''); }
    }).catch(() => {});
  }, []);

  const chooseEditor = (id: string) => {
    setEditor(id);
    setEditorId(id);
    if (review) api.status(review.repo).then(setStatus).catch(() => {});
  };

  /** Check out a commit (or the whole range, -1) and list its changes. */
  const show = useCallback(async (r: Review, index: number) => {
    const s = await api.step(r.repo, where(index));
    setHunks(s.hunks);
    setCurrent(s.hunks[0]?.id ?? null);
    setReview({ ...r, index: s.index });
    setStatus(await api.status(r.repo));
  }, []);

  // Resume an existing review for the remembered repo.
  useEffect(() => {
    if (!repo) return;
    api.log(repo).then((r) => guard('Resuming review…', () => show(r, r.index))).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const start = () => guard('Starting review…', async () => {
    localStorage.setItem('stilette.repo', repo);
    localStorage.setItem('stilette.range', range);
    const r = await api.start(repo, range || undefined);
    await show(r, -1);
  });

  const step = (index: number) => review && guard('Checking out…', () => show(review, index));

  /** j / k select a change: the diff scrolls to it and the structure highlights it. */
  const openChange = (h: HunkRef | undefined) => review && h && guard(`Opening in ${status?.editor?.name ?? 'editor'}…`, async () => {
    setCurrent(h.id);
    await api.goto(review.repo, h.file, Math.max(h.newStart, 1));
  });

  const moveChange = (d: number) => {
    const i = hunks.findIndex((h) => h.id === current);
    const h = hunks[Math.min(Math.max(i + d, 0), hunks.length - 1)];
    if (h) setCurrent(h.id);
  };
  // Order: the whole range first, then each commit.
  const moveCommit = (d: number) => {
    if (!review) return;
    const next = review.index + d;
    if (next >= -1 && next < review.commits.length) step(next);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      // Typing in a field, or keys meant for the code viewer, are not review shortcuts.
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName) || t.isContentEditable || t.closest('.monaco-editor') || busy) return;
      if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); moveChange(1); }
      if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); moveChange(-1); }
      if (e.key === 'n' || e.key === 'ArrowRight') { e.preventDefault(); moveCommit(1); }
      if (e.key === 'p' || e.key === 'ArrowLeft') { e.preventDefault(); moveCommit(-1); }
      if (e.key === 'o' || e.key === 'Enter') { e.preventDefault(); openChange(hunks.find((h) => h.id === current)); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // What the diff and structure follow: the commit shown and the change selected.
  const currentHunk = hunks.find((h) => h.id === current);
  // The base is part of it: a new range with the same head and position is still another change.
  const view = review && status ? `${review.repo}@${review.base}..${review.head}:${review.index}` : null;
  const focus: Focus = useMemo(
    () => ({ file: currentHunk?.file ?? null, line: currentHunk?.newStart ?? 0, lines: currentHunk?.newLines ?? 0, hunk: current }),
    [currentHunk?.file, currentHunk?.newStart, currentHunk?.newLines, current],
  );

  if (collapsed) {
    return (
      <div className="shell">
        <aside className="rail" aria-label="Stilette (collapsed)">
          <button className="rail-btn" onClick={() => setCollapsed(false)} title="Show the Stilette panel" aria-label="Show the Stilette panel"><PanelIcon /></button>
          {review && (
            <>
              <button className="rail-btn" onClick={() => moveCommit(-1)} disabled={!!busy || review.index < 0} title="Previous commit (p)" aria-label="Previous commit">‹</button>
              <span className="rail-pos small muted">{review.index < 0 ? 'All' : `${review.index + 1}/${review.commits.length}`}</span>
              <button className="rail-btn" onClick={() => moveCommit(1)} disabled={!!busy || review.index >= review.commits.length - 1} title="Next commit (n)" aria-label="Next commit">›</button>
            </>
          )}
        </aside>
        <Preview repo={review?.repo ?? null} view={view} focus={focus} />
      </div>
    );
  }

  return (
    <div className="shell">
    <aside className="side" aria-label="Stilette">
      <div className="side-bar">
        <span className="eyebrow">Stilette</span>
        <button className="rail-btn" onClick={() => setCollapsed(true)} title="Hide this panel" aria-label="Hide the Stilette panel"><PanelIcon /></button>
      </div>
      <header className="head">
        <form className="repo" onSubmit={(e) => { e.preventDefault(); start(); }}>
          <label>
            <span>Repository</span>
            <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="~/path/to/repo" spellCheck={false} />
          </label>
          <label>
            <span>Range</span>
            <input value={range} onChange={(e) => setRange(e.target.value)} placeholder="current branch vs main/master (default)" spellCheck={false} />
          </label>
          {editors.length > 0 && (
            <label>
              <span>Open in</span>
              <select value={editorId} onChange={(e) => chooseEditor(e.target.value)}>
                {editors.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
              </select>
            </label>
          )}
          <button className="primary" type="submit" disabled={!repo || !!busy}>Start review</button>
        </form>
        {review && (
          <div className="summary">
            <div className="eyebrow">Reviewing</div>
            <h1>{base(review.repo)}</h1>
            <div className="mono muted">{review.range}</div>
            <div className="muted small">{review.commits.length} {review.commits.length === 1 ? 'commit' : 'commits'}</div>
          </div>
        )}
      </header>

      <main className="body">
        {!review && <Empty />}
        {review && (
          <>
            <ol className="commits" aria-label="Commits">
              <li>
                <button className={`commit ${review.index < 0 ? 'on' : ''}`} onClick={() => step(-1)} aria-current={review.index < 0 ? 'true' : undefined}>
                  <span className="dot" />
                  <span className="text"><span className="msg">Whole range</span><span className="small muted">all {review.commits.length} commits as one change</span></span>
                </button>
              </li>
              {review.commits.map((c, i) => (
                <li key={c.sha}>
                  <button className={`commit ${i === review.index ? 'on' : ''}`} onClick={() => step(i)} aria-current={i === review.index ? 'true' : undefined}>
                    <span className="dot" />
                    <span className="text"><span className="msg">{c.subject}</span><span className="small muted"><span className="mono">{c.short}</span> · {c.author}</span></span>
                  </button>
                </li>
              ))}
            </ol>
          </>
        )}
      </main>

      {(error || busy || (status && !status.editor)) && (
        <div className={`notice ${error ? 'error' : ''}`} role="status">
          {error ?? busy ?? 'No editor found: install Zed, VS Code or Cursor (and its command-line launcher). The worktree path is below.'}
        </div>
      )}

      {review && (
        <footer className="foot">
          <button className="ghost" onClick={() => moveCommit(-1)} disabled={!!busy || review.index < 0}>‹ Prev</button>
          <span className="small muted">
            {review.index < 0 ? 'Whole range' : `Commit ${review.index + 1} of ${review.commits.length}`}
          </span>
          <button className="primary" onClick={() => moveCommit(1)} disabled={!!busy || review.index >= review.commits.length - 1}>Next ›</button>
        </footer>
      )}
      {status && <div className="wt mono" title={status.worktree}>worktree · {status.label}</div>}
    </aside>
    <Preview repo={review?.repo ?? null} view={view} focus={focus} />
    </div>
  );
}

const PanelIcon = () => (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></svg>
);

function Empty() {
  return (
    <div className="empty">
      <h2>Review a branch, one commit at a time</h2>
      <p>Pick a repository and a range. Git Stilette checks each commit out in its own worktree. Read the diff and the structure on the right; open a file in your editor (Zed, VS Code or Cursor) when you want to dig in, and it shows the commit as uncommitted edits.</p>
      <p className="small muted">Keys: n / p for the next or previous commit, j / k to move between changes, o or Enter to open the selected change in the editor.</p>
    </div>
  );
}
