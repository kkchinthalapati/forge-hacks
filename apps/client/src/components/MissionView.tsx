import React, { useMemo, useState } from 'react';
import type {
  AgentMessage,
  AgentSession,
  AnchoredComment,
  ConflictRecord,
  HandoffRecord,
  Mission,
  Project,
  ProviderInfo,
  RoomParticipant,
  Task,
  VerificationReport,
} from '@forge/protocol';
import {
  AlertTriangle,
  ArrowRight,
  ArrowRightLeft,
  CheckCircle2,
  ChevronRight,
  CircleDot,
  GitMerge,
  ListChecks,
  Pencil,
  Play,
  Plus,
  Terminal,
} from 'lucide-react';
import { agentStateMeta, EDITABLE_TASK_STATUSES, isSimulatorProvider, providerReadinessMeta, relativeTime, taskStatusMeta } from '../lib/status.ts';
import { nextAction, pipelineCounts, type NavView } from '../lib/workflow.ts';
import { ForgeMark } from './ForgeMark.tsx';
import { MissionReviewTimeline } from './MissionReviewTimeline.tsx';
import { PlanPreviewPanel } from './PlanPreviewPanel.tsx';
import { Badge, Button, Dot, EmptyState, IconButton, Panel, Segmented, SimulatorBadge, StatusBadge, WorktreeNotice, cx } from './ui.tsx';
import { LiveSwarmPulse } from './LiveSwarmPulse.tsx';

interface MissionViewProps {
  mission: Mission;
  project?: Project | null;
  tasks: Task[];
  providers: ProviderInfo[];
  sessions?: AgentSession[];
  participants?: RoomParticipant[];
  verifications?: VerificationReport[];
  comments?: AnchoredComment[];
  openConflicts: ConflictRecord[];
  /** Tasks whose agent is paused on an approval. */
  pausedTaskIds: ReadonlySet<string>;
  messages: AgentMessage[];
  handoffs: HandoffRecord[];
  selectedTaskId: string | null;
  approving: boolean;
  isViewer: boolean;
  onSelectTask: (id: string) => void;
  onEditTask: (task: Task) => void;
  onAddTask: () => void;
  onHandoffTask: (task: Task) => void;
  onApprove: () => void;
  onNavigate: (view: NavView, taskId?: string) => void;
  onFocusNeedsYou: () => void;
  onRefresh?: () => void;
  notify?: (kind: 'ok' | 'err', text: string) => void;
}

