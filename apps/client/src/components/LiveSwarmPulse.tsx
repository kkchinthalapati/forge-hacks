import React, { useMemo } from 'react';
import type {
  AgentSession,
  AnchoredComment,
  HandoffRecord,
  Mission,
  Project,
  RoomParticipant,
  Task,
  VerificationReport,
} from '@forge/protocol';
import {
  Activity,
  ArrowRight,
  Clock,
  CheckCircle2,
  AlertCircle,
  Users,
  MessageSquare,
  Shield,
  ShieldCheck,
  ArrowRightLeft,
  Circle,
  CircleDot,
  CircleAlert,
  CircleOff,
} from 'lucide-react';
import {
  agentStateMeta,
  missionStatusMeta,
  relativeTime,
  taskStatusMeta,
  verificationOverallMeta,
} from '../lib/status.ts';
import { cx, Dot, Panel, StatusBadge, ParticipantAvatar, EmptyState } from './ui.tsx';

interface LiveSwarmPulseProps {
  mission: Mission;
  project?: Project | null;
  tasks: Task[];
  sessions: AgentSession[];
  participants: RoomParticipant[];
  verifications: VerificationReport[];
  comments: AnchoredComment[];
  openConflicts: Array<{ taskIds: string[]; kind: string }>;
  pausedTaskIds: ReadonlySet<string>;
  messages: Array<{ id: string; taskId: string | null; fromName: string; kind: string; createdAt: number; body: string }>;
  handoffs: HandoffRecord[];
  selectedTaskId: string | null;
  isViewer: boolean;
  onSelectTask: (id: string) => void;
}

const TONE_MAP: Record<string, string> = {
  ok: 'text-ok',
  run: 'text-run',
  warn: 'text-warn',
  needs: 'text-needs',
  bad: 'text-bad',
  neutral: 'text-fg-muted',
  faint: 'text-fg-faint',
};

function dotColor(tone: string): string {
  return TONE_MAP[tone] ?? 'text-fg-faint';
}

