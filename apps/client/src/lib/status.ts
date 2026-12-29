import type {
  AgentState,
  CheckStatus,
  ConflictKind,
  HookDecision,
  HookEventType,
  MissionStatus,
  ParticipantStatus,
  ProviderInfo,
  ProviderReadiness,
  RoomRole,
  Task,
  TaskStatus,
  VerificationOverallStatus,
} from '@forge/protocol';

export type Tone = 'ok' | 'run' | 'warn' | 'needs' | 'bad' | 'neutral' | 'faint';

/** Tailwind classes per tone. Kept literal so Tailwind can see them. */
export const toneClass: Record<Tone, { dot: string; text: string; badge: string }> = {
  ok: { dot: 'bg-ok', text: 'text-ok', badge: 'border-ok/25 bg-ok/10 text-ok' },
  run: { dot: 'bg-run', text: 'text-run', badge: 'border-run/25 bg-run/10 text-run' },
  warn: { dot: 'bg-warn', text: 'text-warn', badge: 'border-warn/25 bg-warn/10 text-warn' },
  needs: { dot: 'bg-needs', text: 'text-needs', badge: 'border-needs/35 bg-needs/12 text-needs' },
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
      return { label: 'Ready to review', tone: 'ok', hint: 'Verification completed. Confirm checks, diff, and snapshot before merging.' };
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
      return { label: 'Needs you', tone: 'needs', live: true, hint: 'Paused on a hook approval gate.' };
    case 'waiting-input':
      return { label: 'Waiting', tone: 'warn', live: true, hint: 'Agent is waiting on a human.' };
    case 'stopped':
      return { label: 'Stopped', tone: 'faint', hint: 'Stopped by a human.' };
    default:
      return { label: 'Idle', tone: 'faint', hint: 'Not running.' };
  }
}

export function checkStatusMeta(status: CheckStatus | 'running' | 'pending'): { label: string; tone: Tone; hint: string } {
  switch (status) {
    case 'passed':
      return { label: 'Passed', tone: 'ok', hint: 'Check ran and succeeded.' };
    case 'failed':
      return { label: 'Failed', tone: 'bad', hint: 'Check failed and blocks merge.' };
    case 'incomplete':
      return { label: 'Incomplete', tone: 'needs', hint: 'Not automatically verified — requires configuration or manual sign-off.' };
    case 'warning':
      return { label: 'Warning', tone: 'warn', hint: 'Needs human awareness before merging.' };
    case 'running':
      return { label: 'Running', tone: 'run', hint: 'Check is currently executing.' };
    case 'skipped':
      return { label: 'Skipped', tone: 'faint', hint: 'Check was skipped and did not run.' };
    default:
      return { label: 'Pending', tone: 'faint', hint: 'Waiting to run.' };
  }
}

export function verificationOverallMeta(
  status: VerificationOverallStatus,
  opts?: { stale?: boolean; signedOff?: boolean },
): { label: string; tone: Tone; hint: string } {
  if (opts?.stale) {
    return {
      label: 'Stale evidence',
      tone: 'bad',
      hint: 'Files, base branch, or task scope changed after this verification ran. Re-run verification before merging.',
    };
  }
  switch (status) {
    case 'passed':
      return { label: 'Passed', tone: 'ok', hint: 'All automated checks passed on the bound snapshot.' };
    case 'incomplete':
      return opts?.signedOff
        ? { label: 'Incomplete · Signed off', tone: 'ok', hint: 'Incomplete checks were explicitly signed off for this exact content digest.' }
        : { label: 'Incomplete', tone: 'needs', hint: 'Some checks were unconfigured, skipped, or manual. Explicit sign-off required before merge.' };
    case 'failed':
      return { label: 'Failed', tone: 'bad', hint: 'One or more checks failed. Repair and re-verify before merging.' };
  }
}

