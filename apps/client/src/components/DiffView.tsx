import React, { useMemo, useRef, useState } from 'react';
import type { AnchoredComment } from '@forge/protocol';
import { ChevronLeft, ChevronRight, MessageSquarePlus } from 'lucide-react';
import { api } from '../lib/api.ts';
import { CommentCard, CommentComposer } from './Comments.tsx';
import { Badge, Button, Segmented, cx } from './ui.tsx';

type Row =
  | { kind: 'hunk'; text: string }
  | { kind: 'meta'; text: string }
  | { kind: 'ctx' | 'add' | 'del'; text: string; oldNo: number | null; newNo: number | null };

type SidePair =
  | { kind: 'hunk'; text: string }
  | { kind: 'meta'; text: string }
  | {
      kind: 'pair';
      left: { kind: 'ctx' | 'del'; text: string; no: number } | null;
      right: { kind: 'ctx' | 'add'; text: string; no: number } | null;
    };

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;
const LARGE_DIFF_ROW_LIMIT = 600;

export function parsePatch(patch: string): Row[] {
  const rows: Row[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const line of patch.split('\n')) {
    const h = HUNK_RE.exec(line);
    if (h) {
      oldNo = Number(h[1]);
      newNo = Number(h[2]);
      inHunk = true;
      rows.push({ kind: 'hunk', text: line });
      continue;
    }
    if (!inHunk) {
      if (/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to))/.test(line)) continue;
      if (line.trim()) rows.push({ kind: 'meta', text: line });
      continue;
    }
    if (line.startsWith('diff --git')) {
      inHunk = false;
      continue;
    }
    if (line.startsWith('\\')) {
      rows.push({ kind: 'meta', text: line });
    } else if (line.startsWith('+')) {
      rows.push({ kind: 'add', text: line.slice(1), oldNo: null, newNo: newNo++ });
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', text: line.slice(1), oldNo: oldNo++, newNo: null });
    } else {
      rows.push({ kind: 'ctx', text: line.startsWith(' ') ? line.slice(1) : line, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  const last = rows[rows.length - 1];
  if (last && last.kind === 'ctx' && last.text === '') rows.pop();
  return rows;
}

function buildSidePairs(rows: Row[]): SidePair[] {
  const pairs: SidePair[] = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i]!;
    if (r.kind === 'hunk') {
      pairs.push({ kind: 'hunk', text: r.text });
      i++;
      continue;
    }
    if (r.kind === 'meta') {
      pairs.push({ kind: 'meta', text: r.text });
      i++;
      continue;
    }
    if (r.kind === 'ctx') {
      pairs.push({
        kind: 'pair',
        left: { kind: 'ctx', text: r.text, no: r.oldNo! },
        right: { kind: 'ctx', text: r.text, no: r.newNo! },
      });
      i++;
      continue;
    }
    // Pair contiguous del + add blocks side by side
    const dels: Array<{ kind: 'del'; text: string; no: number }> = [];
    const adds: Array<{ kind: 'add'; text: string; no: number }> = [];
    while (i < rows.length) {
      const cur = rows[i]!;
      if (cur.kind !== 'del') break;
      dels.push({ kind: 'del', text: cur.text, no: cur.oldNo! });
      i++;
    }
    while (i < rows.length) {
      const cur = rows[i]!;
      if (cur.kind !== 'add') break;
      adds.push({ kind: 'add', text: cur.text, no: cur.newNo! });
      i++;
    }
    const max = Math.max(dels.length, adds.length);
    for (let k = 0; k < max; k++) {
      pairs.push({
        kind: 'pair',
        left: dels[k] ?? null,
        right: adds[k] ?? null,
      });
    }
  }
  return pairs;
}

/**
 * Old and new line numbers overlap, so a comment on a removed line carries this
 * suffix in its targetId. Without it the comment would also show on the added line.
 */
const REMOVED_SUFFIX = ':removed';
const lineKeyOf = (line: number, removed: boolean) => `${removed ? 'old' : 'new'}:${line}`;

interface DiffViewProps {
  patch: string;
  filePath?: string | null;
  projectId?: string | null;
  missionId?: string | null;
  taskId?: string | null;
  comments?: AnchoredComment[];
  isViewer?: boolean;
  truncated?: boolean;
  mode?: 'unified' | 'split';
  onModeChange?: (mode: 'unified' | 'split') => void;
  showToolbar?: boolean;
  fileIndex?: number;
  fileCount?: number;
  onPrevFile?: () => void;
  onNextFile?: () => void;
  onCommentAdded?: (comment: AnchoredComment) => void;
  onCommentUpdated?: (comment: AnchoredComment) => void;
  notify?: (kind: 'ok' | 'err', text: string) => void;
}

