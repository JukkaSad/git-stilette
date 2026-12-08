import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { FileDiff, Focus } from './api';
import FileTree, { buildTree, treeOrder } from './FileTree';

const STATUS_MARK: Record<FileDiff['status'], string> = { added: 'A', deleted: 'D', modified: 'M', renamed: 'R' };
const LOCKFILE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|composer\.lock|Gemfile\.lock)$/;
const BIG = 400;
const TREE_DEFAULT = 230;
const TREE_MIN = 140;

/** Large, generated and binary files start folded, like on GitHub. */
const foldedByDefault = (f: FileDiff) => f.binary || LOCKFILE.test(f.file) || f.additions + f.deletions > BIG;

interface Row { kind: 'add' | 'del' | 'ctx'; old: number | null; new: number | null; text: string; focus: boolean }

function rows(h: FileDiff['hunks'][number], focus: Focus | null): Row[] {
  let o = h.oldStart;
  let n = h.newStart;
  const span = focus ? Math.max(focus.lines, 1) : 0;
  const hit = (line: number) => !!focus && line >= focus.line && line < focus.line + span;
  return h.lines.map((l) => {
    const text = l.slice(1);
    if (l.startsWith('+')) return { kind: 'add', old: null, new: n, text, focus: hit(n++) };
    // A deleted line sits just after the new line its stop starts at (git's numbering for a pure deletion).
    if (l.startsWith('-')) return { kind: 'del', old: o++, new: null, text, focus: !!focus && (focus.lines === 0 ? n - 1 === focus.line || n === focus.line : hit(n)) };
    o++;
    return { kind: 'ctx', old: o - 1, new: n++, text, focus: false };
  });
}