export function providerReadinessMeta(provider: ProviderInfo | undefined | null): {
  readiness: ProviderReadiness;
  label: string;
  tone: Tone;
  hint: string;
  isSimulator: boolean;
} {
  if (!provider) {
    return { readiness: 'unknown', label: 'Unknown', tone: 'faint', hint: 'Provider metadata unavailable.', isSimulator: false };
  }
  const isSimulator = Boolean(provider.isSimulator || provider.kind === 'simulator');
  if (isSimulator) {
    return {
      readiness: 'simulator',
      label: 'SIMULATED',
      tone: 'warn',
      hint: provider.readinessDetail ?? 'Offline simulator provider — generates scripted demo changes, not real AI execution.',
      isSimulator: true,
    };
  }
  const readiness: ProviderReadiness = provider.readiness ?? (provider.installed ? 'ready' : 'missing');
  switch (readiness) {
    case 'ready':
      return {
        readiness,
        label: provider.version ? `Ready · ${provider.version}` : 'Ready',
        tone: 'ok',
        hint: provider.readinessDetail ?? 'CLI detected and ready to run.',
        isSimulator: false,
      };
    case 'needs-auth':
      return {
        readiness,
        label: 'Needs auth',
        tone: 'needs',
        hint: provider.readinessDetail ?? 'Installed, but sign-in or API credentials are required.',
        isSimulator: false,
      };
    case 'missing':
      return {
        readiness,
        label: 'Missing',
        tone: 'faint',
        hint: provider.readinessDetail ?? provider.installHint ?? 'CLI executable not found on PATH.',
        isSimulator: false,
      };
    case 'simulator':
      return {
        readiness,
        label: 'SIMULATED',
        tone: 'warn',
        hint: provider.readinessDetail ?? 'Offline simulator provider — not real AI execution.',
        isSimulator: true,
      };
    default:
      return {
        readiness: 'unknown',
        label: 'Unknown',
        tone: 'neutral',
        hint: provider.readinessDetail ?? 'Readiness could not be determined.',
        isSimulator: false,
      };
  }
}

export function isSimulatorProvider(providerId: string, providers: ProviderInfo[]): boolean {
  const p = providers.find((item) => item.id === providerId);
  return Boolean(p?.isSimulator || p?.kind === 'simulator' || providerId === 'simulator');
}

export function truncateHash(hash: string | null | undefined, len = 10): string {
  if (!hash) return '—';
  const clean = hash.replace(/^sha256:/i, '');
  return clean.length > len ? clean.slice(0, len) : clean;
}

export interface PlanDeltaItem {
  field: string;
  before: string;
  after: string;
}

