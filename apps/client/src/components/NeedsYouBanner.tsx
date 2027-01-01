import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ApprovalRequest } from '@forge/protocol';
import { Check, Terminal, X } from 'lucide-react';
import { api } from '../lib/api.ts';
import { focusNeedsYou } from '../lib/approvals.ts';
import { Badge, Button, Kbd, PathChip, cx } from './ui.tsx';

interface NeedsYouBannerProps {
  /** Approvals something is still waiting on (see useOpenApprovals). */
  open: ApprovalRequest[];
  /** Every known approval, so a decision made on another device is shown here too. */
  all: ApprovalRequest[];
  isViewer: boolean;
  /** Approving a plan starts the mission, so only a host may. The server refuses anyone else. */
  isHost: boolean;
  taskTitle: (taskId: string) => string | undefined;
  onSelectTask?: (taskId: string) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
  /** Phone layout for /join. */
  compact?: boolean;
}

type Outcome = { approval: ApprovalRequest; decision: 'approved' | 'denied'; by: string | null };

/** How long a decided row stays put. Gives feedback, and stops a double-click landing on the next request. */
const OUTCOME_MS = 1400;

function waited(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export const NeedsYouBanner: React.FC<NeedsYouBannerProps> = ({ open, all, isViewer, isHost, taskTitle, onSelectTask, notify, compact = false }) => {
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<Record<string, 'approved' | 'denied'>>({});
  const [now, setNow] = useState(() => Date.now());
  const sectionRef = useRef<HTMLElement>(null);
  const settledIds = useRef<Set<string>>(new Set());

  const settle = (outcome: Outcome) => {
    if (settledIds.current.has(outcome.approval.id)) return;
    settledIds.current.add(outcome.approval.id);
    setOutcomes((cur) => [...cur, outcome]);
    window.setTimeout(() => setOutcomes((cur) => cur.filter((o) => o.approval.id !== outcome.approval.id)), OUTCOME_MS);
  };

  // Someone else in the room answered: show who, instead of the row silently vanishing.
  const prevOpenIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const a of all) {
      if (prevOpenIds.current.has(a.id) && (a.status === 'approved' || a.status === 'denied')) {
        settle({ approval: a, decision: a.status, by: a.decidedBy });
      }
    }
    prevOpenIds.current = new Set(open.map((a) => a.id));
  }, [open, all]);

  const rows = useMemo(() => {
    const byId = new Map(open.filter((a) => !settledIds.current.has(a.id)).map((a) => [a.id, a]));
    for (const o of outcomes) byId.set(o.approval.id, o.approval);
    return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
  }, [open, outcomes]);

  const waiting = rows.filter((a) => !outcomes.some((o) => o.approval.id === a.id));
  const agentCount = waiting.filter((a) => a.kind !== 'plan').length;
  const visible = rows.length > 0;

  useEffect(() => {
    if (!waiting.length) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [waiting.length]);

  // Reach people who have the tab in the background.
  useEffect(() => {
    if (!waiting.length) return;
    const original = document.title;
    document.title = `(${waiting.length}) Needs you · FORGE`;
    return () => {
      document.title = original;
    };
  }, [waiting.length]);

  // Modals open below the banner rather than underneath it.
  useLayoutEffect(() => {
    const el = sectionRef.current;
    if (compact || !visible || !el) return;
    const root = document.documentElement;
    const sync = () => root.style.setProperty('--needs-h', `${el.offsetHeight}px`);
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--needs-h');
    };
  }, [compact, visible]);

  // N jumps to the request; approving still takes a deliberate Enter.
  useEffect(() => {
    if (compact || !visible) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.key.toLowerCase() !== 'n') return;
      if (focusNeedsYou()) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [compact, visible]);

  const decide = async (approval: ApprovalRequest, decision: 'approved' | 'denied') => {
    setBusy((cur) => ({ ...cur, [approval.id]: decision }));
    try {
      await api.decideApproval(approval.id, { decision, note: notes[approval.id]?.trim() || undefined });
      if (noteFor === approval.id) setNoteFor(null);
      settle({ approval, decision, by: null });
      // The clicked button is gone; keep keyboard users in the banner, next to any other request.
      window.requestAnimationFrame(() => {
        if (document.activeElement === document.body) sectionRef.current?.focus();
      });
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setBusy(({ [approval.id]: _done, ...rest }) => rest);
    }
  };

  const heading = agentCount
    ? `${agentCount} ${agentCount === 1 ? 'agent is' : 'agents are'} paused, waiting for you`
    : waiting.length
      ? 'A plan is ready for you'
      : 'Decision sent';

  return (
    <>
      <span className="sr-only" role="alert">
        {waiting.length > 0 ? heading : ''}
      </span>
      {visible && (
        <section
          ref={sectionRef}
          data-needs-you
          tabIndex={-1}
          aria-label="Needs you"
          className={cx(
            'relative shrink-0 border-needs bg-[color-mix(in_oklab,var(--color-needs)_16%,var(--color-surface))] outline-none',
            compact ? 'rounded-lg border' : 'z-[55] border-b-2',
          )}
        >
          <div className={cx('flex flex-col gap-2.5', compact ? 'p-3' : 'px-4 py-3 sm:px-6')}>
            <div className="flex items-center gap-2.5">
              {waiting.length > 0 && <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-needs animate-needs-ring" aria-hidden="true" />}
              <h2 className="headline text-[24px] leading-none text-fg">{heading}</h2>
              {isViewer ? (
                <Badge tone="neutral" className="ml-auto">
                  Read-only viewer
                </Badge>
              ) : (
                !compact &&
                waiting.length > 0 && (
                  <span className="ml-auto text-[13px] text-fg-muted max-md:hidden">
                    Press <Kbd>N</Kbd> then <Kbd>Enter</Kbd> to approve
                  </span>
                )
              )}
            </div>

            <ul className={cx('flex flex-col gap-2', 'overflow-y-auto', compact ? 'max-h-[50vh]' : 'max-h-[38vh]')}>
              {rows.map((a) => {
                const outcome = outcomes.find((o) => o.approval.id === a.id);
                const isPlan = a.kind === 'plan';
                const title = a.taskId ? taskTitle(a.taskId) : undefined;
                const showNote = noteFor === a.id && !outcome;
                return (
                  <li
                    key={a.id}
                    className={cx(
                      'rounded-md border bg-surface px-3.5 py-2.5',
                      outcome ? (outcome.decision === 'approved' ? 'border-ok/50' : 'border-bad/50') : 'border-needs/45',
                    )}
                  >
                    <div className={cx('flex gap-3', compact ? 'flex-col' : 'items-center justify-between max-md:flex-col max-md:items-stretch')}>
                      <div className="min-w-0 flex-1 space-y-1.5">
                        {a.command ? (
                          <code className="flex items-start gap-2 mono text-[15px] font-medium leading-snug text-fg">
                            <Terminal className="mt-0.5 h-4 w-4 shrink-0 text-needs" aria-hidden="true" />
                            <span className="max-h-24 min-w-0 overflow-y-auto whitespace-pre-wrap break-all">{a.command}</span>
                          </code>
                        ) : (
                          <p className="text-[15px] font-medium leading-snug text-fg">{a.title}</p>
                        )}
                        {a.targetPath && <PathChip path={a.targetPath} tone="needs" />}
                        <p className="text-[13px] leading-relaxed text-fg-muted">
                          {!isPlan && (
                            <>
                              {a.taskId && onSelectTask && title ? (
                                <button
                                  type="button"
                                  onClick={() => onSelectTask(a.taskId!)}
                                  className="text-fg underline decoration-line-strong underline-offset-2 hover:decoration-fg"
                                >
                                  {title}
                                </button>
                              ) : (
                                <span className="text-fg">{title ?? a.requestedBy}</span>
                              )}
                              {' · '}
                            </>
                          )}
                          {a.description}
                          {!outcome && !isPlan && (
                            <span className="tabular-nums text-needs"> Waiting {waited(now - a.createdAt)}</span>
                          )}
                        </p>
                      </div>

                      {outcome ? (
                        <p
                          className={cx(
                            'flex h-10 shrink-0 items-center gap-2 text-[14px] font-medium',
                            outcome.decision === 'approved' ? 'text-ok' : 'text-bad',
                          )}
                        >
                          {outcome.decision === 'approved' ? <Check className="h-4 w-4" /> : <X className="h-4 w-4" />}
                          {outcome.decision === 'approved' ? 'Approved' : 'Denied'}
                          {outcome.by ? ` by ${outcome.by}` : ''}
                          {isPlan ? '' : outcome.decision === 'approved' ? ', agent continuing' : ', agent will skip it'}
                        </p>
                      ) : (
                        !isViewer && (isHost || (a.kind !== 'plan' && a.kind !== 'merge') ? (
                          <div className="flex shrink-0 items-center gap-2">
                            <Button
                              variant="ghost"
                              className={compact ? 'min-h-[44px]' : 'min-h-[40px]'}
                              aria-expanded={showNote}
                              onClick={() => setNoteFor((cur) => (cur === a.id ? null : a.id))}
                            >
                              Note
                            </Button>
                            <Button
                              variant="danger"
                              className={compact ? 'min-h-[44px] flex-1' : 'min-h-[40px] px-4'}
                              icon={<X className="h-4 w-4" />}
                              busy={busy[a.id] === 'denied'}
                              disabled={Boolean(busy[a.id])}
                              onClick={() => decide(a, 'denied')}
                            >
                              Deny
                            </Button>
                            <Button
                              variant="needs"
                              data-needs-approve
                              className={cx('text-[15px] font-semibold', compact ? 'min-h-[44px] flex-1' : 'min-h-[40px] px-6')}
                              icon={<Check className="h-4 w-4" />}
                              busy={busy[a.id] === 'approved'}
                              disabled={Boolean(busy[a.id])}
                              onClick={() => decide(a, 'approved')}
                            >
                              {isPlan ? 'Approve plan' : 'Approve'}
                            </Button>
                          </div>
                        ) : (
                          <p className="shrink-0 text-[14px] text-fg-muted">Waiting for the host</p>
                        ))
                      )}
                    </div>

                    {showNote && !isViewer && (
                      <input
                        type="text"
                        aria-label="Note for the agent"
                        value={notes[a.id] ?? ''}
                        onChange={(e) => setNotes((prev) => ({ ...prev, [a.id]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key !== 'Escape') return;
                          e.preventDefault();
                          setNoteFor(null);
                          focusNeedsYou();
                        }}
                        placeholder="Optional note, sent back to the agent with your decision"
                        className={cx('field mt-3', compact && 'text-[16px]')}
                        autoFocus
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        </section>
      )}
    </>
  );
};
