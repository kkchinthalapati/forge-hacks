import React, { useMemo, useState } from 'react';
import type { AnchoredComment } from '@forge/protocol';
import { Check, MessageSquarePlus, Send } from 'lucide-react';
import { api } from '../lib/api.ts';
import { relativeTime } from '../lib/status.ts';
import { Badge, Button, cx } from './ui.tsx';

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
  const [composerLine, setComposerLine] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [sendToAgent, setSendToAgent] = useState(true);
  const [posting, setPosting] = useState(false);

  const canComment = Boolean(filePath && projectId && !isViewer && onCommentAdded);

  const commentsByLine = useMemo(() => {
    const map = new Map<number, AnchoredComment[]>();
    for (const c of comments) {
      if (c.targetType !== 'diff-line') continue;
      if (filePath && c.filePath && c.filePath !== filePath) continue;
      if (c.lineNumber === null) continue;
      const list = map.get(c.lineNumber) ?? [];
      list.push(c);
      map.set(c.lineNumber, list);
    }
    return map;
  }, [comments, filePath]);

  const submit = async (e: React.FormEvent, lineNumber: number) => {
    e.preventDefault();
    if (!draft.trim() || !projectId || !filePath) return;
    setPosting(true);
    try {
      const created = await api.createComment({
        projectId,
        missionId,
        taskId,
        targetType: 'diff-line',
        targetId: `${taskId ?? 'diff'}:${filePath}:${lineNumber}`,
        lineNumber,
        filePath,
        body: draft.trim(),
        sendToAgent,
      });
      onCommentAdded?.(created);
      setDraft('');
      setComposerLine(null);
      notify?.('ok', sendToAgent ? `Comment sent to @agent (line ${lineNumber}).` : `Comment pinned to line ${lineNumber}.`);
    } catch (err) {
      notify?.('err', (err as Error).message);
    } finally {
      setPosting(false);
    }
  };

  const toggleResolved = async (c: AnchoredComment) => {
    try {
      const updated = await api.updateComment(c.id, { resolved: !c.resolved });
      onCommentUpdated?.(updated);
    } catch (err) {
      notify?.('err', (err as Error).message);
    }
  };

  return (
    <table className="w-full border-collapse mono text-[12px] leading-[20px]">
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

          const lineKey = r.newNo ?? r.oldNo;
          const lineComments = lineKey !== null ? commentsByLine.get(lineKey) ?? [] : [];
          const isOpen = lineKey !== null && composerLine === lineKey;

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
                  {canComment && lineKey !== null ? (
                    <button
                      type="button"
                      onClick={() => setComposerLine((cur) => (cur === lineKey ? null : lineKey))}
                      title={`Comment on line ${lineKey}`}
                      className="inline-flex items-center gap-1 hover:text-run"
                    >
                      <MessageSquarePlus className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-100" />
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

              {(lineComments.length > 0 || isOpen) && lineKey !== null && (
                <tr>
                  <td colSpan={3} className="border-y border-line bg-surface px-4 py-2 font-sans">
                    <div className="max-w-2xl space-y-2">
                      {lineComments.map((c) => (
                        <div
                          key={c.id}
                          className={cx(
                            'flex items-start justify-between gap-2 rounded-md border px-3 py-2 text-[12px]',
                            c.resolved ? 'border-line bg-canvas/50 opacity-65' : 'border-line-strong bg-canvas',
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2 text-[11px]">
                              <span className="font-medium text-fg">{c.authorName}</span>
                              <span className="mono text-fg-faint">line {lineKey}</span>
                              <span className="text-fg-faint">{relativeTime(c.createdAt)}</span>
                              {c.resolved && (
                                <Badge tone="ok" className="h-4 text-[9.5px]">
                                  resolved
                                </Badge>
                              )}
                            </div>
                            <p className="mt-0.5 whitespace-pre-wrap text-fg-muted">{c.body}</p>
                          </div>
                          {!isViewer && onCommentUpdated && (
                            <button
                              type="button"
                              onClick={() => toggleResolved(c)}
                              title={c.resolved ? 'Reopen thread' : 'Resolve thread'}
                              className="rounded p-1 text-fg-faint hover:bg-hover hover:text-ok"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      ))}

                      {isOpen && (
                        <form onSubmit={(e) => submit(e, lineKey)} className="space-y-2 rounded-md border border-run/35 bg-canvas p-2.5">
                          <textarea
                            rows={2}
                            value={draft}
                            onChange={(e) => setDraft(e.target.value)}
                            placeholder={`Comment on line ${lineKey}…`}
                            className="field min-h-[52px] resize-y text-[12px]"
                            autoFocus
                          />
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <label className="flex items-center gap-1.5 text-[11.5px] text-fg-subtle">
                              <input
                                type="checkbox"
                                checked={sendToAgent}
                                onChange={(e) => setSendToAgent(e.target.checked)}
                                className="accent-[#539bf5]"
                              />
                              Send to @agent
                            </label>
                            <div className="flex items-center gap-1.5">
                              <Button size="sm" variant="ghost" onClick={() => setComposerLine(null)}>
                                Cancel
                              </Button>
                              <Button
                                size="sm"
                                variant="primary"
                                type="submit"
                                icon={<Send className="h-3 w-3" />}
                                busy={posting}
                                disabled={!draft.trim()}
                              >
                                Post
                              </Button>
                            </div>
                          </div>
                        </form>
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