export const LiveSwarmPulse: React.FC<LiveSwarmPulseProps> = ({
  mission,
  project = null,
  tasks,
  sessions = [],
  participants = [],
  verifications = [],
  comments = [],
  openConflicts,
  pausedTaskIds,
  messages = [],
  handoffs = [],
  selectedTaskId,
  isViewer,
  onSelectTask,
}) => {
  const missionMeta = missionStatusMeta(mission.status);
  const taskCount = tasks.length;
  const doneCount = tasks.filter((t) => t.status === 'done').length;
  const liveTasks = tasks.filter((t) => ['running', 'verifying', 'repair'].includes(t.status));
  const reviewTasks = tasks.filter((t) => t.status === 'review');
  const failedTasks = tasks.filter((t) => t.status === 'failed');
  const blockedTasks = tasks.filter((t) => t.status === 'blocked');

  const liveSessions = sessions.filter((s) =>
    ['starting', 'running', 'verifying', 'waiting-input', 'waiting-approval'].includes(s.state),
  );
  const waitingApprovalSessions = liveSessions.filter((s) => s.state === 'waiting-approval');
  const waitingInputSessions = liveSessions.filter((s) => s.state === 'waiting-input');
  const completedSessions = sessions.filter((s) => s.state === 'completed');
  const failedSessions = sessions.filter((s) => s.state === 'failed');
  const stoppedSessions = sessions.filter((s) => s.state === 'stopped');

  const activeParticipants = participants.filter(
    (p) => p.status === 'active' || p.status === 'working',
  );
  const waitingParticipants = participants.filter((p) => p.status === 'waiting');
  const idleParticipants = participants.filter((p) => p.status === 'idle');

  const openApprovals = pausedTaskIds.size;
  const recentHandoffs = handoffs.slice(0, 6);
  const recentMessages = messages
    .filter((m) => m.taskId !== null)
    .slice(0, 6);

  const verificationsByTask = useMemo(() => {
    const map = new Map<string, VerificationReport[]>();
    for (const v of verifications) {
      const list = map.get(v.taskId) ?? [];
      list.push(v);
      map.set(v.taskId, list);
    }
    return map;
  }, [verifications]);

  const taskVerdict = (task: Task) => {
    const list = verificationsByTask.get(task.id) ?? [];
    if (list.length === 0) return null;
    return list[list.length - 1];
  };

  const blocks = useMemo(() => {
    const items: Array<{ label: string; tone: string; count: number; sub?: string }> = [];
    if (failedTasks.length) items.push({ label: 'Failed tasks', tone: 'bad', count: failedTasks.length });
    if (blockedTasks.length) items.push({ label: 'Blocked tasks', tone: 'warn', count: blockedTasks.length });
    if (waitingApprovalSessions.length)
      items.push({ label: 'Awaiting approval', tone: 'needs', count: waitingApprovalSessions.length });
    if (waitingInputSessions.length)
      items.push({ label: 'Awaiting input', tone: 'warn', count: waitingInputSessions.length });
    if (failedSessions.length) items.push({ label: 'Failed sessions', tone: 'bad', count: failedSessions.length });
    if (openApprovals) items.push({ label: 'Pending approvals', tone: 'needs', count: openApprovals });
    if (openConflicts.length) items.push({ label: 'Open conflicts', tone: 'warn', count: openConflicts.length });
    return items;
  }, [
    failedTasks.length,
    blockedTasks.length,
    waitingApprovalSessions.length,
    waitingInputSessions.length,
    failedSessions.length,
    openApprovals,
    openConflicts.length,
  ]);

  const LiveDot = ({ tone, label }: { tone: string; label?: string }) => (
    <span className="inline-flex items-center gap-1.5">
      <CircleDot className={`h-2.5 w-2.5 ${dotColor(tone)}`} />
      {label && <span className={`text-[11px] ${dotColor(tone)}`}>{label}</span>}
    </span>
  );

  return (
    <div className="mx-auto flex max-w-[1100px] flex-col gap-4">
      {/* Mission pulse header */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Activity className="h-4 w-4 text-run" />
          <span className="text-[13px] font-medium text-fg">{mission.title}</span>
          <StatusBadge
            meta={missionMeta}
            className="text-[11px]"
          />
        </div>
        <div className="flex items-center gap-3 text-[11px] text-fg-faint">
          <span className="flex items-center gap-1.5">
            <Clock className="h-3 w-3" />
            {relativeTime(mission.updatedAt)}
          </span>
          <span className="flex items-center gap-1.5">
            <Users className="h-3 w-3" />
            {participants.length} in room
          </span>
        </div>
      </div>

      {/* Dense pulse strip */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-md border border-line bg-surface px-4 py-3 text-[12px]">
        <div className="flex items-center gap-2">
          <LiveDot tone={missionMeta.live ? 'run' : 'neutral'} />
          <span className="text-fg-muted">Mission</span>
          <span className={`font-medium ${TONE_MAP[missionMeta.tone]}`}>{missionMeta.label}</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="flex items-center gap-1.5 text-fg-muted">
            <span className="text-fg-faint">Tasks</span>
            <span className="font-medium text-fg">{taskCount}</span>
          </span>
          {liveTasks.length ? (
            <span className="flex items-center gap-1 text-run">
              <CircleDot className="h-2 w-2" /> {liveTasks.length} live
            </span>
          ) : null}
          {reviewTasks.length ? (
            <span className="flex items-center gap-1 text-ok">
              <CheckCircle2 className="h-2 w-2" /> {reviewTasks.length} ready
            </span>
          ) : null}
          {failedTasks.length ? (
            <span className="flex items-center gap-1 text-bad">
              <AlertCircle className="h-2 w-2" /> {failedTasks.length} failed
            </span>
          ) : null}
          {blockedTasks.length ? (
            <span className="flex items-center gap-1 text-warn">
              <CircleAlert className="h-2 w-2" /> {blockedTasks.length} blocked
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-fg-muted">Sessions</span>
          <span className="font-medium text-fg">{sessions.length}</span>
          {liveSessions.length ? (
            <span className="flex items-center gap-1 text-run">
              <CircleDot className="h-2 w-2" /> {liveSessions.length} live
            </span>
          ) : null}
          {completedSessions.length ? (
            <span className="flex items-center gap-1 text-ok">
              <CheckCircle2 className="h-2 w-2" /> {completedSessions.length} done
            </span>
          ) : null}
          {waitingApprovalSessions.length ? (
            <span className="flex items-center gap-1 text-needs">
              <Shield className="h-2 w-2" /> {waitingApprovalSessions.length} needs you
            </span>
          ) : null}
          {failedSessions.length ? (
            <span className="flex items-center gap-1 text-bad">
              <AlertCircle className="h-2 w-2" /> {failedSessions.length} failed
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-fg-muted">People</span>
          <span className="font-medium text-fg">{activeParticipants.length} active</span>
          {waitingParticipants.length ? (
            <span className="flex items-center gap-1 text-needs">
              <CircleDot className="h-2 w-2" /> {waitingParticipants.length} waiting
            </span>
          ) : null}
          {idleParticipants.length ? (
            <span className="flex items-center gap-1 text-warn">
              <CircleAlert className="h-2 w-2" /> {idleParticipants.length} idle
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-fg-muted">Approval</span>
          <span className="font-medium text-fg">{openApprovals}</span>
          {openApprovals ? (
            <span className="text-needs">pending</span>
          ) : (
            <span className="text-ok">cleared</span>
          )}
        </div>
        <div className="flex items-center gap-2 flex-1 justify-end">
          <span className="text-fg-muted">Handoffs</span>
          <span className="font-medium text-fg">{handoffs.length}</span>
          {recentHandoffs.length ? (
            <span className="text-run">recent</span>
          ) : (
            <span className="text-fg-faint">none</span>
          )}
        </div>
      </div>

      {/* Blockers strip */}
      {blocks.length ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-warn/30 bg-warn/5 px-4 py-2 text-[12px]">
          {blocks.map((b) => (
            <span key={b.label} className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 ${TONE_MAP[b.tone]}`}>
              <CircleDot className={`h-2 w-2 ${dotColor(b.tone)}`} />
              <span className="font-medium">{b.label}</span>
              <span className="text-fg-faint">{b.count}</span>
              {b.sub}
            </span>
          ))}
        </div>
      ) : null}

      {/* Two-column: active swarm + mission progress */}
      <div className="flex flex-col gap-4 md:flex-row">
        {/* Active swarm */}
        <div className="flex flex-1 flex-col gap-3 min-w-0">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Users className="h-3.5 w-3.5 text-fg-muted" />
              <span className="text-[12px] font-medium text-fg-muted uppercase tracking-[0.04em]">Active swarm</span>
            </div>
            <span className="text-[11px] text-fg-faint">
              {activeParticipants.length + liveSessions.length} active
            </span>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto rounded-md border border-line bg-surface">
            {/* Active humans */}
            {activeParticipants.length ? (
              <div className="flex flex-wrap items-center gap-2 rounded-md border-b border-line bg-line px-3 py-2">
                <span className="text-[11px] font-medium text-fg-faint uppercase tracking-wide">Humans</span>
                {activeParticipants.map((p) => (
                  <ParticipantAvatar
                    key={p.id}
                    name={p.displayName}
                    kind="human"
                    size="sm"
                    status="active"
                  />
                ))}
              </div>
            ) : null}

            {/* Waiting / idle humans */}
            {(waitingParticipants.length || idleParticipants.length) ? (
              <div className="flex flex-wrap items-center gap-2 rounded-md border-b border-line bg-line px-3 py-2">
                <span className="text-[11px] font-medium text-fg-faint uppercase tracking-wide">
                  {waitingParticipants.length ? 'Waiting' : 'Idle'}
                </span>
                {waitingParticipants.map((p) => (
                  <ParticipantAvatar
                    key={p.id}
                    name={p.displayName}
                    kind="human"
                    size="sm"
                    status="waiting"
                  />
                ))}
                {idleParticipants.map((p) => (
                  <ParticipantAvatar
                    key={p.id}
                    name={p.displayName}
                    kind="human"
                    size="sm"
                    status="idle"
                  />
                ))}
              </div>
            ) : null}

            {/* Active agents */}
            {liveSessions.length ? (
              <div className="flex flex-wrap items-start gap-2">
                {liveSessions.map((s) => {
                  const st = agentStateMeta(s.state);
                  const task = tasks.find((t) => t.id === s.taskId);
                  const isPaused = s.state === 'waiting-approval' || s.state === 'waiting-input';
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => onSelectTask(s.taskId ?? '')}
                      className={cx(
                        'flex min-w-0 flex-1 flex-col rounded-md border px-3 py-2 text-left transition-colors',
                        isPaused ? 'border-needs/40 bg-needs/5' : 'border-line bg-surface hover:bg-raised',
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <ParticipantAvatar
                          name={s.name}
                          kind="agent"
                          color={isPaused ? '#eb8544' : '#539bf5'}
                          status={isPaused ? 'waiting' : 'active'}
                          size="sm"
                        />
                        <span className="min-w-0 flex-1 truncate font-medium text-[12.5px] text-fg">
                          {task?.title ?? s.name}
                        </span>
                        <span className={`shrink-0 text-[11px] ${TONE_MAP[st.tone]}`}>{st.label}</span>
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-fg-faint">
                        <span className="truncate">
                          {s.providerId}
                          {s.branchName ? ` · ${s.branchName}` : ''}
                        </span>
                        <span className="shrink-0 font-mono tabular-nums">
                          {relativeTime(s.startedAt)}
                        </span>
                      </div>
                      {isPaused && (
                        <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-needs">
                          <Shield className="h-3 w-3" />
                          {s.state === 'waiting-approval' ? 'Awaiting approval' : 'Awaiting input'}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="flex flex-1 items-center justify-center text-[12px] text-fg-faint">
                No active agents right now.
              </div>
            )}

            {/* Completed / stopped summary */}
            {(completedSessions.length || failedSessions.length || stoppedSessions.length) && (
              <div className="flex flex-wrap items-center gap-3 rounded-md border-t border-line bg-line px-3 py-2 text-[11px] text-fg-faint">
                {completedSessions.length ? (
                  <span className="flex items-center gap-1.5 text-ok">
                    <CheckCircle2 className="h-3 w-3" /> {completedSessions.length} completed
                  </span>
                ) : null}
                {failedSessions.length ? (
                  <span className="flex items-center gap-1.5 text-bad">
                    <AlertCircle className="h-3 w-3" /> {failedSessions.length} failed
                  </span>
                ) : null}
                {stoppedSessions.length ? (
                  <span className="flex items-center gap-1.5 text-faint">
                    <CircleOff className="h-3 w-3" /> {stoppedSessions.length} stopped
                  </span>
                ) : null}
              </div>
            )}
          </div>
        </div>

        {/* Mission progress */}
        <div className="flex flex-1 flex-col gap-3 min-w-0">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ArrowRight className="h-3.5 w-3.5 text-fg-muted" />
              <span className="text-[12px] font-medium text-fg-muted uppercase tracking-[0.04em]">Mission progress</span>
            </div>
            <span className="text-[11px] text-fg-faint">
              {doneCount}/{taskCount} merged
            </span>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto rounded-md border border-line bg-surface">
            {taskCount === 0 ? (
              <div className="flex flex-1 items-center justify-center text-[12px] text-fg-faint">
                No tasks in this mission yet.
              </div>
            ) : (
              <ol className="flex flex-1 flex-col gap-px">
                {tasks.map((t) => {
                  const meta = taskStatusMeta(t.status);
                  const verdict = taskVerdict(t);
                  const vMeta = verdict ? verificationOverallMeta(verdict.overallStatus, {
                    stale: verdict.stale,
                    signedOff: verdict.signedOff,
                  }) : null;
                  const paused = pausedTaskIds.has(t.id);
                  const conflicted = openConflicts.some((c) => c.taskIds.includes(t.id));
                  const selected = selectedTaskId === t.id;
                  return (
                    <li
                      key={t.id}
                      className={cx(
                        'flex items-stretch transition-colors',
                        selected ? 'bg-raised' : 'hover:bg-raised/60',
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectTask(t.id)}
                        className="flex w-full items-stretch gap-3 rounded-md px-3 py-2 text-left"
                      >
                        <span className="flex shrink-0 flex-col items-center gap-0.5">
                          <Circle className={cx('h-2 w-2', TONE_MAP[meta.tone])} />
                          {paused && <Shield className="h-2 w-2 text-needs" title="Paused on approval" />}
                          {conflicted && <CircleAlert className="h-2 w-2 text-warn" title="Open conflict" />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-[12.5px] font-medium text-fg">{t.title}</span>
                            {t.status ? (
                                <span className={`text-[11px] ${TONE_MAP[taskStatusMeta(t.status).tone]}`}>
                                  {taskStatusMeta(t.status).label.toLowerCase()}
                                </span>
                              ) : null}
                            {paused && <span className="text-[11px] text-needs">paused</span>}
                            {conflicted && <span className="text-[11px] text-warn">conflict</span>}
                            {vMeta && (
                              <span className={`text-[11px] ${TONE_MAP[vMeta.tone]}`}>{vMeta.label}</span>
                            )}
                          </div>
                          <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-fg-faint">
                            <span className="truncate">{t.providerId}</span>
                            <span className="shrink-0 font-mono tabular-nums">
                              {relativeTime(t.updatedAt)}
                            </span>
                          </div>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>

          {/* Recent collaboration */}
          {(recentHandoffs.length > 0 || recentMessages.length > 0) && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-line px-3 py-2 text-[11px]">
              <span className="text-fg-faint uppercase tracking-wide">Recent</span>
              {recentHandoffs.map((h) => {
                const from = participants.find((p) => p.id === h.fromParticipantId);
                const to = participants.find((p) => p.id === h.toParticipantId);
                return (
                  <span key={h.id} className="flex items-center gap-1.5 text-fg-muted">
                    <ArrowRightLeft className="h-3 w-3 text-run" />
                    {from?.displayName ?? h.fromParticipantId} →
                    {to?.displayName ?? h.toParticipantId}
                  </span>
                );
              })}
              {recentMessages.map((m) => (
                <span key={m.id} className="flex items-center gap-1.5 text-fg-muted">
                  <MessageSquare className="h-3 w-3 text-fg-muted" />
                  {m.fromName}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