/** The change as a unified diff per file, GitHub style. Follows the selected stop; opens the editor only on request. */
export default function DiffView({ files, focus, onOpen }: {
  files: FileDiff[]; focus: Focus; onOpen(file: string, line: number): void;
}) {
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const root = useRef<HTMLDivElement>(null);
  const isFolded = (f: FileDiff) => folded[f.file] ?? foldedByDefault(f);
  const tree = useMemo(() => buildTree(files), [files]);
  const ordered = useMemo(() => treeOrder(tree), [tree]);
  const [showTree, setShowTree] = useState(() => localStorage.getItem('stilette.fileTree') !== 'off');
  const [active, setActive] = useState<string | null>(null);
  useEffect(() => { localStorage.setItem('stilette.fileTree', showTree ? 'on' : 'off'); }, [showTree]);
  const [treeWidth, setTreeWidth] = useState(() => Number(localStorage.getItem('stilette.fileTreeWidth')) || TREE_DEFAULT);
  useEffect(() => { localStorage.setItem('stilette.fileTreeWidth', String(treeWidth)); }, [treeWidth]);
  const layout = useRef<HTMLDivElement>(null);
  const clampWidth = (w: number) => {
    const max = Math.max(TREE_MIN, (layout.current?.clientWidth ?? 800) - 240);
    return Math.round(Math.min(Math.max(w, TREE_MIN), max));
  };
  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const left = layout.current!.getBoundingClientRect().left;
    const move = (ev: PointerEvent) => setTreeWidth(clampWidth(ev.clientX - left));
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing');
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    document.body.classList.add('resizing');
  };
  const resizeKey = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === 'ArrowLeft') { e.preventDefault(); setTreeWidth((w) => clampWidth(w - step)); }
    if (e.key === 'ArrowRight') { e.preventDefault(); setTreeWidth((w) => clampWidth(w + step)); }
  };

  // The tree marks the file at the top of the diff as you scroll.
  const onScroll = () => {
    const el = root.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top + 8;
    let current: string | null = null;
    for (const sec of el.querySelectorAll<HTMLElement>('.dfile')) {
      if (sec.getBoundingClientRect().top <= top) current = sec.dataset.file ?? null; else break;
    }
    setActive(current ?? ordered[0]?.file ?? null);
  };
  useEffect(onScroll, [ordered]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (file: string) => {
    setFolded((s) => ({ ...s, [file]: false }));
    requestAnimationFrame(() => {
      root.current?.querySelector(`[data-file="${CSS.escape(file)}"]`)?.scrollIntoView({ block: 'start' });
      setActive(file);
    });
  };

  // Unfold the selected stop's file and bring the stop into view.
  useEffect(() => {
    if (!focus.file) return;
    setFolded((s) => (s[focus.file!] === false ? s : { ...s, [focus.file!]: false }));
    requestAnimationFrame(() => {
      const el = root.current?.querySelector('.drow.focus') ?? root.current?.querySelector(`[data-file="${CSS.escape(focus.file!)}"]`);
      el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  }, [focus.file, focus.line, focus.lines]);

  const added = files.reduce((a, f) => a + f.additions, 0);
  const deleted = files.reduce((a, f) => a + f.deletions, 0);

  if (files.length === 0) return <div className="empty"><p>No changes here.</p></div>;

  return (
    <div className="diff-layout" ref={layout}>
      {showTree && <FileTree tree={tree} active={active} onPick={pick} width={treeWidth} onCollapse={() => setShowTree(false)} />}
      {showTree && (
        <div className="splitter" role="separator" aria-orientation="vertical" aria-label="Resize file tree"
          aria-valuenow={treeWidth} aria-valuemin={TREE_MIN} tabIndex={0} title="Drag to resize · double-click to reset"
          onPointerDown={startResize} onKeyDown={resizeKey} onDoubleClick={() => setTreeWidth(TREE_DEFAULT)} />
      )}
    <div className="diff" ref={root} onScroll={onScroll}>
      <div className="diff-sum small muted">
        {!showTree && (
          <button className="tree-toggle" onClick={() => setShowTree(true)} title="Show file list" aria-label="Show file list">
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></svg>
          </button>
        )}
        <span>{files.length} {files.length === 1 ? 'file' : 'files'} changed · <span className="plus">+{added}</span> <span className="minus">−{deleted}</span>
        <span className="diff-hint"> · click a line number to open it in the editor</span></span>
      </div>
      {ordered.map((f) => {
        const mine = focus.file === f.file;
        const first = f.hunks[0]?.newStart || 1;
        return (
          <section key={f.file} className={`dfile ${mine ? 'mine' : ''}`} data-file={f.file}>
            <header className="dfile-head">
              <button className="twisty" aria-expanded={!isFolded(f)} aria-label={isFolded(f) ? 'Show diff' : 'Hide diff'}
                onClick={() => setFolded((s) => ({ ...s, [f.file]: !isFolded(f) }))}>{isFolded(f) ? '▸' : '▾'}</button>
              <span className={`mono mark ${f.status}`}>{STATUS_MARK[f.status]}</span>
              <span className="mono dpath" title={f.file}>
                {f.status === 'renamed' && f.oldFile !== f.file ? <><span className="muted">{f.oldFile} → </span>{f.file}</> : f.file}
              </span>
              <span className="mono counts"><span className="plus">+{f.additions}</span> <span className="minus">−{f.deletions}</span></span>
              {f.status !== 'deleted' && (
                <button className="ghost small-btn" onClick={() => onOpen(f.file, first)} title="Read this file in the Code tab">View code</button>
              )}
            </header>
            {!isFolded(f) && (
              f.binary ? <div className="dnote small muted">Binary file</div>
                : f.hunks.length === 0 ? <div className="dnote small muted">{f.status === 'renamed' ? 'Renamed without changes' : 'No line changes'}</div>
                : (
                  <div className="dbody">
                    <table className="dtable">
                      <tbody>
                        {f.hunks.map((h, i) => (
                          <Fragment key={i}>
                            <tr className="dhunk"><td colSpan={3} className="mono">@@ -{h.oldStart},{h.oldLines} +{h.newStart},{h.newLines} @@</td></tr>
                            {rows(h, mine ? focus : null).map((r, k) => (
                              <tr key={k} className={`drow ${r.kind} ${r.focus ? 'focus' : ''}`}>
                                <td className="num">{r.old ?? ''}</td>
                                <td className="num">
                                  {r.new != null && f.status !== 'deleted'
                                    ? <button onClick={() => onOpen(f.file, r.new!)} title={`Read at line ${r.new} in the Code tab`}>{r.new}</button>
                                    : ''}
                                </td>
                                <td className="code mono"><span className="sign">{r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' '}</span>{r.text}</td>
                              </tr>
                            ))}
                          </Fragment>
                        ))}
                      </tbody>
                    </table>
                    {f.omitted > 0 && <div className="dnote small muted">{f.omitted} more lines not shown. Open the file to see all of it.</div>}
                  </div>
                )
            )}
          </section>
        );
      })}
    </div>
    </div>
  );
}
