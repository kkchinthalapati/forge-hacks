import type { AgentState, CheckStatus, ConflictKind, MissionStatus, TaskStatus } from '@forge/protocol';

export type Tone = 'ok' | 'run' | 'warn' | 'bad' | 'neutral' | 'faint';

/** Tailwind classes per tone. Kept literal so Tailwind can see them. */
export const toneClass: Record<Tone, { dot: string; text: string; badge: string }> = {
  ok: { dot: 'bg-ok', text: 'text-ok', badge: 'border-ok/25 bg-ok/10 text-ok' },
  run: { dot: 'bg-run', text: 'text-run', badge: 'border-run/25 bg-run/10 text-run' },
  warn: { dot: 'bg-warn', text: 'text-warn', badge: 'border-warn/25 bg-warn/10 text-warn' },
  bad: { dot: 'bg-bad', text: 'text-bad', badge: 'border-bad/25 bg-bad/10 text-bad' },
  neutral: { dot: 'bg-fg-subtle', text: 'text-fg-muted', badge: 'border-line-strong bg-raised text-fg-muted' },
  faint: { dot: 'bg-fg-faint', text: 'text-fg-subtle', badge: 'border-line bg-surface text-fg-subtle' },
};

export interface StatusMeta {
  label: string;
  tone: Tone;
  /** True while something is actively happening (drives the soft pulse). */
  live?: boolean;
  /** One-line plain-English description of what this state means. */
  hint: string;
}

export function taskStatusMeta(status: TaskStatus): StatusMeta {
  switch (status) {
    case 'done':
      return { label: 'Merged', tone: 'ok', hint: 'Merged into the base branch.' };
    case 'review':
      return { label: 'Ready to merge', tone: 'ok', hint: 'Independent verification passed. Review the diff and merge.' };
    case 'running':
      return { label: 'Running', tone: 'run', live: true, hint: 'An agent is working in an isolated worktree.' };
    case 'verifying':
      return { label: 'Verifying', tone: 'run', live: true, hint: 'FORGE is checking the diff, scope, tests and build.' };
    case 'repair':
      return { label: 'Repairing', tone: 'warn', live: true, hint: 'Verification failed; the agent is retrying with the failure evidence.' };
    case 'pending-approval':
      return { label: 'Planned', tone: 'neutral', hint: 'Waiting for you to approve the plan.' };
    case 'queued':
      return { label: 'Queued', tone: 'neutral', hint: 'Waiting for a free agent slot or for dependencies to finish.' };
    case 'blocked':
      return { label: 'Blocked', tone: 'bad', hint: 'The agent reported a blocker and needs guidance.' };
    case 'failed':
      return { label: 'Failed', tone: 'bad', hint: 'Out of attempts. Inspect the error, then retry.' };
    case 'cancelled':
      return { label: 'Cancelled', tone: 'faint', hint: 'Stopped by a human.' };
    default:
      return { label: 'Draft', tone: 'faint', hint: 'Not yet part of an approved plan.' };
  }
}

export function missionStatusMeta(status: MissionStatus): StatusMeta {
  switch (status) {
    case 'planning':
      return { label: 'Planning', tone: 'neutral', hint: 'FORGE is drafting a task graph.' };
    case 'awaiting-approval':
      return { label: 'Plan review', tone: 'warn', hint: 'Nothing runs until you approve the plan.' };
    case 'active':
      return { label: 'Running', tone: 'run', live: true, hint: 'Agents are executing approved tasks.' };
    case 'verifying':
      return { label: 'Verifying', tone: 'run', live: true, hint: 'Final verification in progress.' };
    case 'completed':
      return { label: 'Complete', tone: 'ok', hint: 'Every task has been merged.' };
    case 'cancelled':
      return { label: 'Cancelled', tone: 'faint', hint: 'Mission was cancelled.' };
  }
}

export function agentStateMeta(state: AgentState): StatusMeta {
  switch (state) {
    case 'starting':
      return { label: 'Starting', tone: 'run', live: true, hint: 'Launching the agent process.' };
    case 'running':
      return { label: 'Running', tone: 'run', live: true, hint: 'Agent process is running.' };
    case 'verifying':
      return { label: 'Verifying', tone: 'run', live: true, hint: 'Output is being verified.' };
    case 'completed':
      return { label: 'Exited', tone: 'ok', hint: 'Agent finished.' };
    case 'failed':
      return { label: 'Failed', tone: 'bad', hint: 'Agent exited with an error.' };
    case 'waiting-approval':
    case 'waiting-input':
      return { label: 'Waiting', tone: 'warn', hint: 'Agent is waiting on a human.' };
    case 'stopped':
      return { label: 'Stopped', tone: 'faint', hint: 'Stopped by a human.' };
    default:
      return { label: 'Idle', tone: 'faint', hint: 'Not running.' };
  }
}

export function checkStatusMeta(status: CheckStatus | 'running' | 'pending'): { label: string; tone: Tone } {
  switch (status) {
    case 'passed':
      return { label: 'Pass', tone: 'ok' };
    case 'failed':
      return { label: 'Fail', tone: 'bad' };
    case 'warning':
      return { label: 'Warn', tone: 'warn' };
    case 'running':
      return { label: 'Running', tone: 'run' };
    case 'skipped':
      return { label: 'Skipped', tone: 'faint' };
    default:
      return { label: 'Pending', tone: 'faint' };
  }
}

export function conflictKindLabel(kind: ConflictKind): string {
  switch (kind) {
    case 'file-ownership':
      return 'Overlapping file ownership';
    case 'live-diff':
      return 'Live diff collision';
    case 'duplicate-assignment':
      return 'Duplicate assignment';
    case 'dependency-unsatisfied':
      return 'Unsatisfied dependency';
  }
}

export const EDITABLE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(['draft', 'pending-approval']);
export const LIVE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(['running', 'verifying', 'repair']);

export function relativeTime(ts: number, now = Date.now()): string {
  const diff = Math.max(0, Math.floor((now - ts) / 1000));
  if (diff < 5) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

export function duration(ms: number): string {
  ms = Math.max(0, Math.round(ms));
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${(ms / 1000).toFixed(s < 10 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

export function shortId(id: string): string {
  return id.slice(0, 7);
}
