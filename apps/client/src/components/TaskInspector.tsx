import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentMessage, AgentSession, CheckStatus, Mission, ProviderInfo, RoomParticipant, Task, VerificationReport } from '@forge/protocol';
import { AlertTriangle, ArrowRightLeft, CheckCircle2, CircleDot, FileDiff, Pencil, RotateCcw, Send, Square, Terminal, X, XCircle } from 'lucide-react';
import { api } from '../lib/api.ts';
import { buildMentionItems } from '../lib/mentions.ts';
import {
  checkStatusMeta,
  EDITABLE_TASK_STATUSES,
  isSimulatorProvider,
  providerReadinessMeta,
  relativeTime,
  shortId,
  taskStatusMeta,
  truncateHash,
  verificationOverallMeta,
} from '../lib/status.ts';
import type { NavView } from '../lib/workflow.ts';
import { MentionInput } from './MentionInput.tsx';
import { Badge, Button, Dot, IconButton, PathChip, ReadinessBadge, SimulatorBadge, StatusBadge, cx } from './ui.tsx';

interface TaskInspectorProps {
  task: Task;
  mission: Mission | null;
  allTasks: Task[];
  providers: ProviderInfo[];
  sessions: AgentSession[];
  participants: RoomParticipant[];
  messages: AgentMessage[];
  report: VerificationReport | null;
  liveChecks: Array<{ checkName: string; status: CheckStatus | 'running' }>;
  isViewer: boolean;
  onClose: () => void;
  onEdit: (task: Task) => void;
  onHandoff: (task: Task) => void;
  onNavigate: (view: NavView, taskId?: string) => void;
  onSelectTask: (id: string) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

const Section: React.FC<{ label: string; children: React.ReactNode; className?: string }> = ({ label, children, className }) => (
  <section className={cx('border-t border-line px-4 py-3.5', className)}>
    <h4 className="mb-2 text-[11px] font-medium uppercase tracking-[0.06em] text-fg-faint">{label}</h4>
    {children}
  </section>
);

export const TaskInspector: React.FC<TaskInspectorProps> = ({
  task,
  mission,
  allTasks,
  providers,
  sessions,
  participants,
  messages,
  report,
  liveChecks,
  isViewer,
  onClose,
  onEdit,
  onHandoff,
  onNavigate,
  onSelectTask,
  notify,
}) => {
  const asideRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const aside = asideRef.current;
    return () => {
      // By now React has detached the panel, so focus that was inside it has fallen back to <body>.
      if (document.activeElement === document.body || aside?.contains(document.activeElement)) opener?.focus?.();
    };
  }, []);

  const [msg, setMsg] = useState('');
  const [sending, setSending] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const meta = taskStatusMeta(task.status);
  const planMode = mission?.status === 'planning' || mission?.status === 'awaiting-approval';
  const editable = !isViewer && planMode && EDITABLE_TASK_STATUSES.has(task.status);
  const providerLocked = isViewer || ['running', 'verifying', 'repair', 'review', 'done'].includes(task.status);
  const selectedProvider = providers.find((p) => p.id === task.providerId);
  const isSim = isSimulatorProvider(task.providerId, providers);
  const latestSession = sessions
    .filter((s) => s.taskId === task.id || s.id === task.sessionId)
    .sort((a, b) => b.startedAt - a.startedAt)[0];
  const isStale = Boolean(task.verificationStale || report?.stale);
  const overallMeta = report
    ? verificationOverallMeta(report.overallStatus, { stale: isStale, signedOff: Boolean(report.manualSignedOffAt) })
    : null;
  const deps = task.dependsOn.map((id) => allTasks.find((t) => t.id === id)).filter((t): t is Task => Boolean(t));
  const dependents = allTasks.filter((t) => t.dependsOn.includes(task.id));
  const taskMessages = messages.filter((m) => m.taskId === task.id).slice(-6).reverse();
  const canMessage = !isViewer && !['done', 'cancelled'].includes(task.status) && !planMode;
  const mentionItems = useMemo(() => buildMentionItems(sessions, participants, allTasks), [sessions, participants, allTasks]);

  const recover = async () => {
    if (!latestSession) return;
    setRecovering(true);
    try {
      const res = await api.recoverSession(latestSession.id);
      if (res.recovered) notify('ok', 'Session recovered.');
      else notify('err', res.reason ?? 'Could not recover session automatically.');
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setRecovering(false);
    }
  };

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!msg.trim()) return;
    setSending(true);
    try {
      await api.sendMessage({
        projectId: task.projectId,
        missionId: task.missionId,
        taskId: task.id,
        toTarget: task.sessionId ?? task.id,
        kind: 'message',
        body: msg.trim(),
      });
      setMsg('');
      notify('ok', 'Guidance sent. The agent sees it in its inbox.');
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setSending(false);
    }
  };

  return (
    <aside
      ref={asideRef}
      data-inspector
      className="fixed inset-y-0 right-0 z-30 flex w-full max-w-[360px] shrink-0 flex-col border-l border-line bg-surface shadow-2xl lg:static lg:z-auto lg:w-[340px] lg:max-w-none lg:shadow-none"
      aria-label="Task details"
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 px-4">
        <span className="mono text-[11px] text-fg-faint">task {shortId(task.id)}</span>
        <div className="flex items-center gap-0.5">
          {editable && (
            <IconButton label="Edit task" onClick={() => onEdit(task)}>
              <Pencil className="h-3.5 w-3.5" />
            </IconButton>
          )}
          <IconButton label="Close details" onClick={onClose}>
            <X className="h-4 w-4" />
          </IconButton>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="px-4 pb-4">
          <h3 className="text-[14px] font-semibold leading-snug text-fg">{task.title}</h3>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <StatusBadge meta={meta} />
            {isSim && <SimulatorBadge />}
            {isStale && <Badge tone="bad">Stale evidence</Badge>}
            {task.attempts > 0 && (
              <span className="mono text-[11px] text-fg-subtle">
                attempt {task.attempts}/{task.maxAttempts}
              </span>
            )}
          </div>
          <p className="mt-2 text-[12px] text-fg-subtle">{meta.hint}</p>
          {task.description && task.description !== task.title && (
            <p className="mt-3 whitespace-pre-wrap text-[12.5px] leading-relaxed text-fg-muted">{task.description}</p>
          )}

          {/* Primary actions */}
          <div className="mt-4 flex flex-wrap gap-2">
            {editable && (
              <Button size="sm" variant="secondary" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => onEdit(task)}>
                Edit task
              </Button>
            )}
            {task.worktreeName && (
              <Button
                size="sm"
                variant={task.status === 'review' ? 'primary' : 'secondary'}
                icon={<FileDiff className="h-3.5 w-3.5" />}
                onClick={() => onNavigate('review', task.id)}
              >
                {task.status === 'review' ? 'Review & merge' : 'Diff & checks'}
              </Button>
            )}
            {task.sessionId && (
              <Button size="sm" variant="ghost" icon={<Terminal className="h-3.5 w-3.5" />} onClick={() => onNavigate('fleet', task.id)}>
                Output
              </Button>
            )}
            {!isViewer && (
              <Button size="sm" variant="secondary" icon={<ArrowRightLeft className="h-3.5 w-3.5" />} onClick={() => onHandoff(task)}>
                Handoff
              </Button>
            )}
            {!isViewer && (task.status === 'failed' || task.status === 'blocked' || task.status === 'cancelled') && (
              <Button
                size="sm"
                variant="secondary"
                icon={<RotateCcw className="h-3.5 w-3.5" />}
                onClick={() => api.retryTask(task.id).then(() => notify('ok', 'Task re-queued.')).catch((e: Error) => notify('err', e.message))}
              >
                Retry
              </Button>
            )}
            {!isViewer && task.status === 'running' && (
              <Button
                size="sm"
                variant="danger"
                icon={<Square className="h-3 w-3" />}
                onClick={() => api.stopTask(task.id).then(() => notify('ok', 'Stop requested.')).catch((e: Error) => notify('err', e.message))}
              >
                Stop
              </Button>
            )}
            {!isViewer && latestSession?.state === 'stopped' && task.status !== 'done' && (
              <Button
                size="sm"
                variant="secondary"
                icon={<RotateCcw className="h-3 w-3" />}
                busy={recovering}
                onClick={recover}
              >
                Recover session
              </Button>
            )}
          </div>
        </div>

        {task.error && (
          <div className="mx-4 mb-4 flex gap-2 rounded-md border border-bad/25 bg-bad/[0.07] p-3 text-[12px] leading-relaxed text-fg-muted">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-bad" />
            <span className="break-words">{task.error}</span>
          </div>
        )}

        {task.summary && (
          <Section label="Agent summary">
            <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-fg-muted">{task.summary}</p>
          </Section>
        )}

        <Section label="Agent">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-[12px] text-fg-muted">{selectedProvider?.name ?? task.providerId}</span>
            <ReadinessBadge provider={selectedProvider} />
          </div>
          <select
            aria-label="Agent provider"
            className="field h-8 py-1"
            value={task.providerId}
            disabled={providerLocked}
            onChange={(e) =>
              api
                .updateTask(task.id, { providerId: e.target.value })
                .then(() => notify('ok', 'Agent updated.'))
                .catch((err: Error) => notify('err', err.message))
            }
          >
            {providers.map((p) => {
              const rm = providerReadinessMeta(p);
              return (
                <option key={p.id} value={p.id}>
                  {p.name} — {rm.label}
                </option>
              );
            })}
          </select>
          {isSim && (
            <p className="mt-1.5 text-[11.5px] text-warn">
              SIMULATED provider — runs scripted demo output, not real AI execution.
            </p>
          )}
          {providerLocked && <p className="mt-1.5 text-[11.5px] text-fg-subtle">Locked once an agent has started work on this task.</p>}
        </Section>

        <Section label="Owned files">
          {task.ownedPaths.length ? (
            <div className="flex flex-wrap gap-1.5">
              {task.ownedPaths.map((p) => (
                <PathChip key={p} path={p} />
              ))}
            </div>
          ) : (
            <p className="text-[12px] text-warn">No file scope — any change will fail the scope check.</p>
          )}
        </Section>

        {(deps.length > 0 || dependents.length > 0) && (
          <Section label="Dependencies">
            <ul className="space-y-1.5 text-[12.5px]">
              {deps.map((d) => (
                <DepRow key={d.id} prefix="Waits for" task={d} onSelect={onSelectTask} />
              ))}
              {dependents.map((d) => (
                <DepRow key={d.id} prefix="Unblocks" task={d} onSelect={onSelectTask} />
              ))}
            </ul>
          </Section>
        )}

        {task.acceptanceCriteria.length > 0 && (
          <Section label="Acceptance criteria">
            <ul className="space-y-1.5">
              {task.acceptanceCriteria.map((c) => (
                <li key={c.id} className="flex items-start gap-2 text-[12.5px] text-fg-muted">
                  {c.status === 'passed' ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ok" />
                  ) : c.status === 'failed' ? (
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-bad" />
                  ) : (
                    <CircleDot className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-faint" />
                  )}
                  {c.text}
                </li>
              ))}
            </ul>
          </Section>
        )}

        {liveChecks.length > 0 && task.status === 'verifying' && (
          <Section label="Live verification">
            <ul className="space-y-1.5 text-[12px]">
              {liveChecks.map((lc) => {
                const cm = checkStatusMeta(lc.status);
                return (
                  <li key={lc.checkName} className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 truncate text-fg-muted">
                      <Dot tone={cm.tone} live={lc.status === 'running'} />
                      <span className="truncate">{lc.checkName}</span>
                    </span>
                    <span className="mono text-[10.5px] text-fg-faint">{cm.label}</span>
                  </li>
                );
              })}
            </ul>
          </Section>
        )}

        {report && overallMeta && (
          <Section label="Latest verification">
            <button
              type="button"
              onClick={() => onNavigate('review', task.id)}
              className="flex w-full flex-col gap-1.5 rounded-md border border-line bg-canvas px-3 py-2 text-left text-[12px] hover:border-line-strong"
            >
              <div className="flex items-center justify-between gap-2">
                <Badge tone={overallMeta.tone}>{overallMeta.label}</Badge>
                <span className="text-[11px] text-fg-subtle">{relativeTime(report.completedAt)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 mono text-[11px] text-fg-subtle">
                <span>{report.checks.filter((c) => c.status === 'passed').length}/{report.checks.length} passed</span>
                {report.contentDigest && <span>digest {truncateHash(report.contentDigest, 8)}</span>}
              </div>
            </button>
          </Section>
        )}

        {task.branchName && (
          <Section label="Worktree">
            <dl className="space-y-1 text-[12px]">
              <div className="flex justify-between gap-3">
                <dt className="text-fg-subtle">Branch</dt>
                <dd className="truncate mono text-[11px] text-fg-muted">{task.branchName}</dd>
              </div>
              {task.mergedCommit && (
                <div className="flex justify-between gap-3">
                  <dt className="text-fg-subtle">Merged at</dt>
                  <dd className="mono text-[11px] text-ok">{task.mergedCommit.slice(0, 10)}</dd>
                </div>
              )}
            </dl>
          </Section>
        )}

        {taskMessages.length > 0 && (
          <Section label="Recent messages">
            <ul className="space-y-2.5">
              {taskMessages.map((m) => (
                <li key={m.id} className="text-[12px]">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="font-medium text-fg-muted">
                      {m.fromName} <span className="font-normal text-fg-faint">· {m.kind}</span>
                    </span>
                    <span className="shrink-0 text-[11px] text-fg-faint">{relativeTime(m.createdAt)}</span>
                  </div>
                  <p className="mt-0.5 whitespace-pre-wrap break-words leading-relaxed text-fg-subtle">{m.body}</p>
                </li>
              ))}
            </ul>
          </Section>
        )}
      </div>

      {canMessage && (
        <form onSubmit={send} className="shrink-0 border-t border-line p-3">
          <label htmlFor="task-guidance" className="sr-only">
            Send guidance to the agent
          </label>
          <div className="flex gap-1.5">
            <MentionInput
              id="task-guidance"
              value={msg}
              onChange={setMsg}
              items={mentionItems}
              placeholder="Send guidance or @mention…"
              ariaLabel="Send guidance to the agent"
            />
            <Button type="submit" size="md" variant="secondary" busy={sending} disabled={!msg.trim()} aria-label="Send" className="w-8 px-0">
              {!sending && <Send className="h-3.5 w-3.5" />}
            </Button>
          </div>
        </form>
      )}
    </aside>
  );
};

const DepRow: React.FC<{ prefix: string; task: Task; onSelect: (id: string) => void }> = ({ prefix, task, onSelect }) => {
  const meta = taskStatusMeta(task.status);
  return (
    <li className="flex items-center gap-2">
      <span className="w-[62px] shrink-0 text-[11.5px] text-fg-faint">{prefix}</span>
      <button type="button" onClick={() => onSelect(task.id)} className="min-w-0 flex-1 truncate text-left text-fg-muted hover:text-fg">
        {task.title}
      </button>
      <StatusBadge meta={meta} className="h-[18px] text-[10px]" />
    </li>
  );
};
