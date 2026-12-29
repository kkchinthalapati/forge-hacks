import React, { useEffect, useMemo, useState } from 'react';
import type {
  AgentMessage,
  AgentSession,
  ConflictRecord,
  HandoffRecord,
  HookEvent,
  ProviderInfo,
  RoomParticipant,
  Task,
  VerificationReport,
} from '@forge/protocol';
import { ArrowRightLeft } from 'lucide-react';
import { stripAnsi } from '../lib/ansi.ts';
import {
  agentStateMeta,
  duration,
  isSimulatorProvider,
  LIVE_TASK_STATUSES,
  relativeTime,
  roleLabel,
  taskStatusMeta,
  toneClass,
  verificationOverallMeta,
  type StatusMeta,
  type Tone,
} from '../lib/status.ts';
import type { NavView } from '../lib/workflow.ts';
import { navItem } from './shell/nav.ts';
import { Dot, IconButton, ParticipantAvatar, cx } from './ui.tsx';

/** A clock that only ticks while something on screen is counting. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

const STAGES = ['Queued', 'Running', 'Verifying', 'Ready', 'Merged'] as const;

function stageIndex(task: Task): number {
  switch (task.status) {
    case 'running':
    case 'failed':
    case 'blocked':
      return 1;
    case 'verifying':
    case 'repair':
      return 2;
    case 'review':
      return 3;
    case 'done':
      return 4;
    default:
      return 0;
  }
}

const StageTrack: React.FC<{ task: Task; tone: Tone }> = ({ task, tone }) => {
  const at = stageIndex(task);
  return (
    <span className="flex w-full max-w-[150px] gap-[3px]" role="img" aria-label={`Stage ${at + 1} of ${STAGES.length}: ${STAGES[at]}`}>
      {STAGES.map((s, i) => (
        <span key={s} className={cx('h-1.5 flex-1', i < at ? 'bg-fg' : i === at ? toneClass[tone].dot : 'bg-line')} />
      ))}
    </span>
  );
};

/** Last readable line an agent printed. */
function lastLine(output: string | undefined): string | null {
  if (!output) return null;
  const lines = stripAnsi(output.slice(-2000)).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (/[\p{L}\p{N}]/u.test(line)) return line.slice(0, 200);
  }
  return null;
}

interface BoardProps {
  tasks: Task[];
  providers: ProviderInfo[];
  sessions: AgentSession[];
  verifications: VerificationReport[];
  openConflicts: ConflictRecord[];
  pausedTaskIds: ReadonlySet<string>;
  messages: AgentMessage[];
  hookEvents: HookEvent[];
  liveOutputs: Record<string, string>;
  selectedTaskId: string | null;
  isViewer: boolean;
  onSelectTask: (id: string) => void;
  onHandoffTask: (task: Task) => void;
}

