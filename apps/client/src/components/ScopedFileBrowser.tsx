import React, { useEffect, useMemo, useState } from 'react';
import type { ScopedFileContent, ScopedFileEntry } from '@forge/protocol';
import {
  AlertTriangle,
  FileCode2,
  Folder,
  FolderGit2,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import { Badge, Button, EmptyState, IconButton, Spinner, cx } from './ui.tsx';

interface ScopedFileBrowserProps {
  projectId: string;
  taskId?: string | null;
  ownedPaths?: string[];
  className?: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const ScopedFileBrowser: React.FC<ScopedFileBrowserProps> = ({
  projectId,
  taskId,
  ownedPaths = [],
  className,
}) => {
  const [entries, setEntries] = useState<ScopedFileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState<'all' | 'owned' | 'outside'>('all');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<ScopedFileContent | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const load = taskId ? api.listTaskFiles(taskId) : api.listProjectFiles(projectId);
    load
      .then((list) => {
        if (cancelled) return;
        setEntries(Array.isArray(list) ? list : []);
      })
      .catch((err: Error) => {
        if (cancelled) return;
        setEntries([]);
        setError(err.message || 'Could not load files.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, taskId, reloadTick]);

  useEffect(() => {
    setSelectedPath(null);
    setPreview(null);
    setPreviewError(null);
  }, [projectId, taskId]);

  useEffect(() => {
    if (!selectedPath || !taskId) {
      setPreview(null);
      setPreviewError(null);
      setPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    api
      .readTaskFile(taskId, selectedPath)
      .then((content) => {
        if (!cancelled) setPreview(content);
      })
      .catch((err: Error) => {
        if (!cancelled) {
          setPreview(null);
          setPreviewError(err.message || 'Could not read file preview.');
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, selectedPath]);

  const files = useMemo(() => entries.filter((e) => e.kind === 'file'), [entries]);
  const ownedCount = useMemo(() => files.filter((f) => f.inOwnedScope).length, [files]);
  const outsideCount = files.length - ownedCount;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((e) => {
      if (e.kind !== 'file') return false;
      if (scopeFilter === 'owned' && !e.inOwnedScope) return false;
      if (scopeFilter === 'outside' && e.inOwnedScope) return false;
      if (!q) return true;
      return e.path.toLowerCase().includes(q) || e.name.toLowerCase().includes(q);
    });
  }, [entries, query, scopeFilter]);

  const hasOwnedConfig = ownedPaths.length > 0;
  const previewLines = useMemo(() => (preview && !preview.binary ? preview.content.split('\n') : []), [preview]);

  return (
    <div className={cx('grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[290px_minmax(0,1fr)]', className)}>
      {/* File list */}
      <section className="flex min-h-[260px] flex-col rounded-lg border border-line bg-surface">
        <header className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-fg-subtle" />
            <h3 className="truncate text-[12px] font-medium text-fg-muted">
              {taskId ? 'Worktree files' : 'Repository files'}
            </h3>
            {!loading && !error && (
              <span className="mono text-[11px] tabular-nums text-fg-faint">{files.length}</span>
            )}
          </div>
          <IconButton label="Refresh file list" className="h-6 w-6" onClick={() => setReloadTick((n) => n + 1)}>
            <RefreshCw className={cx('h-3 w-3', loading && 'animate-spin')} />
          </IconButton>
        </header>

        <div className="space-y-2 border-b border-line p-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-faint" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter files by path…"
              aria-label="Filter files by path"
              className="field h-7 pl-8 pr-7 mono text-[11.5px]"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="Clear file filter"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-faint hover:text-fg"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {hasOwnedConfig && (
            <div className="flex items-center gap-1 text-[11px]" role="group" aria-label="Scope filter">
              {([
                ['all', `All (${files.length})`],
                ['owned', `In scope (${ownedCount})`],
                ['outside', `Outside (${outsideCount})`],
              ] as const).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  aria-pressed={scopeFilter === val}
                  onClick={() => setScopeFilter(val)}
                  className={cx(
                    'rounded px-1.5 py-0.5 transition-colors',
                    scopeFilter === val
                      ? 'bg-hover font-medium text-fg'
                      : 'text-fg-subtle hover:bg-raised hover:text-fg-muted',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-1">
          {loading ? (
            <p className="flex items-center gap-2 p-3 text-[12px] text-fg-subtle">
              <Spinner /> Scanning files…
            </p>
          ) : error ? (
            <div className="space-y-2 p-3 text-[12px] text-fg-subtle">
              <p className="flex items-start gap-2 text-bad">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{error}</span>
              </p>
              <Button size="sm" variant="secondary" onClick={() => setReloadTick((n) => n + 1)}>
                Retry
              </Button>
            </div>
          ) : filtered.length === 0 ? (
            <p className="p-3 text-[12px] text-fg-subtle">
              {query || scopeFilter !== 'all' ? 'No files match this filter.' : 'No browsable files found.'}
            </p>
          ) : (
            <ul className="space-y-px" aria-label="File list">
              {filtered.map((entry) => {
                const selected = selectedPath === entry.path;
                return (
                  <li key={entry.path}>
                    <button
                      type="button"
                      onClick={() => setSelectedPath(entry.path)}
                      aria-current={selected ? 'true' : undefined}
                      className={cx(
                        'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors',
                        selected ? 'bg-hover text-fg' : 'text-fg-muted hover:bg-raised',
                      )}
                    >
                      <FileCode2
                        className={cx(
                          'h-3.5 w-3.5 shrink-0',
                          entry.inOwnedScope ? 'text-ok' : 'text-fg-faint',
                        )}
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1 truncate mono text-[11.5px]" title={entry.path}>
                        {entry.path}
                      </span>
                      {hasOwnedConfig && (
                        <span
                          className={cx(
                            'shrink-0 text-[10px] font-medium uppercase tracking-[0.03em]',
                            entry.inOwnedScope ? 'text-ok' : 'text-fg-faint',
                          )}
                        >
                          {entry.inOwnedScope ? 'in' : 'out'}
                        </span>
                      )}
                      {entry.modified && (
                        <Badge tone="warn" className="h-4 px-1 text-[9.5px]">
                          mod
                        </Badge>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <footer className="border-t border-line px-3 py-1.5 text-[11px] text-fg-faint">
          Read-only view. Ignored dirs (.git, node_modules, dist, build) excluded.
        </footer>
      </section>

      {/* Preview pane */}
      <section className="flex min-h-[280px] min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-canvas">
        <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate mono text-[12px] text-fg">{selectedPath ?? 'No file selected'}</span>
            {preview && hasOwnedConfig && (
              <Badge tone={preview.inOwnedScope ? 'ok' : 'neutral'} className="h-4 px-1.5 text-[10px]">
                {preview.inOwnedScope ? 'In owned scope' : 'Outside owned scope'}
              </Badge>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {preview && <span className="mono text-[11px] text-fg-faint">{formatBytes(preview.size)}</span>}
            {preview?.truncated && <Badge tone="warn">Truncated</Badge>}
            {preview?.binary && <Badge tone="neutral">Binary</Badge>}
            {previewLoading && <Spinner className="text-fg-faint" />}
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-auto">
          {!selectedPath ? (
            <div className="flex h-full items-center justify-center p-6">
              <EmptyState
                icon={<Folder className="h-5 w-5" />}
                title="Select a file to inspect"
                body={
                  taskId
                    ? 'Inspect any file inside the task worktree read-only. Scope labels distinguish ownedPaths from outside files.'
                    : 'File preview requires a task worktree.'
                }
              />
            </div>
          ) : !taskId ? (
            <p className="p-6 text-center text-[12.5px] text-fg-subtle">
              Select a task with a worktree to read file contents safely.
            </p>
          ) : previewLoading ? (
            <p className="flex items-center gap-2 p-6 text-[12.5px] text-fg-subtle">
              <Spinner /> Loading preview…
            </p>
          ) : previewError ? (
            <div className="p-6">
              <p className="flex items-start gap-2 rounded-md border border-bad/25 bg-bad/[0.07] p-3 text-[12.5px] text-fg-muted">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-bad" />
                <span>{previewError}</span>
              </p>
            </div>
          ) : preview?.binary ? (
            <div className="p-6">
              <p className="rounded-md border border-line bg-surface p-4 text-[12.5px] text-fg-subtle">
                Binary file ({formatBytes(preview.size)}). Text preview is disabled to prevent corrupting the view.
              </p>
            </div>
          ) : preview ? (
            <div>
              {preview.truncated && (
                <div className="border-b border-warn/25 bg-warn/[0.08] px-3.5 py-2 text-[12px] text-warn">
                  Preview truncated for large file ({formatBytes(preview.size)}). Only the leading section is shown.
                </div>
              )}
              <table className="w-full border-collapse mono text-[12px] leading-[20px]">
                <tbody>
                  {previewLines.map((line, i) => (
                    <tr key={i} className="hover:bg-hover/30">
                      <td className="w-[1%] select-none whitespace-nowrap border-r border-line px-2.5 text-right tabular-nums text-fg-faint">
                        {i + 1}
                      </td>
                      <td className="whitespace-pre pl-3 pr-4 text-fg-muted">{line || ' '}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
};
