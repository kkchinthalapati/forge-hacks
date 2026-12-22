import React, { useState } from 'react';
import type { ApprovalRequest } from '@forge/protocol';
import { Bot, Check, ShieldAlert, Terminal, X } from 'lucide-react';
import { api } from '../lib/api.ts';
import { relativeTime } from '../lib/status.ts';
import { Badge, Button, PathChip, cx } from './ui.tsx';

interface NeedsYouBannerProps {
  approvals: ApprovalRequest[];
  isViewer: boolean;
  onSelectTask?: (taskId: string) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
  compact?: boolean;
}

export const NeedsYouBanner: React.FC<NeedsYouBannerProps> = ({ approvals, isViewer, onSelectTask, notify, compact = false }) => {
  const pending = approvals.filter((a) => a.status === 'pending');
  const [expandedNoteId, setExpandedNoteId] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  if (pending.length === 0) return null;

  const decide = async (approval: ApprovalRequest, decision: 'approved' | 'denied') => {
    setBusyId(`${approval.id}:${decision}`);
    try {
      await api.decideApproval(approval.id, {
        decision,
        note: notes[approval.id]?.trim() || undefined,
      });
      setNotes((prev) => {
        const next = { ...prev };
        delete next[approval.id];
        return next;
      });
      if (expandedNoteId === approval.id) setExpandedNoteId(null);
      notify(decision === 'approved' ? 'ok' : 'err', decision === 'approved' ? `Approved: ${approval.title}` : `Denied: ${approval.title}`);
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      aria-label="Pending approval requests"
      role="region"
      className={cx(
        'shrink-0 border-b border-needs/35 bg-needs/[0.07]',
        compact ? 'rounded-xl border' : '',
      )}
    >
      <div className={cx('flex flex-col gap-2', compact ? 'p-3' : 'px-5 py-2.5')}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-2 w-2 rounded-full bg-needs animate-needs-ring" aria-hidden="true" />
            <ShieldAlert className="h-3.5 w-3.5 text-needs" />
            <span className="text-[11.5px] font-semibold uppercase tracking-[0.06em] text-needs">
              Needs you · {pending.length} {pending.length === 1 ? 'agent paused' : 'approvals pending'}
            </span>
          </div>
          {isViewer && <Badge tone="neutral">Read-only viewer</Badge>}
        </div>

        <ul className="flex flex-col gap-2">
          {pending.map((a) => {
            const approving = busyId === `${a.id}:approved`;
            const denying = busyId === `${a.id}:denied`;
            const showNote = expandedNoteId === a.id;
            return (
              <li
                key={a.id}
                className="flex flex-col gap-2 rounded-lg border border-needs/30 bg-surface/95 px-3.5 py-2.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1 rounded bg-needs/15 px-1.5 py-0.5 text-[10.5px] font-medium text-needs">
                        <Bot className="h-3 w-3" />
                        {a.requestedBy}
                      </span>
                      <span className="text-[12.5px] font-semibold text-fg">{a.title}</span>
                      {a.toolName && (
                        <Badge tone="run" className="h-[18px] mono text-[10px]">
                          {a.toolName}
                        </Badge>
                      )}
                      <Badge tone="faint" className="h-[18px] text-[10px]">
                        {a.kind}
                      </Badge>
                      <span className="text-[11px] text-fg-faint">{relativeTime(a.createdAt)}</span>
                    </div>

                    {a.description && <p className="text-[12px] leading-relaxed text-fg-muted">{a.description}</p>}

                    {(a.targetPath || a.command) && (
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        {a.targetPath && <PathChip path={a.targetPath} tone="needs" />}
                        {a.command && (
                          <code className="inline-flex max-w-full items-center gap-1.5 truncate rounded border border-line-strong bg-canvas px-2 py-0.5 mono text-[11px] text-fg">
                            <Terminal className="h-3 w-3 shrink-0 text-needs" />
                            <span className="truncate">{a.command}</span>
                          </code>
                        )}
                      </div>
                    )}
                  </div>

                  <div className={cx('flex shrink-0 items-center gap-2', compact && 'w-full pt-1')}>
                    {a.taskId && onSelectTask && !compact && (
                      <Button size="sm" variant="ghost" onClick={() => onSelectTask(a.taskId!)}>
                        Task
                      </Button>
                    )}
                    {!isViewer && (
                      <>
                        <Button
                          size={compact ? 'md' : 'sm'}
                          variant="ghost"
                          onClick={() => setExpandedNoteId((cur) => (cur === a.id ? null : a.id))}
                        >
                          {showNote ? 'Hide note' : 'Note'}
                        </Button>
                        <Button
                          size={compact ? 'md' : 'sm'}
                          variant="danger"
                          className={compact ? 'flex-1 h-10' : ''}
                          icon={<X className="h-3.5 w-3.5" />}
                          busy={denying}
                          disabled={busyId !== null}
                          onClick={() => decide(a, 'denied')}
                        >
                          Deny
                        </Button>
                        <Button
                          size={compact ? 'md' : 'sm'}
                          variant="needs"
                          className={compact ? 'flex-1 h-10' : ''}
                          icon={<Check className="h-3.5 w-3.5" />}
                          busy={approving}
                          disabled={busyId !== null}
                          onClick={() => decide(a, 'approved')}
                        >
                          Approve
                        </Button>
                      </>
                    )}
                  </div>
                </div>

                {showNote && !isViewer && (
                  <div className="flex items-center gap-2 border-t border-line pt-2">
                    <input
                      type="text"
                      aria-label={`Approval note for ${a.title}`}
                      value={notes[a.id] ?? ''}
                      onChange={(e) => setNotes((prev) => ({ ...prev, [a.id]: e.target.value }))}
                      placeholder="Optional note explaining approval or denial (sent back to the agent)…"
                      className="field h-7 py-1 text-[12px]"
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
};