/** One line per task: who has it, what it may touch, where it is and what it just did. */
export const LiveBoard: React.FC<BoardProps> = ({
  tasks,
  providers,
  sessions,
  verifications,
  openConflicts,
  pausedTaskIds,
  messages,
  hookEvents,
  liveOutputs,
  selectedTaskId,
  isViewer,
  onSelectTask,
  onHandoffTask,
}) => {
  const live = tasks.some((t) => LIVE_TASK_STATUSES.has(t.status));
  const now = useNow(live);
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  const latest = useMemo(() => {
    const out = new Map<string, { at: number; text: string }>();
    const offer = (taskId: string | null, at: number, text: string) => {
      if (!taskId || !text.trim()) return;
      const cur = out.get(taskId);
      if (!cur || at >= cur.at) out.set(taskId, { at, text: text.trim() });
    };
    for (const m of messages) offer(m.taskId, m.createdAt, m.body.split('\n')[0]!);
    for (const e of hookEvents) offer(e.taskId, e.createdAt, e.command ? `${e.toolName ?? 'Shell'}: ${e.command}` : e.summary);
    return out;
  }, [messages, hookEvents]);

  return (
    <div className="border-t-2 border-fg">
      <div className="hidden gap-5 border-b border-line py-2 text-[12px] font-medium text-fg-subtle @3xl:grid @3xl:grid-cols-[minmax(0,1.5fr)_150px_64px_minmax(0,1fr)_32px]" aria-hidden="true">
        <span>Agent and task</span>
        <span>State</span>
        <span className="text-right">Time</span>
        <span>Latest activity</span>
        <span />
      </div>
      <ol>
        {tasks.map((t) => {
          const taskSessions = sessions.filter((s) => s.id === t.sessionId || s.taskId === t.id).sort((a, b) => b.startedAt - a.startedAt);
          const session = taskSessions.find((s) => s.id === t.sessionId) ?? taskSessions[0];
          const paused = pausedTaskIds.has(t.id);
          const conflicted = openConflicts.some((c) => c.taskIds.includes(t.id));
          const running = LIVE_TASK_STATUSES.has(t.status);
          const meta: StatusMeta = paused
            ? agentStateMeta('waiting-approval')
            : session?.state === 'waiting-input' && t.status === 'running'
              ? agentStateMeta('waiting-input')
              : taskStatusMeta(t.status);
          const report = verifications.find((v) => v.id === t.latestVerificationId) ?? verifications.find((v) => v.taskId === t.id);
          const evidence = report && !running ? verificationOverallMeta(report.overallStatus, { stale: t.verificationStale || report.stale, signedOff: Boolean(report.manualSignedOffAt) }) : null;
          const provider = providers.find((p) => p.id === t.providerId);
          const simulated = isSimulatorProvider(t.providerId, providers);
          const waitingFor = t.dependsOn.map((d) => byId.get(d)).filter((d): d is Task => Boolean(d) && d!.status !== 'done');
          const output = session && running ? lastLine(liveOutputs[session.id] ?? session.outputTail) : null;
          const recorded = latest.get(t.id);
          const activity =
            waitingFor.length && !running && t.status !== 'done' && t.status !== 'review'
              ? `Waits for ${waitingFor.map((d) => d.title).join(', ')} to merge`
              : (t.status === 'failed' || t.status === 'blocked') && t.error
                ? t.error
                : (output ?? recorded?.text ?? (session ? 'Started' : 'Not started yet'));
          const activityAt = output ? session?.lastOutputAt : recorded?.at;
          const elapsed = session ? duration((running ? now : (session.endedAt ?? t.updatedAt)) - session.startedAt) : '';
          const selected = selectedTaskId === t.id;

          return (
            <li
              key={t.id}
              className={cx(
                'group relative grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-5 gap-y-3 border-b border-line py-4 transition-colors @3xl:grid-cols-[minmax(0,1.5fr)_150px_64px_minmax(0,1fr)_32px]',
                paused ? 'bg-needs/10' : selected ? 'bg-hover' : 'hover:bg-raised',
              )}
            >
              <div className="flex min-w-0 gap-3 max-@3xl:col-span-2">
                <ParticipantAvatar
                  name={provider?.name ?? t.providerId}
                  kind="agent"
                  color={`var(--color-${meta.tone === 'neutral' || meta.tone === 'faint' ? 'fg-subtle' : meta.tone})`}
                  className="mt-0.5"
                />
                <div className="min-w-0">
                  <button
                    type="button"
                    onClick={() => onSelectTask(t.id)}
                    aria-pressed={selected}
                    className="block max-w-full text-left text-[16px] font-semibold leading-snug text-fg after:absolute after:inset-0 after:content-['']"
                  >
                    {t.title}
                  </button>
                  <p className="mt-0.5 text-[13px] text-fg-subtle">
                    {provider?.name ?? t.providerId}
                    {simulated && <span className="font-medium text-warn"> · SIMULATED</span>}
                    {t.attempts > 1 && <span className="text-warn"> · attempt {t.attempts} of {t.maxAttempts}</span>}
                    {conflicted && <span className="font-medium text-warn"> · open conflict</span>}
                    {(t.priority === 'high' || t.priority === 'urgent') && <span> · {t.priority} priority</span>}
                  </p>
                  <p className="mt-1 break-words mono text-[12px] leading-relaxed text-fg-muted">
                    {t.ownedPaths.length ? t.ownedPaths.join(', ') : <span className="text-warn">No file scope</span>}
                  </p>
                </div>
              </div>

              <div className="min-w-0 space-y-1.5 max-@3xl:pl-10">
                <p className={cx('flex items-center gap-2 text-[13px] font-semibold', toneClass[meta.tone].text)} title={meta.hint}>
                  <Dot tone={meta.tone} live={meta.live || paused} />
                  {meta.label}
                </p>
                <StageTrack task={t} tone={meta.tone} />
                {evidence && t.status !== 'done' && <p className={cx('text-[12px]', toneClass[evidence.tone].text)}>{evidence.label}</p>}
                {t.status === 'done' && t.mergedCommit && <p className="mono text-[12px] text-fg-subtle">{t.mergedCommit.slice(0, 7)}</p>}
              </div>

              <p className="whitespace-nowrap text-right mono text-[13px] tabular-nums text-fg">{elapsed}</p>

              <div className="min-w-0 max-@3xl:col-span-2 max-@3xl:pl-10">
                <p className={cx('line-clamp-2 break-words text-[13px] leading-relaxed', t.status === 'failed' ? 'text-bad' : 'text-fg-muted', output && 'mono text-[12px]')}>{activity}</p>
                {activityAt ? <p className="mt-0.5 text-[12px] text-fg-faint">{relativeTime(activityAt, Math.max(now, Date.now()))}</p> : null}
              </div>

              {!isViewer && (
                <IconButton
                  label={`Hand off ${t.title}`}
                  className="z-10 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 max-@3xl:hidden"
                  onClick={() => onHandoffTask(t)}
                >
                  <ArrowRightLeft className="h-4 w-4" />
                </IconButton>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
};

export interface NeedItem {
  key: string;
  tone: Tone;
  title: string;
  detail: string;
  run: () => void;
}

/** Everything in the mission only a person can move forward, most urgent first. */
export const NeedsPerson: React.FC<{ items: NeedItem[]; running: number }> = ({ items, running }) => (
  <section className="border-t-2 border-fg" aria-label="Waiting on a person">
    <h3 className="py-2.5 text-[14px] font-semibold text-fg">
      Waiting on a person {items.length > 0 && <span className="font-normal text-fg-subtle">{items.length}</span>}
    </h3>
    {items.length === 0 ? (
      <p className="border-t border-line py-3 text-[13px] leading-relaxed text-fg-subtle">
        {running ? 'Nothing right now. Agents are working and will stop here when they need a decision.' : 'Nothing right now.'}
      </p>
    ) : (
      <ul>
        {items.map((item) => (
          <li key={item.key} className="border-t border-line">
            <button type="button" onClick={item.run} className="group flex w-full items-start gap-2.5 py-2.5 text-left">
              <Dot tone={item.tone} className="mt-[6px]" />
              <span className="min-w-0">
                <span className="block text-[14px] font-medium leading-snug text-fg underline decoration-transparent underline-offset-2 group-hover:decoration-fg">{item.title}</span>
                <span className="block text-[13px] text-fg-subtle">{item.detail}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    )}
  </section>
);

/** Who is here and what they are looking at. */
export const RoomLanes: React.FC<{
  participants: RoomParticipant[];
  handoffs: HandoffRecord[];
  tasks: Task[];
  selfId: string | null;
}> = ({ participants, handoffs, tasks, selfId }) => {
  const title = (id: string | null) => tasks.find((t) => t.id === id)?.title;
  const people = participants.filter((p) => p.kind === 'human');
  const last = handoffs[0];
  return (
    <section className="border-t-2 border-fg" aria-label="In the room">
      <h3 className="py-2.5 text-[14px] font-semibold text-fg">
        In the room <span className="font-normal text-fg-subtle">{people.length}</span>
      </h3>
      <ul>
        {people.map((p) => {
          const view = p.activeView as NavView | null;
          const where = title(p.activeTaskId) ?? (view ? (navItem(view)?.label ?? view) : null);
          return (
            <li key={p.id} className="flex items-center gap-2.5 border-t border-line py-2.5">
              <ParticipantAvatar name={p.displayName} kind={p.kind} color={p.color} status={p.status} size="sm" />
              <span className="min-w-0">
                <span className="block truncate text-[14px] font-medium text-fg">
                  {p.displayName}
                  {p.id === selfId && <span className="font-normal text-fg-subtle"> (you)</span>}
                </span>
                <span className="block truncate text-[13px] text-fg-subtle">
                  {roleLabel(p.role)}
                  {where ? `, on ${where}` : ''}
                </span>
              </span>
            </li>
          );
        })}
        {people.length === 0 && <li className="border-t border-line py-3 text-[13px] text-fg-subtle">Nobody is connected.</li>}
        {last && (
          <li className="border-t border-line py-2.5 text-[13px] leading-relaxed text-fg-subtle">
            Last handoff: <span className="text-fg">{last.fromName}</span> to <span className="text-fg">{last.toName}</span>, {relativeTime(last.createdAt)}
          </li>
        )}
      </ul>
    </section>
  );
};