export const MissionView: React.FC<MissionViewProps> = ({
  mission,
  project = null,
  tasks,
  providers,
  sessions = [],
  participants = [],
  verifications = [],
  comments = [],
  openConflicts,
  pausedTaskIds,
  messages,
  handoffs,
  selectedTaskId,
  approving,
  isViewer,
  onSelectTask,
  onEditTask,
  onAddTask,
  onHandoffTask,
  onApprove,
  onNavigate,
  onFocusNeedsYou,
  onRefresh,
  notify,
}) => {
  const [missionTab, setMissionTab] = useState<'overview' | 'timeline' | 'pulse'>('overview');
  const action = nextAction(mission, tasks, openConflicts, tasks.filter((t) => pausedTaskIds.has(t.id)).length);
  const counts = pipelineCounts(tasks);
  const planMode = mission.status === 'planning' || mission.status === 'awaiting-approval';
  const canAddTask = !isViewer && mission.status !== 'completed' && mission.status !== 'cancelled';
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;
  const conflictTaskIds = useMemo(() => new Set(openConflicts.flatMap((c) => c.taskIds)), [openConflicts]);

  return (
    <div className="mx-auto flex max-w-[1100px] flex-col gap-5">
      {/* Objective */}
      <MissionBrief mission={mission} />

      {/* Next step */}
      <NextStep
        action={action}
        approving={approving}
        canAddTask={canAddTask}
        isViewer={isViewer}
        onApprove={onApprove}
        onAddTask={onAddTask}
        onNavigate={onNavigate}
        onSelectTask={onSelectTask}
        onFocusNeedsYou={onFocusNeedsYou}
      />

      {/* Safe Plan Preview when planning / awaiting approval */}
      {planMode && tasks.length > 0 && (
        <PlanPreviewPanel
          mission={mission}
          project={project}
          tasks={tasks}
          providers={providers}
          isViewer={isViewer}
          onSelectTask={onSelectTask}
          onEditTask={onEditTask}
          onNavigate={onNavigate}
        />
      )}

      {/* Mode toggle once mission is running/completed */}
      {!planMode && tasks.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Segmented
            label="Mission view"
            value={missionTab}
            onChange={setMissionTab}
            options={[
              { value: 'overview', label: 'Pipeline & tasks' },
              { value: 'timeline', label: 'Review timeline' },
              { value: 'pulse', label: 'Swarm pulse' },
            ]}
          />
        </div>
      )}

      {!planMode && missionTab === 'pulse' ? (
        <LiveSwarmPulse
          mission={mission}
          project={project}
          tasks={tasks}
          sessions={sessions}
          participants={participants}
          verifications={verifications}
          comments={comments}
          openConflicts={openConflicts}
          pausedTaskIds={pausedTaskIds}
          messages={messages}
          handoffs={handoffs}
          selectedTaskId={selectedTaskId}
          isViewer={isViewer}
          onSelectTask={onSelectTask}
        />
      ) : missionTab === 'timeline' ? (
        <MissionReviewTimeline
          mission={mission}
          tasks={tasks}
          providers={providers}
          sessions={sessions}
          verifications={verifications}
          comments={comments}
          handoffs={handoffs}
          isViewer={isViewer}
          onSelectTask={onSelectTask}
          onNavigate={onNavigate}
          onRefresh={onRefresh}
          notify={notify ?? (() => {})}
        />
      ) : (
        <>
          {/* Pipeline */}
          {!planMode && tasks.length > 0 && <Pipeline counts={counts} onNavigate={onNavigate} />}

          {/* Tasks */}
          <Panel
            title={
              <>
                <ListChecks className="h-3.5 w-3.5 text-fg-faint" />
                {planMode ? 'Proposed plan' : 'Tasks'}
                <span className="text-fg-faint">{tasks.length}</span>
              </>
            }
          >
            {tasks.length === 0 ? (
              <div className="p-4">
                <EmptyState
                  title="No tasks yet"
                  body="Add a task to describe a unit of work, the files it owns, and which agent should do it."
                  action={
                    <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={onAddTask}>
                      Add task
                    </Button>
                  }
                />
              </div>
            ) : (
              <ol className="divide-y divide-line">
                {tasks.map((t, i) => {
                  const meta = taskStatusMeta(t.status);
                  const editable = planMode && EDITABLE_TASK_STATUSES.has(t.status);
                  const selected = selectedTaskId === t.id;
                  const deps = t.dependsOn.map((d) => byId.get(d)).filter((d): d is Task => Boolean(d));
                  const conflicted = conflictTaskIds.has(t.id);
                  const isSim = isSimulatorProvider(t.providerId, providers);
                  const provMeta = providerReadinessMeta(providers.find((p) => p.id === t.providerId));
                  const unmergedParentCount = deps.filter((d) => d.status !== 'done').length;
                  return (
                    <li
                      key={t.id}
                      className={cx(
                        'group relative flex items-stretch transition-colors',
                        selected ? 'bg-raised' : 'hover:bg-raised/60',
                      )}
                    >
                      {selected && <span className="absolute inset-y-0 left-0 w-0.5 bg-brand-light" aria-hidden="true" />}
                      <button
                        type="button"
                        onClick={() => onSelectTask(t.id)}
                        aria-pressed={selected}
                        className="flex min-w-0 flex-1 items-start gap-3 px-4 py-3 text-left"
                      >
                        <span className="mt-px w-4 shrink-0 text-right mono text-[11px] tabular-nums text-fg-faint">{i + 1}</span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-[13px] font-medium text-fg">{t.title}</span>
                            {isSim && <SimulatorBadge />}
                            {!isSim && provMeta.readiness === 'needs-auth' && (
                              <Badge tone="needs" className="h-4 px-1 text-[10px]">Needs auth</Badge>
                            )}
                            {t.verificationStale && <Badge tone="bad" className="h-4 px-1 text-[10px]">Stale</Badge>}
                            {t.manualApprovalRequired && <Badge tone="needs" className="h-4 px-1 text-[10px]">Sign-off</Badge>}
                            {!planMode && unmergedParentCount > 0 && t.status !== 'done' && (
                              <Badge tone="warn" className="h-4 px-1 text-[10px]">
                                Waits for {unmergedParentCount} merge{unmergedParentCount === 1 ? '' : 's'}
                              </Badge>
                            )}
                            {t.priority !== 'normal' && t.priority !== 'low' && (
                              <Badge tone={t.priority === 'urgent' ? 'bad' : 'warn'} className="h-4 px-1 text-[10px]">
                                {t.priority}
                              </Badge>
                            )}
                            {conflicted && (
                              <span title="Involved in an open conflict" className="text-warn">
                                <AlertTriangle className="h-3.5 w-3.5" />
                              </span>
                            )}
                          </div>
                          {planMode && t.description && t.description !== t.title && (
                            <p className="mt-0.5 line-clamp-1 text-[12px] text-fg-subtle">{t.description}</p>
                          )}
                          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-fg-subtle">
                            <span className="mono text-[11px] text-fg-muted">
                              {t.ownedPaths.length ? t.ownedPaths.join('  ') : <span className="text-warn">no file scope</span>}
                            </span>
                            {deps.length > 0 && (
                              <span className="flex items-center gap-1">
                                <span className="text-fg-faint">after merge of</span>
                                {deps.map((d) => d.title).join(', ')}
                              </span>
                            )}
                            {!planMode && t.attempts > 1 && (
                              <span className="text-warn">attempt {t.attempts}/{t.maxAttempts}</span>
                            )}
                            {t.status === 'done' && t.mergedCommit && (
                              <span className="mono text-[11px] text-ok">{t.mergedCommit.slice(0, 7)}</span>
                            )}
                          </div>
                        </div>
                        <div className="flex shrink-0 flex-col items-end gap-1.5">
                          {!planMode && <StatusBadge meta={pausedTaskIds.has(t.id) ? agentStateMeta('waiting-approval') : meta} />}
                          <span className="text-[11px] text-fg-subtle">{providerName(t.providerId)}</span>
                        </div>
                      </button>
                      <div className="flex items-start gap-0.5 py-2.5 pr-3">
                        {!isViewer && (
                          <IconButton
                            label={`Hand off ${t.title}`}
                            className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                            onClick={() => onHandoffTask(t)}
                          >
                            <ArrowRightLeft className="h-3.5 w-3.5" />
                          </IconButton>
                        )}
                        {editable && !isViewer && (
                          <IconButton label={`Edit ${t.title}`} onClick={() => onEditTask(t)}>
                            <Pencil className="h-3.5 w-3.5" />
                          </IconButton>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
            {canAddTask && tasks.length > 0 && (
              <button
                type="button"
                onClick={onAddTask}
                className="flex w-full items-center gap-2 border-t border-line px-4 py-2.5 text-left text-[12.5px] text-fg-subtle transition-colors hover:bg-raised/60 hover:text-fg"
              >
                <Plus className="h-3.5 w-3.5" />
                Add a task to this mission
              </button>
            )}
          </Panel>

          <WorktreeNotice />

          <ActivityFeed messages={messages} handoffs={handoffs} byId={byId} onSelectTask={onSelectTask} />
        </>
      )}
    </div>
  );
};

/* ---------------------------------------------------------------- */

const MissionBrief: React.FC<{ mission: Mission }> = ({ mission }) => {
  const [open, setOpen] = useState(false);
  const criteria = mission.acceptanceCriteria;
  return (
    <div className="border-b border-line pb-4">
      <div className="mb-1.5 text-[12px] font-medium text-brand-light">Mission brief</div>
      <p className="max-w-3xl text-[16px] leading-relaxed text-fg">{mission.objective}</p>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-fg-subtle">
        {criteria.length > 0 && (
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            className="flex items-center gap-1 hover:text-fg"
          >
            <ChevronRight className={cx('h-3.5 w-3.5 transition-transform', open && 'rotate-90')} />
            {criteria.length} acceptance {criteria.length === 1 ? 'criterion' : 'criteria'}
          </button>
        )}
        <span>Up to {mission.maxConcurrent} agents in parallel</span>
        {mission.approvedAt && <span>Approved {relativeTime(mission.approvedAt)}</span>}
      </div>
      {open && (
        <ul className="mt-2.5 space-y-1.5 border-l border-line-strong pl-4">
          {criteria.map((c) => (
            <li key={c.id} className="flex items-start gap-2 text-[12.5px] text-fg-muted">
              {c.status === 'passed' ? (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ok" />
              ) : c.status === 'failed' ? (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-bad" />
              ) : (
                <CircleDot className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-faint" />
              )}
              {c.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

const NextStep: React.FC<{
  action: ReturnType<typeof nextAction>;
  approving: boolean;
  canAddTask: boolean;
  isViewer: boolean;
  onApprove: () => void;
  onAddTask: () => void;
  onNavigate: (view: NavView, taskId?: string) => void;
  onSelectTask: (id: string) => void;
  onFocusNeedsYou: () => void;
}> = ({ action, approving, canAddTask, isViewer, onApprove, onAddTask, onNavigate, onSelectTask, onFocusNeedsYou }) => {
  const accent =
    action.kind === 'needs'
      ? 'border-needs/45 bg-[color-mix(in_oklab,var(--color-needs)_9%,var(--color-surface))]'
      : action.kind === 'approve' || action.kind === 'conflicts'
        ? 'border-warn/40 bg-[color-mix(in_oklab,var(--color-warn)_9%,var(--color-surface))]'
        : action.kind === 'merge' || action.kind === 'done'
          ? 'border-ok/40 bg-[color-mix(in_oklab,var(--color-ok)_9%,var(--color-surface))]'
          : action.kind === 'attention'
            ? 'border-bad/40 bg-[color-mix(in_oklab,var(--color-bad)_9%,var(--color-surface))]'
            : action.kind === 'watch'
              ? 'border-run/40 bg-[color-mix(in_oklab,var(--color-run)_9%,var(--color-surface))]'
              : 'border-line bg-surface';

  let cta: React.ReactNode = null;
  switch (action.kind) {
    case 'needs':
      cta = !isViewer && (
        <Button variant="needs" onClick={onFocusNeedsYou}>
          Go to request
        </Button>
      );
      break;
    case 'approve':
      cta = !isViewer ? (
        <>
          {canAddTask && (
            <Button variant="ghost" icon={<Plus className="h-3.5 w-3.5" />} onClick={onAddTask}>
              Add task
            </Button>
          )}
          <Button variant="primary" icon={<Play className="h-3.5 w-3.5" />} busy={approving} onClick={onApprove}>
            Approve plan &amp; start agents
          </Button>
        </>
      ) : (
        <Badge tone="neutral">Waiting for editor approval</Badge>
      );
      break;
    case 'conflicts':
      cta = (
        <Button variant="secondary" onClick={() => onNavigate('conflicts')}>
          Resolve conflicts <ArrowRight className="h-3.5 w-3.5" />
        </Button>
      );
      break;
    case 'merge':
      cta = (
        <Button variant="primary" icon={<GitMerge className="h-3.5 w-3.5" />} onClick={() => onNavigate('review', action.taskId)}>
          Review &amp; merge
        </Button>
      );
      break;
    case 'attention':
      cta = (
        <Button variant="secondary" onClick={() => onSelectTask(action.taskId)}>
          Open task <ArrowRight className="h-3.5 w-3.5" />
        </Button>
      );
      break;
    case 'watch':
      cta = (
        <Button variant="secondary" icon={<Terminal className="h-3.5 w-3.5" />} onClick={() => onNavigate('fleet')}>
          Watch live output
        </Button>
      );
      break;
    case 'empty':
      cta = (
        <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={onAddTask}>
          Add task
        </Button>
      );
      break;
    default:
      break;
  }

  return (
    <div className={cx('flex flex-wrap items-center justify-between gap-4 rounded-lg border px-5 py-4', accent)}>
      {action.kind === 'done' && <ForgeMark size={56} className="animate-strike" />}
      <div className="min-w-0 flex-1 basis-64">
        <div className="text-[12px] font-medium text-fg-subtle">{action.kind === 'done' ? 'Verified and merged' : 'Next step'}</div>
        <h3 className="headline mt-0.5 text-[20px] leading-tight text-fg">{action.title}</h3>
        <p className="mt-1 max-w-2xl text-[12.5px] leading-relaxed text-fg-muted">{action.body}</p>
      </div>
      {cta && <div className="flex shrink-0 items-center gap-2">{cta}</div>}
    </div>
  );
};

const Pipeline: React.FC<{ counts: ReturnType<typeof pipelineCounts>; onNavigate: (v: NavView) => void }> = ({
  counts,
  onNavigate,
}) => {
  const stages: Array<{ key: string; label: string; value: number; tone: 'neutral' | 'run' | 'ok' | 'bad'; live?: boolean; view?: NavView }> = [
    { key: 'queued', label: 'Queued', value: counts.waiting, tone: 'neutral', view: 'graph' },
    { key: 'running', label: 'Running', value: counts.running, tone: 'run', live: counts.running > 0, view: 'fleet' },
    { key: 'verifying', label: 'Verifying', value: counts.verifying, tone: 'run', live: counts.verifying > 0, view: 'review' },
    { key: 'ready', label: 'Ready to merge', value: counts.ready, tone: 'ok', view: 'review' },
    { key: 'merged', label: 'Merged', value: counts.merged, tone: 'ok', view: 'review' },
  ];
  if (counts.attention) stages.push({ key: 'attention', label: 'Needs attention', value: counts.attention, tone: 'bad', view: 'graph' });

  const done = counts.merged;
  const pct = counts.total ? Math.round((done / counts.total) * 100) : 0;

  return (
    <div className="rounded-lg border border-line bg-surface">
      <div className="grid grid-cols-2 divide-line sm:grid-cols-3 lg:flex lg:divide-x">
        {stages.map((s) => (
          <button
            key={s.key}
            type="button"
            onClick={() => s.view && onNavigate(s.view)}
            className="flex flex-1 flex-col gap-1 px-4 py-3 text-left transition-colors hover:bg-raised/60"
          >
            <span className="flex items-center gap-1.5 text-[11.5px] text-fg-subtle">
              <Dot tone={s.value ? s.tone : 'faint'} live={s.live} />
              {s.label}
            </span>
            <span className={cx('headline text-[26px] leading-none tabular-nums', s.value ? 'text-fg' : 'text-fg-faint')}>{s.value}</span>
          </button>
        ))}
      </div>
      <div className="flex items-center gap-3 border-t border-line px-4 py-2">
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-hover" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Merged">
          <div className="temper h-full rounded-full transition-[clip-path] duration-500" style={{ clipPath: `inset(0 ${100 - pct}% 0 0 round 99px)` }} />
        </div>
        <span className="mono text-[11px] tabular-nums text-fg-subtle">
          {done}/{counts.total} merged
        </span>
      </div>
    </div>
  );
};

const kindTone: Record<AgentMessage['kind'], 'neutral' | 'run' | 'ok' | 'warn' | 'bad' | 'faint'> = {
  message: 'faint',
  discovery: 'run',
  blocker: 'bad',
  handoff: 'neutral',
  report: 'neutral',
  verification: 'ok',
  approval: 'warn',
};

function messageTone(m: AgentMessage) {
  if (m.kind === 'verification' || m.kind === 'report') {
    if (/\bFAIL(ED)?\b/i.test(m.body)) return 'bad' as const;
    if (/\bPASS(ED)?\b/i.test(m.body)) return 'ok' as const;
  }
  return kindTone[m.kind];
}

const ActivityFeed: React.FC<{
  messages: AgentMessage[];
  handoffs: HandoffRecord[];
  byId: Map<string, Task>;
  onSelectTask: (id: string) => void;
}> = ({ messages, handoffs, byId, onSelectTask }) => {
  const [showAll, setShowAll] = useState(false);
  const ordered = useMemo(() => {
    const combined: Array<
      | { kind: 'msg'; id: string; createdAt: number; data: AgentMessage }
      | { kind: 'handoff'; id: string; createdAt: number; data: HandoffRecord }
    > = [
      ...messages.map((m) => ({ kind: 'msg' as const, id: `m:${m.id}`, createdAt: m.createdAt, data: m })),
      ...handoffs.map((h) => ({ kind: 'handoff' as const, id: `h:${h.id}`, createdAt: h.createdAt, data: h })),
    ];
    return combined.sort((a, b) => b.createdAt - a.createdAt);
  }, [messages, handoffs]);
  const visible = showAll ? ordered : ordered.slice(0, 10);
  return (
    <Panel
      title={
        <>
          Room &amp; Activity <span className="text-fg-faint">{ordered.length || ''}</span>
        </>
      }
    >
      {ordered.length === 0 ? (
        <p className="px-4 py-6 text-center text-[12.5px] text-fg-faint">
          Messages, handoffs, and verifier reports will appear here as the mission runs.
        </p>
      ) : (
        <>
          <ul className="divide-y divide-line">
            {visible.map((entry) => {
              if (entry.kind === 'handoff') {
                const h = entry.data;
                const task = h.taskId ? byId.get(h.taskId) : undefined;
                return (
                  <li key={entry.id} className="flex gap-3 bg-run/[0.03] px-4 py-2.5">
                    <ArrowRightLeft className="mt-0.5 h-3.5 w-3.5 shrink-0 text-run" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-2 text-[12px]">
                        <Badge tone="run" className="h-[18px] text-[10px]">
                          Baton handoff
                        </Badge>
                        <span className="font-medium text-fg">{h.fromName}</span>
                        <span className="text-fg-faint">→</span>
                        <span className="font-medium text-fg">{h.toName}</span>
                        {task && (
                          <button
                            type="button"
                            onClick={() => onSelectTask(task.id)}
                            className="truncate text-fg-subtle underline decoration-line-strong underline-offset-2 hover:text-fg"
                          >
                            {task.title}
                          </button>
                        )}
                        <span className="ml-auto shrink-0 text-[11px] text-fg-faint">{relativeTime(h.createdAt)}</span>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-fg-muted">{h.summary}</p>
                      {h.branchName && <p className="mt-0.5 mono text-[11px] text-fg-faint">branch {h.branchName}</p>}
                    </div>
                  </li>
                );
              }
              const m = entry.data;
              const task = m.taskId ? byId.get(m.taskId) : undefined;
              return (
                <li key={entry.id} className="flex gap-3 px-4 py-2.5">
                  <Dot tone={messageTone(m)} className="mt-[7px]" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2 text-[12px]">
                      <span className="font-medium text-fg">{m.fromName}</span>
                      <span className="text-fg-faint">{m.kind}</span>
                      {task && (
                        <button
                          type="button"
                          onClick={() => onSelectTask(task.id)}
                          className="truncate text-fg-subtle underline decoration-line-strong underline-offset-2 hover:text-fg"
                        >
                          {task.title}
                        </button>
                      )}
                      <span className="ml-auto shrink-0 text-[11px] text-fg-faint">{relativeTime(m.createdAt)}</span>
                    </div>
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-fg-muted">{m.body}</p>
                  </div>
                </li>
              );
            })}
          </ul>
          {ordered.length > 10 && (
            <button
              type="button"
              onClick={() => setShowAll((s) => !s)}
              className="w-full border-t border-line px-4 py-2 text-[12px] text-fg-subtle hover:bg-raised/60 hover:text-fg"
            >
              {showAll ? 'Show less' : `Show all ${ordered.length}`}
            </button>
          )}
        </>
      )}
    </Panel>
  );
};
