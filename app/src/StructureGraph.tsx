import { useEffect, useMemo, useRef, useState } from 'react';
import { clip, Layout, layout, shortPath } from './graphLayout';
import { SymbolGraph, SymbolNode } from './api';

const MIN_READABLE = 0.6;

/**
 * Changed symbols are solid boxes, unchanged ones they touch are dashed, files are the sand
 * groups. Click a symbol to select it: it and what it uses or is used by stay, the rest fades.
 * Double-click (or Open) takes it to the editor.
 */
export default function StructureGraph({ graph, onOpen }: { graph: SymbolGraph; onOpen(n: SymbolNode): void }) {
  const [lay, setLay] = useState<Layout | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const dragged = useRef(false);

  useEffect(() => {
    let live = true;
    setError(null);
    layout(graph).then((l) => { if (live) { setLay(l); fit(l, true); } }).catch((e) => live && setError(String(e)));
    return () => { live = false; };
  }, [graph]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Whole graph in view; with `readable`, never so small that names can't be read: then centre on the changes. */
  const fit = (l = lay, readable = false) => {
    const el = svg.current;
    if (!l || !el) return;
    const { width, height } = el.getBoundingClientRect();
    const all = Math.min(1, width / Math.max(l.width, 1), height / Math.max(l.height, 1));
    if (!readable || all >= MIN_READABLE) {
      setView({ k: all, x: (width - l.width * all) / 2, y: Math.max((height - l.height * all) / 2, 0) });
      return;
    }
    const k = MIN_READABLE;
    const changed = l.nodes.filter((p) => p.node.changed);
    const cx = changed.reduce((a, p) => a + p.x + p.w / 2, 0) / Math.max(changed.length, 1);
    const cy = Math.min(...changed.map((p) => p.y));
    setView({ k, x: width / 2 - cx * k, y: 48 - cy * k });
  };

  // The selected symbol (click), else the one under the pointer: it and its direct neighbours stay lit.
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  useEffect(() => { setSelected(null); setHovered(null); }, [graph]);
  const focusId = selected ?? hovered;
  const hot = useMemo(() => {
    const uses = new Set<string>();
    const usedBy = new Set<string>();
    for (const e of graph.edges) {
      if (e.from === focusId) uses.add(e.to);
      if (e.to === focusId) usedBy.add(e.from);
    }
    return { uses, usedBy, near: new Set([...(focusId ? [focusId] : []), ...uses, ...usedBy]) };
  }, [graph, focusId]);
  const focusing = !!focusId;
  const sel = graph.nodes.find((n) => n.id === selected);
  const selHot = useMemo(() => {
    let uses = 0, usedBy = 0;
    for (const e of graph.edges) { if (e.from === selected) uses++; if (e.to === selected) usedBy++; }
    return { uses, usedBy };
  }, [graph, selected]);

  const onWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      // Pinch / cmd+wheel: zoom around the pointer.
      const rect = svg.current!.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      setView((v) => {
        const k = Math.min(2.5, Math.max(0.15, v.k * Math.exp(-e.deltaY * 0.01)));
        return { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k };
      });
    } else {
      setView((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }));
    }
  };

  if (error) return <div className="notice error">{error}</div>;
  if (graph.nodes.length === 0) return <div className="empty"><p>No TypeScript or JavaScript symbols changed here.</p></div>;

  return (
    <div className="graph-wrap">
      <div className="graph-tools">
        <button className="ghost small-btn" onClick={() => fit()}>Fit all</button>
        {sel ? (
          <span className="graph-sel small">
            <strong className="mono">{sel.name}</strong>
            <span className="muted"> uses {selHot.uses} · used by {selHot.usedBy}</span>
            <button className="ghost small-btn" onClick={() => onOpen(sel)}>Open</button>
            <button className="ghost small-btn" onClick={() => setSelected(null)}>Clear</button>
          </span>
        ) : (
          <span className="small muted">Click a symbol to see what it uses and what uses it · double-click to open · pinch or ⌘-scroll to zoom, drag to pan</span>
        )}
      </div>
      <div className="graph-key small muted" aria-label="Legend">
        <span><i className="key-box changed" />changed symbol</span>
        <span><i className="key-box neighbour" />unchanged, but uses or is used by a change</span>
        <span><i className="key-box file" />file</span>
        <span><i className="key-arrow" />uses</span>
      </div>
      <svg
        ref={svg}
        className="graph"
        role="img"
        aria-label="Structure of the change: changed symbols and how they use each other"
        onWheel={onWheel}
        onMouseDown={(e) => { drag.current = { x: e.clientX - view.x, y: e.clientY - view.y, moved: false }; dragged.current = false; }}
        onMouseMove={(e) => {
          const d = drag.current;
          if (!d) return;
          const x = e.clientX - d.x;
          const y = e.clientY - d.y;
          if (!d.moved && Math.hypot(x - view.x, y - view.y) < 4) return;
          d.moved = dragged.current = true;
          setView((v) => ({ ...v, x, y }));
        }}
        onMouseUp={() => { drag.current = null; }}
        onClick={(e) => { if (e.target === svg.current && !dragged.current) setSelected(null); }}
        onMouseLeave={() => { drag.current = null; }}
      >
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill="#8C8982" />
          </marker>
          <marker id="arrow-hot" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill="#2E2E2D" />
          </marker>
        </defs>
        {lay && (
          <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
            {lay.files.map((f) => (
              <g key={f.id} className={`gfile ${f.changed ? 'changed' : ''}`}>
                <rect x={f.x} y={f.y} width={f.w} height={f.h} rx={12} />
                <text x={f.x + 10} y={f.y + 19}><title>{f.file}</title>{clip(shortPath(f.file), Math.floor((f.w - 20) / 6.6))}</text>
              </g>
            ))}
            {lay.routes.map((r, i) => {
              const isHot = focusing && (r.from === focusId || r.to === focusId);
              const faded = focusing && !isHot;
              return (
                <polyline key={i} className={`gedge ${isHot ? 'hot' : ''} ${faded ? 'faded' : ''}`}
                  points={r.points.map((p) => `${p.x},${p.y}`).join(' ')} markerEnd={`url(#${isHot ? 'arrow-hot' : 'arrow'})`} />
              );
            })}
            {lay.nodes.map((p) => {
              const n = p.node;
              const cls = [
                'gnode', n.changed ? 'changed' : 'neighbour',
                n.id === selected ? 'current' : '', n.id === focusId ? 'hot' : '',
                focusing && !hot.near.has(n.id) ? 'faded' : '',
              ].join(' ');
              return (
                <g key={p.id} className={cls} role="button" tabIndex={0} aria-pressed={n.id === selected}
                  onClick={() => { if (!dragged.current) setSelected((s) => (s === n.id ? null : n.id)); }}
                  onDoubleClick={() => onOpen(n)}
                  onMouseEnter={() => setHovered(n.id)} onMouseLeave={() => setHovered(null)}
                  onKeyDown={(e) => { if (e.key === 'Enter') onOpen(n); if (e.key === ' ') { e.preventDefault(); setSelected((s) => (s === n.id ? null : n.id)); } }}>
                  <title>{`${n.kind} ${n.name}\n${n.file}:${n.line}${n.changed ? '' : '\n(unchanged)'}\nClick to select, double-click to open`}</title>
                  <rect x={p.x} y={p.y} width={p.w} height={p.h} rx={8} />
                  <text className="gname" x={p.x + 12} y={p.y + 19}>{clip(n.name, 34)}</text>
                  <text className="gkind" x={p.x + 12} y={p.y + 34}>{n.changed ? n.kind : `${n.kind} · unchanged`}</text>
                </g>
              );
            })}
          </g>
        )}
      </svg>
    </div>
  );
}
