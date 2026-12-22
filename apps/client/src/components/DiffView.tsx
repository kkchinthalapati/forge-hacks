import React, { useMemo, useRef, useState } from 'react';
import type { AnchoredComment } from '@forge/protocol';
import { MessageSquarePlus } from 'lucide-react';
import { api } from '../lib/api.ts';
import { CommentCard, CommentComposer } from './Comments.tsx';
import { cx } from './ui.tsx';

type Row =
  | { kind: 'hunk'; text: string }
  | { kind: 'meta'; text: string }
  | { kind: 'ctx' | 'add' | 'del'; text: string; oldNo: number | null; newNo: number | null };

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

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
  onCommentAdded,
  onCommentUpdated,
  notify,
}) => {
  const rows = useMemo(() => parsePatch(patch), [patch]);
  const [composerKey, setComposerKey] = useState<string | null>(null);
  /** The one line whose comment button is in the Tab order; Up/Down moves it. */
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

  return (
    <table ref={tableRef} className="w-full border-collapse mono text-[12px] leading-[20px]">
      <tbody>
        {rows.map((r, i) => {
          if (r.kind === 'hunk') {
            return (
              <tr key={i} className="bg-run/[0.06]">
                <td colSpan={3} className="select-none px-3 py-0.5 text-[11px] text-run/80">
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
          const lineComments = commentsByLine.get(key) ?? [];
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

              {(lineComments.length > 0 || isOpen) && (
                <tr>
                  <td colSpan={3} className="border-y border-line bg-surface p-0 font-sans">
                    {/* Pinned to the visible width: long code lines make the table wider than the pane. */}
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
              )}
            </React.Fragment>
          );
        })}
      </tbody>
    </table>
  );
};
