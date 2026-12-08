import { useMemo, useState } from 'react';
import { FileDiff } from './api';

interface Dir { kind: 'dir'; name: string; path: string; children: TreeNode[] }
interface Leaf { kind: 'file'; name: string; file: FileDiff }
type TreeNode = Dir | Leaf;

/** Folders and files of the change; a folder holding only one folder is shown as one row ("app/src/v3"), like GitHub. */
export function buildTree(files: FileDiff[]): TreeNode[] {
  const root: Dir = { kind: 'dir', name: '', path: '', children: [] };
  for (const f of files) {
    const parts = f.file.split('/');
    let dir = root;
    parts.slice(0, -1).forEach((part, i) => {
      const path = parts.slice(0, i + 1).join('/');
      let next = dir.children.find((c): c is Dir => c.kind === 'dir' && c.path === path);
      if (!next) { next = { kind: 'dir', name: part, path, children: [] }; dir.children.push(next); }
      dir = next;
    });
    dir.children.push({ kind: 'file', name: parts[parts.length - 1], file: f });
  }
  const compress = (n: TreeNode): TreeNode => {
    if (n.kind === 'file') return n;
    let d = n;
    while (d.children.length === 1 && d.children[0].kind === 'dir') {
      const only = d.children[0];
      d = { ...only, name: `${d.name}/${only.name}` };
    }
    return { ...d, children: sorted(d.children.map(compress)) };
  };
  // The top level itself is not a folder row: compress below it only.
  return sorted(root.children.map(compress));
}

const sorted = (nodes: TreeNode[]) =>
  nodes.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));

/** The order files appear in the tree: the diff lists them the same way. */
export function treeOrder(nodes: TreeNode[]): FileDiff[] {
  return nodes.flatMap((n) => (n.kind === 'file' ? [n.file] : treeOrder(n.children)));
}

function prune(nodes: TreeNode[], q: string): TreeNode[] {
  if (!q) return nodes;
  return nodes.flatMap((n): TreeNode[] => {
    if (n.kind === 'file') return n.file.file.toLowerCase().includes(q) ? [n] : [];
    const children = prune(n.children, q);
    return children.length ? [{ ...n, children }] : [];
  });
}

const STATUS_TITLE: Record<FileDiff['status'], string> = { added: 'Added', deleted: 'Deleted', modified: 'Modified', renamed: 'Renamed' };

export default function FileTree({ tree, active, onPick, width, onCollapse }: {
  tree: TreeNode[]; active: string | null; onPick(file: string): void; width: number; onCollapse(): void;
}) {
  const [query, setQuery] = useState('');
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const shown = useMemo(() => prune(tree, query.trim().toLowerCase()), [tree, query]);

  const render = (nodes: TreeNode[], depth: number): React.ReactNode => nodes.map((n) => {
    const pad = { paddingLeft: 8 + depth * 14 };
    if (n.kind === 'dir') {
      const open = !closed[n.path] || !!query;
      return (
        <li key={n.path}>
          <button className="tree-row dir" style={pad} aria-expanded={open} onClick={() => setClosed((c) => ({ ...c, [n.path]: open }))}>
            <span className="tw" aria-hidden="true">{open ? '▾' : '▸'}</span>
            <FolderIcon />
            <span className="tname">{n.name}</span>
          </button>
          {open && <ul>{render(n.children, depth + 1)}</ul>}
        </li>
      );
    }
    const f = n.file;
    return (
      <li key={f.file}>
        <button className={`tree-row file ${f.file === active ? 'on' : ''}`} style={pad} onClick={() => onPick(f.file)} title={f.file}
          aria-current={f.file === active ? 'true' : undefined}>
          <span className="tw" />
          <FileIcon />
          <span className={`tname ${f.status === 'deleted' ? 'gone' : ''}`}>{n.name}</span>
          <span className={`tstat ${f.status}`} title={STATUS_TITLE[f.status]} aria-label={STATUS_TITLE[f.status]} />
        </button>
      </li>
    );
  });

  return (
    <nav className="tree" aria-label="Changed files" style={{ width }}>
      <div className="tree-top">
      <label className="tree-filter">
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter files…" spellCheck={false} aria-label="Filter files" />
      </label>
      <button className="tree-toggle" onClick={onCollapse} title="Hide file list" aria-label="Hide file list">
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></svg>
      </button>
      </div>
      <ul className="tree-list">{render(shown, 0)}</ul>
      {shown.length === 0 && <div className="small muted tree-none">No files match</div>}
    </nav>
  );
}

const FolderIcon = () => (
  <svg className="ticon folder" aria-hidden="true" width="15" height="15" viewBox="0 0 16 16"><path d="M1.75 2.5h3.9c.4 0 .78.2 1 .53l.66.97h6.94c.41 0 .75.34.75.75v8.5c0 .41-.34.75-.75.75H1.75A.75.75 0 011 13.25V3.25c0-.41.34-.75.75-.75z" fill="currentColor" /></svg>
);
const FileIcon = () => (
  <svg className="ticon" aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2"><path d="M3.5 1.75h6l3 3v9.5h-9z" /><path d="M9.5 1.75v3h3" /></svg>
);
