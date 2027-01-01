import React, { useEffect, useMemo, useState } from 'react';
import { ChevronRight, Lock, Users } from 'lucide-react';
import { cx } from '../ui.tsx';

export interface FileTreeFile {
  path: string;
  /** Open in the room. */
  open?: boolean;
  shared?: boolean;
  locked?: boolean;
  modified?: boolean;
  people?: Array<{ name: string; color: string }>;
}

interface Node {
  name: string;
  path: string;
  file: FileTreeFile | null;
  children: Node[];
}

function buildTree(files: readonly FileTreeFile[]): Node[] {
  const root: Node = { name: '', path: '', file: null, children: [] };
  const dirs = new Map<string, Node>([['', root]]);
  const dir = (path: string): Node => {
    const known = dirs.get(path);
    if (known) return known;
    const cut = path.lastIndexOf('/');
    const node: Node = { name: path.slice(cut + 1), path, file: null, children: [] };
    dirs.set(path, node);
    dir(cut < 0 ? '' : path.slice(0, cut)).children.push(node);
    return node;
  };
  for (const file of files) {
    const cut = file.path.lastIndexOf('/');
    dir(cut < 0 ? '' : file.path.slice(0, cut)).children.push({ name: file.path.slice(cut + 1), path: file.path, file, children: [] });
  }
  for (const node of dirs.values()) {
    node.children.sort((a, b) => Number(Boolean(a.file)) - Number(Boolean(b.file)) || a.name.localeCompare(b.name));
  }
  return root.children;
}

function parents(path: string): string[] {
  const parts = path.split('/').slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

/** Arrow keys walk the visible rows, like the explorer in any desktop editor. */
function onTreeKeyDown(e: React.KeyboardEvent<HTMLElement>): void {
  const rows = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="treeitem"]'));
  const current = rows.indexOf(document.activeElement as HTMLButtonElement);
  if (current < 0) return;
  const row = rows[current]!;
  const expanded = row.getAttribute('aria-expanded');
  const level = Number(row.getAttribute('aria-level'));
  let next: HTMLElement | undefined;
  if (e.key === 'ArrowDown') next = rows[current + 1];
  else if (e.key === 'ArrowUp') next = rows[current - 1];
  else if (e.key === 'Home') next = rows[0];
  else if (e.key === 'End') next = rows[rows.length - 1];
  else if (e.key === 'ArrowRight' && expanded === 'false') row.click();
  else if (e.key === 'ArrowRight' && expanded === 'true') next = rows[current + 1];
  else if (e.key === 'ArrowLeft' && expanded === 'true') row.click();
  else if (e.key === 'ArrowLeft') next = rows.slice(0, current).reverse().find((r) => Number(r.getAttribute('aria-level')) < level);
  else return;
  e.preventDefault();
  next?.focus();
}

export const FileTree: React.FC<{
  files: readonly FileTreeFile[];
  activePath: string | null;
  onOpen: (path: string) => void;
}> = ({ files, activePath, onOpen }) => {
  const tree = useMemo(() => buildTree(files), [files]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (activePath) setExpanded((cur) => new Set([...cur, ...parents(activePath)]));
  }, [activePath]);

  const toggle = (path: string) =>
    setExpanded((cur) => {
      const next = new Set(cur);
      if (!next.delete(path)) next.add(path);
      return next;
    });

  const first = activePath ?? tree[0]?.path;
  const render = (node: Node, level: number): React.ReactNode => {
    const open = expanded.has(node.path);
    const active = node.path === activePath;
    const file = node.file;
    return (
      <React.Fragment key={node.path}>
        <button
          type="button"
          role="treeitem"
          aria-level={level}
          aria-selected={active}
          aria-expanded={file ? undefined : open}
          tabIndex={node.path === first ? 0 : -1}
          title={node.path}
          onClick={() => (file ? onOpen(node.path) : toggle(node.path))}
          className={cx(
            'flex h-[26px] w-full items-center gap-1 pr-2 text-left text-[13px] transition-colors focus-visible:-outline-offset-2',
            active ? 'bg-hover font-medium text-fg' : file?.open ? 'text-fg hover:bg-raised' : 'text-fg-muted hover:bg-raised hover:text-fg',
          )}
          style={{ paddingLeft: 8 + (level - 1) * 12 }}
        >
          <ChevronRight aria-hidden="true" className={cx('h-3.5 w-3.5 shrink-0 text-fg-faint transition-transform', open && 'rotate-90', file && 'invisible')} />
          <span className={cx('min-w-0 flex-1 truncate', file?.modified && 'text-warn')}>{node.name}</span>
          {file?.people?.map((p) => (
            <span key={p.name} title={`${p.name} is here`} className="h-2 w-2 shrink-0 rounded-full" style={{ background: p.color }} />
          ))}
          {file?.locked && <Lock aria-label="Locked" className="h-3 w-3 shrink-0 text-needs" />}
          {file?.shared && <Users aria-label="Shared with the room" className="h-3 w-3 shrink-0 text-ok" />}
        </button>
        {!file && open && node.children.map((child) => render(child, level + 1))}
      </React.Fragment>
    );
  };

  return (
    <div role="tree" aria-label="Project files" onKeyDown={onTreeKeyDown} className="py-1">
      {tree.map((node) => render(node, 1))}
    </div>
  );
};
