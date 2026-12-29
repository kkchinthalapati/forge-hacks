import React, { Suspense, lazy, useMemo, useState } from 'react';
import type {
  AgentMessage,
  AgentSession,
  AnchoredComment,
  ConflictRecord,
  HandoffRecord,
  HookEvent,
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
  Pencil,
  Play,
  Plus,
  Terminal,
} from 'lucide-react';
import { conflictKindLabel, EDITABLE_TASK_STATUSES, isSimulatorProvider, providerReadinessMeta, relativeTime} from '../lib/status.ts';
import { nextAction, pipelineCounts, type NavView } from '../lib/workflow.ts';
import { ForgeMark } from './ForgeMark.tsx';
import { Badge, Button, Dot, EmptyState, IconButton, Panel, Segmented, SimulatorBadge, WorktreeNotice, cx } from './ui.tsx';
import { EvidenceButton } from './EvidenceButton.tsx';
import { LiveBoard, NeedsPerson, RoomLanes, type NeedItem } from './LiveSwarmPulse.tsx';

const MissionReviewTimeline = lazy(() => import('./MissionReviewTimeline.tsx').then((m) => ({ default: m.MissionReviewTimeline })));
const PlanPreviewPanel = lazy(() => import('./PlanPreviewPanel.tsx').then((m) => ({ default: m.PlanPreviewPanel })));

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
  hookEvents: HookEvent[];
  liveOutputs: Record<string, string>;
  selfId: string | null;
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
  hookEvents,
  liveOutputs,
  selfId,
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
  const [missionTab, setMissionTab] = useState<'overview' | 'timeline'>('overview');
  const action = nextAction(mission, tasks, openConflicts, tasks.filter((t) => pausedTaskIds.has(t.id)).length);
  const counts = pipelineCounts(tasks);
  const planMode = mission.status === 'planning' || mission.status === 'awaiting-approval';
  const canAddTask = !isViewer && mission.status !== 'completed' && mission.status !== 'cancelled';
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;
  const conflictTaskIds = useMemo(() => new Set(openConflicts.flatMap((c) => c.taskIds)), [openConflicts]);

  const needs: NeedItem[] = [
    ...tasks.filter((t) => pausedTaskIds.has(t.id)).map((t) => ({ key: `p${t.id}`, tone: 'needs' as const, title: t.title, detail: 'Paused for your approval', run: onFocusNeedsYou })),
    ...openConflicts.map((c) => ({ key: `c${c.id}`, tone: 'warn' as const, title: conflictKindLabel(c.kind), detail: c.paths.slice(0, 2).join(', ') || c.summary, run: () => onNavigate('conflicts') })),
    ...tasks
      .filter((t) => t.status === 'failed' || t.status === 'blocked')
      .map((t) => ({ key: `f${t.id}`, tone: 'bad' as const, title: t.title, detail: t.status === 'failed' ? 'Failed, open it to retry or guide' : 'Blocked, open it to see why', run: () => onSelectTask(t.id) })),
    ...tasks
      .filter((t) => t.status === 'review')
      .map((t) => ({
        key: `r${t.id}`,
        tone: t.verificationStale ? ('bad' as const) : ('ok' as const),
        title: t.title,
        detail: t.verificationStale ? 'Evidence is stale, verify again' : t.manualApprovalRequired ? 'Needs your sign-off, then merge' : 'Verified, ready to merge',
        run: () => onNavigate('review', t.id),
      })),
  ];

  return (
    <div className="@container mx-auto flex max-w-[1280px] flex-col gap-6">
      {/* Objective */}
      <MissionBrief
        compact={!planMode}
        mission={mission}
        actions={
          !planMode &&
          tasks.length > 0 && (
            <>
              <Segmented
                label="Mission view"
                value={missionTab}
                onChange={setMissionTab}
                options={[
                  { value: 'overview', label: 'Live board' },
                  { value: 'timeline', label: 'Review timeline' },
                ]}
              />
              <EvidenceButton missionId={mission.id} onError={(m) => notify?.('err', m)} />
            </>
          )
        }
      />

      {/* Next step. The banner above already covers paused agents. */}
      {action.kind !== 'needs' && <NextStep
        action={action}
        approving={approving}
        canAddTask={canAddTask}
        isViewer={isViewer}
        onApprove={onApprove}
        onAddTask={onAddTask}
        onNavigate={onNavigate}
        onSelectTask={onSelectTask}
        onFocusNeedsYou={onFocusNeedsYou}
      />}

      {/* Safe Plan Preview when planning / awaiting approval */}
      {planMode && tasks.length > 0 && (
        <Suspense fallback={null}><PlanPreviewPanel
          mission={mission}
          project={project}
          tasks={tasks}
          providers={providers}
          isViewer={isViewer}
          onSelectTask={onSelectTask}
          onEditTask={onEditTask}
          onNavigate={onNavigate}
        /></Suspense>
      )}

      {!planMode && missionTab === 'timeline' ? (
        <Suspense fallback={<p role="status" className="text-[14px] text-fg-subtle">Loading timeline…</p>}><MissionReviewTimeline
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
        /></Suspense>
      ) : !planMode && tasks.length > 0 ? (
        <>
          <Pipeline counts={counts} onNavigate={onNavigate} />
          <div>
            <LiveBoard
              tasks={tasks}
              providers={providers}
              sessions={sessions}
              verifications={verifications}
              openConflicts={openConflicts}
              pausedTaskIds={pausedTaskIds}
              messages={messages}
              hookEvents={hookEvents}
              liveOutputs={liveOutputs}
              selectedTaskId={selectedTaskId}
              isViewer={isViewer}
              onSelectTask={onSelectTask}
              onHandoffTask={onHandoffTask}
            />
            {canAddTask && (
              <button type="button" onClick={onAddTask} className="flex items-center gap-2 py-3 text-[14px] text-fg-subtle hover:text-fg">
                <Plus className="h-4 w-4" />
                Add a task to this mission
              </button>
            )}
          </div>
          <div className="grid items-start gap-x-10 gap-y-7 @3xl:grid-cols-[minmax(0,1fr)_300px]">
            <ActivityFeed messages={messages} handoffs={handoffs} byId={byId} onSelectTask={onSelectTask} />
            <div className="flex flex-col gap-7 @max-3xl:order-first">
              <NeedsPerson items={needs} running={counts.running + counts.verifying} />
              <RoomLanes participants={participants} handoffs={handoffs} tasks={tasks} selfId={selfId} />
            </div>
          </div>
          <WorktreeNotice />
        </>
      ) : (
        <>
          <Panel
            title={
              <>
                Proposed plan <span className="font-normal text-fg-subtle">{tasks.length}</span>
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
                  const editable = planMode && EDITABLE_TASK_STATUSES.has(t.status);
                  const selected = selectedTaskId === t.id;
                  const deps = t.dependsOn.map((d) => byId.get(d)).filter((d): d is Task => Boolean(d));
                  const conflicted = conflictTaskIds.has(t.id);
                  const isSim = isSimulatorProvider(t.providerId, providers);
                  const provMeta = providerReadinessMeta(providers.find((p) => p.id === t.providerId));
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
                        className="flex min-w-0 flex-1 items-start gap-3 py-3.5 text-left"
                      >
                        <span className="mt-px headline w-5 shrink-0 text-[20px] leading-none tabular-nums text-fg-faint">{i + 1}</span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[16px] font-semibold text-fg">{t.title}</span>
                            {isSim && <SimulatorBadge />}
                            {!isSim && provMeta.readiness === 'needs-auth' && (
                              <Badge tone="needs" className="h-4 px-1 text-[11px]">Needs auth</Badge>
                            )}
                            {t.verificationStale && <Badge tone="bad" className="h-4 px-1 text-[11px]">Stale</Badge>}
                            {t.manualApprovalRequired && <Badge tone="needs" className="h-4 px-1 text-[11px]">Sign-off</Badge>}
                                                        {t.priority !== 'normal' && t.priority !== 'low' && (
                              <Badge tone={t.priority === 'urgent' ? 'bad' : 'warn'} className="h-4 px-1 text-[11px]">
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
                            <p className="mt-0.5 line-clamp-1 text-[13px] text-fg-subtle">{t.description}</p>
                          )}
                          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-fg-subtle">
                            <span className="mono text-[12px] text-fg-muted">
                              {t.ownedPaths.length ? t.ownedPaths.join('  ') : <span className="text-warn">no file scope</span>}
                            </span>
                            {deps.length > 0 && (
                              <span className="flex items-center gap-1">
                                <span className="text-fg-faint">after merge of</span>
                                {deps.map((d) => d.title).join(', ')}
                              </span>
                            )}
                                                                                  </div>
                        </div>
                        <div className="flex shrink-0 flex-col items-end gap-1.5">
                          <span className="text-[12px] text-fg-subtle">{providerName(t.providerId)}</span>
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
                className="flex w-full items-center gap-2 border-t border-line py-3 text-left text-[13.5px] text-fg-subtle transition-colors hover:bg-raised/60 hover:text-fg"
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

const MissionBrief: React.FC<{ mission: Mission; compact: boolean; actions?: React.ReactNode }> = ({ mission, compact, actions }) => {
  const [open, setOpen] = useState(false);
  const criteria = mission.acceptanceCriteria;
  return (
    <header>
      <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-3">
        <h2 className={cx('headline text-balance leading-[1] text-fg', compact ? 'max-w-[40ch] text-[clamp(30px,3.4cqw,40px)]' : 'max-w-[22ch] text-[clamp(32px,5.2cqw,56px)]')}>{mission.title}</h2>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {mission.objective.trim() !== mission.title.trim() && <p className="mt-2.5 max-w-[68ch] text-[16px] leading-relaxed text-fg-muted">{mission.objective}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-[13px] text-fg-subtle">
        {criteria.length > 0 && (
          <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex items-center gap-1 font-medium text-fg underline decoration-line-strong underline-offset-4 hover:decoration-fg">
            {criteria.length} acceptance {criteria.length === 1 ? 'criterion' : 'criteria'}
            <ChevronRight className={cx('h-3.5 w-3.5 transition-transform', open && 'rotate-90')} />
          </button>
        )}
        <span>Up to {mission.maxConcurrent} agents in parallel</span>
        {mission.approvedAt && <span>Approved {relativeTime(mission.approvedAt)}</span>}
      </div>
      {open && (
        <ul className="mt-3 max-w-[68ch] divide-y divide-line border-y border-line">
          {criteria.map((c) => (
            <li key={c.id} className="flex items-start gap-2.5 py-2 text-[14px] text-fg-muted">
              {c.status === 'passed' ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
              ) : c.status === 'failed' ? (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-bad" />
              ) : (
                <CircleDot className="mt-0.5 h-4 w-4 shrink-0 text-fg-faint" />
              )}
              {c.text}
            </li>
          ))}
        </ul>
      )}
    </header>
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
  const tint: Record<typeof action.kind, string> = {
    needs: 'bg-needs/12',
    approve: 'bg-brand/10',
    conflicts: 'border border-line-strong bg-surface',
    merge: 'bg-ok/10',
    done: 'bg-ok/10',
    attention: 'border border-bad/50 bg-surface',
    watch: 'bg-raised',
    empty: 'bg-raised',
  };
    let cta: React.ReactNode = null;
  switch (action.kind) {
    case 'needs':
      cta = !isViewer && (
        <Button variant="secondary" onClick={onFocusNeedsYou}>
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
    <section aria-label="Next step" className={cx('flex flex-wrap items-center justify-between gap-x-8 gap-y-4 rounded-lg px-5 sm:px-6', action.kind === 'watch' ? 'py-3' : 'py-5', tint[action.kind])}>
      {action.kind === 'done' && <ForgeMark size={56} className="animate-strike" />}
      <div className="min-w-0 flex-1 basis-72">
        <h3 className={cx('headline leading-[1.05]', action.kind === 'watch' ? 'text-[20px]' : 'text-[26px]')}>{action.title}</h3>
        <p className={"mt-1 max-w-[80ch] text-[14px] leading-relaxed text-fg-muted"}>{action.body}</p>
      </div>
      {cta && <div className="flex flex-wrap items-center gap-2">{cta}</div>}
    </section>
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
    <div>
      <div className="grid grid-cols-3 gap-x-4 @3xl:flex @3xl:gap-x-6">
        {stages.map((s) => (
          <button
            key={s.key}
            type="button"
            onClick={() => s.view && onNavigate(s.view)}
            className="group flex flex-1 flex-col gap-1.5 border-t border-line-strong py-3 text-left transition-colors hover:border-fg"
          >
            <span className={cx('headline text-[34px] leading-[0.85] @3xl:text-[44px] tabular-nums', s.value ? 'text-fg' : 'text-fg-faint')}>{s.value}</span>
            <span className="flex items-center gap-1.5 text-[13px] text-fg-muted group-hover:text-fg">
              <Dot tone={s.value ? s.tone : 'faint'} live={s.live} />
              {s.label}
            </span>
          </button>
        ))}
      </div>
      <div className="flex items-center gap-3 pt-2">
        <div className="h-1.5 flex-1 overflow-hidden bg-line" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Merged">
          <div className="h-full origin-left bg-brand transition-transform duration-500" style={{ transform: `scaleX(${pct / 100})` }} />
        </div>
        <span className="mono text-[12px] tabular-nums text-fg-subtle">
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
  const visible = showAll ? ordered : ordered.slice(0, 8);
  return (
    <Panel
      title={
        <>
          Room activity <span className="font-normal text-fg-subtle">{ordered.length || ''}</span>
        </>
      }
    >
      {ordered.length === 0 ? (
        <p className="py-4 text-[14px] text-fg-subtle">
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
                  <li key={entry.id} className="flex gap-3 py-3">
                    <ArrowRightLeft className="mt-0.5 h-3.5 w-3.5 shrink-0 text-run" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
                        <span className="font-medium text-fg">{h.fromName}</span>
                        <span className="text-fg-subtle">handed off to</span>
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
                        <span className="ml-auto shrink-0 text-[12px] text-fg-faint">{relativeTime(h.createdAt)}</span>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-fg-muted">{h.summary}</p>
                      {h.branchName && <p className="mt-0.5 mono text-[12px] text-fg-faint">branch {h.branchName}</p>}
                    </div>
                  </li>
                );
              }
              const m = entry.data;
              const task = m.taskId ? byId.get(m.taskId) : undefined;
              return (
                <li key={entry.id} className="flex gap-3 py-3">
                  <Dot tone={messageTone(m)} className="mt-[7px]" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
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
                      <span className="ml-auto shrink-0 text-[12px] text-fg-faint">{relativeTime(m.createdAt)}</span>
                    </div>
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-fg-muted">{m.body}</p>
                  </div>
                </li>
              );
            })}
          </ul>
          {ordered.length > 8 && (
            <button
              type="button"
              onClick={() => setShowAll((s) => !s)}
              className="w-full border-t border-line py-2.5 text-left text-[13px] text-fg-subtle hover:bg-raised/60 hover:text-fg"
            >
              {showAll ? 'Show less' : `Show all ${ordered.length}`}
            </button>
          )}
        </>
      )}
    </Panel>
  );
};