export function taskPlanDeltas(task: Task): PlanDeltaItem[] {
  const base = task.planBaseline;
  if (!base) return [];
  const deltas: PlanDeltaItem[] = [];
  if (base.title !== task.title) {
    deltas.push({ field: 'Title', before: base.title, after: task.title });
  }
  if (base.description !== task.description) {
    deltas.push({ field: 'Instructions', before: base.description || '—', after: task.description || '—' });
  }
  if (base.providerId !== task.providerId) {
    deltas.push({ field: 'Provider', before: base.providerId, after: task.providerId });
  }
  const basePaths = base.ownedPaths.slice().sort().join(', ');
  const curPaths = task.ownedPaths.slice().sort().join(', ');
  if (basePaths !== curPaths) {
    deltas.push({ field: 'Owned scope', before: basePaths || 'none', after: curPaths || 'none' });
  }
  const baseDeps = base.dependsOn.slice().sort().join(', ');
  const curDeps = task.dependsOn.slice().sort().join(', ');
  if (baseDeps !== curDeps) {
    deltas.push({ field: 'Dependencies', before: baseDeps || 'none', after: curDeps || 'none' });
  }
  return deltas;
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

export function hookDecisionMeta(decision: HookDecision): { label: string; tone: Tone } {
  switch (decision) {
    case 'allow':
      return { label: 'allow', tone: 'ok' };
    case 'deny':
      return { label: 'deny', tone: 'bad' };
    case 'ask':
      return { label: 'ask', tone: 'needs' };
  }
}

export function hookEventTone(type: HookEventType): Tone {
  switch (type) {
    case 'PreToolUse':
      return 'run';
    case 'PostToolUse':
      return 'neutral';
    case 'Approval':
      return 'needs';
    case 'Overlap':
      return 'warn';
    case 'Verification':
      return 'ok';
    case 'Stop':
      return 'faint';
    case 'Handoff':
      return 'run';
  }
}

export function participantStatusTone(status: ParticipantStatus): Tone {
  switch (status) {
    case 'working':
      return 'run';
    case 'waiting':
      return 'needs';
    case 'active':
      return 'ok';
    case 'idle':
      return 'warn';
    case 'offline':
      return 'faint';
  }
}

export function roleLabel(role: RoomRole | 'agent'): string {
  switch (role) {
    case 'host':
      return 'Host';
    case 'editor':
      return 'Editor';
    case 'viewer':
      return 'Viewer';
    case 'agent':
      return 'Agent';
  }
}

export function roleTone(role: RoomRole | 'agent'): Tone {
  switch (role) {
    case 'host':
      return 'ok';
    case 'editor':
      return 'run';
    case 'viewer':
      return 'neutral';
    case 'agent':
      return 'warn';
  }
}

export const EDITABLE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(['draft', 'pending-approval']);
export const LIVE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(['running', 'verifying', 'repair']);

export const DEFAULT_HOOK_RECIPES: Array<{
  ruleKey: string;
  name: string;
  description: string;
  eventType: HookEventType;
  defaultAction: HookDecision;
}> = [
  {
    ruleKey: 'enforce-owned-paths',
    name: 'Block edits outside owned paths',
    description: 'Checks PreToolUse file edits against each task’s ownedPaths globs before writing.',
    eventType: 'PreToolUse',
    defaultAction: 'deny',
  },
  {
    ruleKey: 'approve-shell-commands',
    name: 'Require approval for shell commands',
    description: 'Pauses agent Bash/shell executions and raises a Needs You approval gate.',
    eventType: 'PreToolUse',
    defaultAction: 'ask',
  },
  {
    ruleKey: 'auto-verify-on-stop',
    name: 'Auto-verify on Stop',
    description: 'Triggers independent scope, secret, test, and build checks when an agent stops.',
    eventType: 'Stop',
    defaultAction: 'allow',
  },
  {
    ruleKey: 'block-leaked-secrets',
    name: 'Block leaked secrets',
    description: 'Scans tool payloads and diffs for API keys, tokens, and private credentials.',
    eventType: 'PostToolUse',
    defaultAction: 'deny',
  },
  {
    ruleKey: 'warn-overlapping-edits',
    name: 'Warn on overlapping edits',
    description: 'Detects concurrent edits across teammates’ and agents’ active worktrees.',
    eventType: 'Overlap',
    defaultAction: 'ask',
  },
];

export function relativeTime(ts: number, now = Date.now()): string {
  const diff = Math.max(0, Math.floor((now - ts) / 1000));
  if (diff < 5) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

/** "in 2h" / "expired", for timestamps in the future. */
export function timeUntil(ts: number, now = Date.now()): string {
  const s = Math.ceil((ts - now) / 1000);
  if (s <= 0) return 'expired';
  if (s < 60) return `in ${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `in ${h}h ${m % 60}m` : `in ${h}h`;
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

/** The planner names tasks "Do X (mission title)". On mission screens the suffix is noise. */
export function shortTaskTitle(title: string, missionTitle: string | undefined): string {
  const suffix = missionTitle ? ` (${missionTitle})` : '';
  return suffix && title.endsWith(suffix) && title.length > suffix.length ? title.slice(0, -suffix.length) : title;
}