export const DiffView: React.FC<DiffViewProps> = ({
  patch,
  filePath,
  projectId,
  missionId,
  taskId,
  comments = [],
  isViewer = false,
  truncated = false,
  mode: controlledMode,
  onModeChange,
  showToolbar = false,
  fileIndex,
  fileCount,
  onPrevFile,
  onNextFile,
  onCommentAdded,
  onCommentUpdated,
  notify,
}) => {
  const [internalMode, setInternalMode] = useState<'unified' | 'split'>('unified');
  const [showAllRows, setShowAllRows] = useState(false);
  const viewMode = controlledMode ?? internalMode;
  const setViewMode = onModeChange ?? setInternalMode;

  const isBinaryPatch = useMemo(
    () => /^Binary files .* differ$/m.test(patch) || /^GIT binary patch$/m.test(patch),
    [patch],
  );
  const allRows = useMemo(() => (isBinaryPatch ? [] : parsePatch(patch)), [patch, isBinaryPatch]);
  const isLarge = allRows.length > LARGE_DIFF_ROW_LIMIT;
  const rows = useMemo(
    () => (isLarge && !showAllRows ? allRows.slice(0, LARGE_DIFF_ROW_LIMIT) : allRows),
    [allRows, isLarge, showAllRows],
  );
  const sidePairs = useMemo(() => (viewMode === 'split' ? buildSidePairs(rows) : []), [rows, viewMode]);

  const [composerKey, setComposerKey] = useState<string | null>(null);
  const [cursorKey, setCursorKey] = useState<string | null>(null);
  const tableRef = useRef<HTMLTableElement>(null);

  const canComment = Boolean(filePath && projectId && !isViewer && onCommentAdded);

  const commentsByLine = useMemo(() => {
    const map = new Map<string, AnchoredComment[]>();
    for (const c of comments) {
      if (c.targetType !== 'diff-line') continue;
      if (filePath && c.filePath && c.filePath !== filePath) continue;
      if (c.lineNumber === null) continue;
      const key = lineKeyOf(c.lineNumber, c.targetId.endsWith(REMOVED_SUFFIX));
      const list = map.get(key) ?? [];
      list.push(c);
      map.set(key, list);
    }
    return map;
  }, [comments, filePath]);

  const post = async (line: number, removed: boolean, body: string, sendToAgent: boolean) => {
    if (!projectId || !filePath) return;
    try {
      const created = await api.createComment({
        projectId,
        missionId,
        taskId,
        targetType: 'diff-line',
        targetId: `${taskId ?? 'diff'}:${filePath}:${line}${removed ? REMOVED_SUFFIX : ''}`,
        lineNumber: line,
        filePath,
        body,
        sendToAgent,
      });
      onCommentAdded?.(created);
      closeComposer();
      notify?.('ok', sendToAgent ? `Comment on line ${line} sent to the agent.` : `Comment added to line ${line}.`);
    } catch (err) {
      notify?.('err', (err as Error).message);
      throw err;
    }
  };

  const focusLine = (key: string) => tableRef.current?.querySelector<HTMLElement>(`[data-line="${key}"]`)?.focus();

  const closeComposer = () => {
    if (composerKey) focusLine(composerKey);
    setComposerKey(null);
  };

  const onLineKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const lines = Array.from(tableRef.current?.querySelectorAll<HTMLElement>('[data-line]') ?? []);
    const next = lines[lines.indexOf(e.currentTarget) + (e.key === 'ArrowDown' ? 1 : -1)];
    if (!next) return;
    e.preventDefault();
    next.focus();
  };

  const firstKey = useMemo(() => {
    for (const r of rows) {
      if (r.kind === 'add' || r.kind === 'ctx') return lineKeyOf(r.newNo!, false);
      if (r.kind === 'del') return lineKeyOf(r.oldNo!, true);
    }
    return null;
  }, [rows]);

  const toggleResolved = async (c: AnchoredComment) => {
    try {
      const updated = await api.updateComment(c.id, { resolved: !c.resolved });
      onCommentUpdated?.(updated);
    } catch (err) {
      notify?.('err', (err as Error).message);
    }
  };

  const renderCommentsRow = (key: string, line: number, removed: boolean, colSpan: number) => {
    const lineComments = commentsByLine.get(key) ?? [];
    const isOpen = composerKey === key;
    if (lineComments.length === 0 && !isOpen) return null;
    const anchor = removed ? `removed line ${line}` : `line ${line}`;
    return (
      <tr>
        <td colSpan={colSpan} className="border-y border-line bg-surface p-0 font-sans">
          <div className="sticky left-0 w-[100cqw] max-w-2xl space-y-2 px-3 py-2">
            {lineComments.map((c) => (
              <CommentCard
                key={c.id}
                comment={c}
                anchor={anchor}
                onToggleResolved={!isViewer && onCommentUpdated ? () => toggleResolved(c) : undefined}
              />
            ))}
            {isOpen && (
              <CommentComposer
                label={`Comment on ${anchor}`}
                onPost={(body, sendToAgent) => post(line, removed, body, sendToAgent)}
                onCancel={closeComposer}
              />
            )}
          </div>
        </td>
      </tr>
    );
  };

  return (
    <div className="flex flex-col">
      {showToolbar && (
        <div className="sticky left-0 top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface/95 px-3 py-1.5 backdrop-blur-sm">
          <div className="flex items-center gap-2">
            <Segmented
              label="Diff layout"
              value={viewMode}
              onChange={setViewMode}
              options={[
                { value: 'unified', label: 'Unified' },
                { value: 'split', label: 'Side-by-side' },
              ]}
            />
            {isLarge && <Badge tone="warn">Large diff · {allRows.length} lines</Badge>}
            {truncated && <Badge tone="warn">Truncated by host</Badge>}
          </div>

          {typeof fileCount === 'number' && fileCount > 1 && typeof fileIndex === 'number' && (
            <div className="flex items-center gap-1.5 text-[11.5px] text-fg-subtle">
              <span className="mono tabular-nums">
                {fileIndex + 1} / {fileCount}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={!onPrevFile || fileIndex <= 0}
                onClick={onPrevFile}
                aria-label="Previous changed file"
                className="h-6 px-1.5"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                Prev
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!onNextFile || fileIndex >= fileCount - 1}
                onClick={onNextFile}
                aria-label="Next changed file"
                className="h-6 px-1.5"
              >
                Next
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          )}
        </div>
      )}

      {truncated && !showToolbar && (
        <div className="sticky left-0 border-b border-warn/25 bg-warn/[0.08] px-3 py-1.5 text-[11.5px] text-warn">
          Diff output was truncated by the host for size safety. Some changes may not be displayed below.
        </div>
      )}

      {isBinaryPatch ? (
        <div className="p-6 text-center text-[12.5px] text-fg-subtle">
          Binary file changed — textual diff is not available for this asset.
        </div>
      ) : viewMode === 'unified' ? (
        <table ref={tableRef} className="w-full border-collapse mono text-[12px] leading-[20px]">
          <tbody>
            {rows.map((r, i) => {
              if (r.kind === 'hunk') {
                return (
                  <tr key={i} className="bg-run/[0.06]">
                    <td colSpan={3} className="select-none px-3 py-0.5 text-[11px] text-run/90">
                      {r.text}
                    </td>
                  </tr>
                );
              }
              if (r.kind === 'meta') {
                return (
                  <tr key={i}>
                    <td colSpan={3} className="px-3 text-[11px] italic text-fg-faint">
                      {r.text}
                    </td>
                  </tr>
                );
              }

              const removed = r.kind === 'del';
              const line = (removed ? r.oldNo : r.newNo)!;
              const key = lineKeyOf(line, removed);
              const isOpen = composerKey === key;
              const anchor = removed ? `removed line ${line}` : `line ${line}`;

              return (
                <React.Fragment key={i}>
                  <tr
                    className={cx(
                      'group',
                      r.kind === 'add' && 'bg-ok/[0.09]',
                      r.kind === 'del' && 'bg-bad/[0.09]',
                      canComment && 'hover:bg-hover/40',
                    )}
                  >
                    <td className="w-[1%] select-none whitespace-nowrap border-r border-line px-2 text-right tabular-nums text-fg-faint">
                      {r.oldNo ?? ''}
                    </td>
                    <td className="w-[1%] select-none whitespace-nowrap border-r border-line px-2 text-right tabular-nums text-fg-faint">
                      {canComment ? (
                        <button
                          type="button"
                          data-line={key}
                          tabIndex={key === (cursorKey ?? firstKey) ? 0 : -1}
                          onFocus={() => setCursorKey(key)}
                          onKeyDown={onLineKeyDown}
                          onClick={() => setComposerKey((cur) => (cur === key ? null : key))}
                          title={`Comment on ${anchor}`}
                          aria-label={`Comment on ${anchor}`}
                          aria-expanded={isOpen}
                          className="group/line inline-flex items-center gap-1 rounded-sm hover:text-fg focus-visible:text-fg"
                        >
                          <MessageSquarePlus className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible/line:opacity-100" />
                          {r.newNo ?? ''}
                        </button>
                      ) : (
                        r.newNo ?? ''
                      )}
                    </td>
                    <td
                      className={cx(
                        'whitespace-pre pl-2 pr-4',
                        r.kind === 'add' ? 'text-[#a6e3c3]' : r.kind === 'del' ? 'text-[#f2b3b6]' : 'text-fg-muted',
                      )}
                    >
                      <span className="inline-block w-3 select-none text-fg-faint">{r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ''}</span>
                      {r.text || ' '}
                    </td>
                  </tr>
                  {renderCommentsRow(key, line, removed, 3)}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      ) : (
        <table ref={tableRef} className="w-full table-fixed border-collapse mono text-[12px] leading-[20px]">
          <colgroup>
            <col className="w-[46px]" />
            <col className="w-[calc(50%-46px)]" />
            <col className="w-[46px]" />
            <col className="w-[calc(50%-46px)]" />
          </colgroup>
          <tbody>
            {sidePairs.map((pair, i) => {
              if (pair.kind === 'hunk') {
                return (
                  <tr key={i} className="bg-run/[0.06]">
                    <td colSpan={4} className="select-none px-3 py-0.5 text-[11px] text-run/90">
                      {pair.text}
                    </td>
                  </tr>
                );
              }
              if (pair.kind === 'meta') {
                return (
                  <tr key={i}>
                    <td colSpan={4} className="px-3 text-[11px] italic text-fg-faint">
                      {pair.text}
                    </td>
                  </tr>
                );
              }
              const leftKey = pair.left ? lineKeyOf(pair.left.no, pair.left.kind === 'del') : null;
              const rightKey = pair.right ? lineKeyOf(pair.right.no, false) : null;
              return (
                <React.Fragment key={i}>
                  <tr className="align-top">
                    <td
                      className={cx(
                        'select-none whitespace-nowrap border-r border-line px-1.5 text-right tabular-nums text-fg-faint',
                        pair.left?.kind === 'del' && 'bg-bad/[0.09]',
                      )}
                    >
                      {pair.left && canComment && pair.left.kind === 'del' ? (
                        <button
                          type="button"
                          data-line={leftKey!}
                          onClick={() => setComposerKey((cur) => (cur === leftKey ? null : leftKey!))}
                          aria-label={`Comment on removed line ${pair.left.no}`}
                          className="hover:text-fg"
                        >
                          {pair.left.no}
                        </button>
                      ) : (
                        pair.left?.no ?? ''
                      )}
                    </td>
                    <td
                      className={cx(
                        'overflow-x-auto whitespace-pre border-r border-line px-2',
                        pair.left?.kind === 'del' ? 'bg-bad/[0.09] text-[#f2b3b6]' : pair.left ? 'text-fg-muted' : 'bg-surface/40',
                      )}
                    >
                      {pair.left ? pair.left.text || ' ' : ' '}
                    </td>
                    <td
                      className={cx(
                        'select-none whitespace-nowrap border-r border-line px-1.5 text-right tabular-nums text-fg-faint',
                        pair.right?.kind === 'add' && 'bg-ok/[0.09]',
                      )}
                    >
                      {pair.right && canComment ? (
                        <button
                          type="button"
                          data-line={rightKey!}
                          onClick={() => setComposerKey((cur) => (cur === rightKey ? null : rightKey!))}
                          aria-label={`Comment on line ${pair.right.no}`}
                          className="hover:text-fg"
                        >
                          {pair.right.no}
                        </button>
                      ) : (
                        pair.right?.no ?? ''
                      )}
                    </td>
                    <td
                      className={cx(
                        'overflow-x-auto whitespace-pre px-2',
                        pair.right?.kind === 'add' ? 'bg-ok/[0.09] text-[#a6e3c3]' : pair.right ? 'text-fg-muted' : 'bg-surface/40',
                      )}
                    >
                      {pair.right ? pair.right.text || ' ' : ' '}
                    </td>
                  </tr>
                  {leftKey && pair.left?.kind === 'del' && renderCommentsRow(leftKey, pair.left.no, true, 4)}
                  {rightKey && renderCommentsRow(rightKey, pair.right!.no, false, 4)}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      )}

      {isLarge && !showAllRows && (
        <div className="sticky left-0 flex items-center justify-between gap-3 border-t border-line bg-surface px-3.5 py-2 text-[12px] text-fg-subtle">
          <span>
            Showing first {LARGE_DIFF_ROW_LIMIT} of {allRows.length} diff lines to keep scrolling responsive.
          </span>
          <Button size="sm" variant="secondary" onClick={() => setShowAllRows(true)}>
            Show full diff
          </Button>
        </div>
      )}
    </div>
  );
};
