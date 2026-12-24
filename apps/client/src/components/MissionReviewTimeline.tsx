import React, { useEffect, useMemo, useState } from 'react';
import type {
  AgentSession,
  AnchoredComment,
  HandoffRecord,
  Mission,
  PreviewSession,
  ProviderInfo,
  Task,
  VerificationCheck,
  VerificationReport,
} from '@forge/protocol';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  FileDiff,
  GitBranch,
  GitMerge,
  Globe,
  History,
  Lock,
  MessageSquare,
  MinusCircle,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import {
  agentStateMeta,
  checkStatusMeta,
  duration,
  isSimulatorProvider,
  providerReadinessMeta,
  relativeTime,
  taskPlanDeltas,
  taskStatusMeta,
  truncateHash,
  verificationOverallMeta,
} from '../lib/status.ts';
import type { NavView } from '../lib/workflow.ts';
import { Badge, Button, PathChip, ReadinessBadge, SimulatorBadge, StatusBadge, WorktreeNotice, cx } from './ui.tsx';

interface MissionReviewTimelineProps {
  mission: Mission;
  tasks: Task[];
  providers: ProviderInfo[];
  sessions: AgentSession[];
  verifications: VerificationReport[];
  comments: AnchoredComment[];
  handoffs: HandoffRecord[];
  previews?: PreviewSession[];
  isViewer: boolean;
  focusTaskId?: string | null;
  onSelectTask?: (id: string) => void;
  onOpenPreview?: (taskId: string) => void;
  onNavigate?: (view: NavView, taskId?: string) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
  onRefresh?: () => void;
}

function groupCheckCounts(checks: VerificationCheck[]) {
  const counts = { passed: 0, failed: 0, incomplete: 0, warning: 0, skipped: 0 };
  for (const c of checks) counts[c.status] = (counts[c.status] ?? 0) + 1;
  return counts;
}

function CheckIcon({ status }: { status: VerificationCheck['status'] }) {
  if (status === 'passed') return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-ok" aria-hidden="true" />;
  if (status === 'failed') return <XCircle className="h-3.5 w-3.5 shrink-0 text-bad" aria-hidden="true" />;
  if (status === 'incomplete') return <CircleDashed className="h-3.5 w-3.5 shrink-0 text-needs" aria-hidden="true" />;
  if (status === 'warning') return <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warn" aria-hidden="true" />;
  return <MinusCircle className="h-3.5 w-3.5 shrink-0 text-fg-faint" aria-hidden="true" />;
}

export const MissionReviewTimeline: React.FC<MissionReviewTimelineProps> = ({
  mission,
  tasks,
  providers,
  sessions,
  verifications,
  comments,
  handoffs,
  previews: controlledPreviews,
  isViewer,
  focusTaskId,
  onSelectTask,
  onOpenPreview,
  onNavigate,
  notify,
  onRefresh,
}) => {
  const [filter, setFilter] = useState<'all' | 'needs-decision' | 'verified' | 'merged'>('all');
  const [fetchedPreviews, setFetchedPreviews] = useState<PreviewSession[]>([]);

  useEffect(() => {
    if (controlledPreviews) return;
    let cancelled = false;
    api
      .listPreviews()
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setFetchedPreviews(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [controlledPreviews, mission.id]);

  const previewByTask = useMemo(() => {
    const map = new Map<string, PreviewSession>();
    for (const p of controlledPreviews ?? fetchedPreviews) {
      map.set(p.taskId, p);
    }
    return map;
  }, [controlledPreviews, fetchedPreviews]);

  const tasksById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  const taskItems = useMemo(() => {
    const list = focusTaskId ? tasks.filter((t) => t.id === focusTaskId) : tasks;
    return list.map((task) => {
      const taskReports = verifications
        .filter((v) => v.taskId === task.id)
        .sort((a, b) => b.completedAt - a.completedAt);
      const latestReport =
        (task.latestVerificationId ? taskReports.find((r) => r.id === task.latestVerificationId) : undefined) ??
        taskReports[0] ??
        null;
      const taskSessions = sessions
        .filter((s) => s.taskId === task.id || s.id === task.sessionId)
        .sort((a, b) => b.startedAt - a.startedAt);
      const latestSession = taskSessions[0] ?? null;
      const taskComments = comments.filter((c) => c.taskId === task.id);
      const taskHandoffs = handoffs.filter((h) => h.taskId === task.id);
      const preview = previewByTask.get(task.id) ?? null;
      const unmergedParents = task.dependsOn
        .map((id) => tasksById.get(id))
        .filter((dep): dep is Task => Boolean(dep && dep.status !== 'done'));
      const providerNeedsAuth =
        providerReadinessMeta(providers.find((p) => p.id === task.providerId)).readiness === 'needs-auth';
      const isStale = Boolean(task.verificationStale || latestReport?.stale);
      const needsSignOff = Boolean(
        latestReport &&
          !isStale &&
          (latestReport.overallStatus === 'incomplete' || latestReport.manualSignOffRequired) &&
          !latestReport.manualSignedOffAt,
      );
      const needsDecision =
        task.status === 'review' ||
        task.status === 'failed' ||
        task.status === 'blocked' ||
        isStale ||
        needsSignOff ||
        latestSession?.state === 'stopped' ||
        Boolean(preview?.stale) ||
        unmergedParents.length > 0 ||
        providerNeedsAuth;
      return {
        task,
        taskReports,
        latestReport,
        latestSession,
        taskComments,
        taskHandoffs,
        preview,
        unmergedParents,
        providerNeedsAuth,
        isStale,
        needsSignOff,
        needsDecision,
      };
    });
  }, [tasks, tasksById, verifications, sessions, comments, handoffs, previewByTask, providers, focusTaskId]);

  const filtered = useMemo(() => {
    if (focusTaskId) return taskItems;
    switch (filter) {
      case 'needs-decision':
        return taskItems.filter((i) => i.needsDecision);
      case 'verified':
        return taskItems.filter((i) => i.latestReport && i.latestReport.overallStatus !== 'failed' && !i.isStale);
      case 'merged':
        return taskItems.filter((i) => i.task.status === 'done');
      default:
        return taskItems;
    }
  }, [taskItems, filter, focusTaskId]);

  const decisionCount = taskItems.filter((i) => i.needsDecision).length;
  const staleCount = taskItems.filter((i) => i.isStale).length;
  const simCount = taskItems.filter((i) => isSimulatorProvider(i.task.providerId, providers)).length;

  return (
    <div className="flex flex-col gap-4">
      {!focusTaskId && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface px-4 py-3">
          <div className="min-w-0">
            <h3 className="text-[13.5px] font-semibold text-fg">Mission review timeline</h3>
            <p className="mt-0.5 text-[12px] text-fg-subtle">
              Objective → Approved scope → Agent activity → Changes → Verification snapshot → Human decision for{' '}
              <span className="text-fg-muted">{mission.title}</span>.
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
              <Badge tone={decisionCount > 0 ? 'needs' : 'ok'}>
                {decisionCount} need{decisionCount === 1 ? 's' : ''} decision
              </Badge>
              {staleCount > 0 && <Badge tone="bad">{staleCount} stale evidence</Badge>}
              {simCount > 0 && <SimulatorBadge label={`${simCount} simulated task${simCount === 1 ? '' : 's'}`} />}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1 rounded-md border border-line-strong bg-canvas p-0.5" role="group" aria-label="Filter timeline">
            {([
              ['all', `All (${taskItems.length})`],
              ['needs-decision', `Needs decision (${decisionCount})`],
              ['verified', 'Verified'],
              ['merged', 'Merged'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
                className={cx(
                  'rounded px-2 py-1 text-[11.5px] transition-colors',
                  filter === key ? 'bg-hover font-medium text-fg' : 'text-fg-subtle hover:text-fg-muted',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {!focusTaskId && <WorktreeNotice />}

      {filtered.length === 0 ? (
        <div className="rounded-lg border border-dashed border-line-strong px-6 py-10 text-center text-[12.5px] text-fg-subtle">
          No tasks match this timeline filter.
        </div>
      ) : (
        <ol className="flex flex-col gap-4">
          {filtered.map((item) => (
            <TimelineTaskCard
              key={item.task.id}
              task={item.task}
              reports={item.taskReports}
              latestReport={item.latestReport}
              latestSession={item.latestSession}
              comments={item.taskComments}
              handoffs={item.taskHandoffs}
              preview={item.preview}
              unmergedParents={item.unmergedParents}
              providerNeedsAuth={item.providerNeedsAuth}
              providers={providers}
              isViewer={isViewer}
              onSelectTask={onSelectTask}
              onOpenPreview={onOpenPreview}
              onNavigate={onNavigate}
              notify={notify}
              onRefresh={onRefresh}
            />
          ))}
        </ol>
      )}
    </div>
  );
};

/* ---------------------------------------------------------------- */

const TimelineTaskCard: React.FC<{
  task: Task;
  reports: VerificationReport[];
  latestReport: VerificationReport | null;
  latestSession: AgentSession | null;
  comments: AnchoredComment[];
  handoffs: HandoffRecord[];
  preview: PreviewSession | null;
  unmergedParents: Task[];
  providerNeedsAuth: boolean;
  providers: ProviderInfo[];
  isViewer: boolean;
  onSelectTask?: (id: string) => void;
  onOpenPreview?: (taskId: string) => void;
  onNavigate?: (view: NavView, taskId?: string) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
  onRefresh?: () => void;
}> = ({
  task,
  reports,
  latestReport,
  latestSession,
  comments,
  handoffs,
  preview,
  unmergedParents,
  providerNeedsAuth,
  providers,
  isViewer,
  onSelectTask,
  onOpenPreview,
  onNavigate,
  notify,
  onRefresh,
}) => {
  const [signOffNote, setSignOffNote] = useState('');
  const [waivedIds, setWaivedIds] = useState<string[]>([]);
  const [signingOff, setSigningOff] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [confirmMerge, setConfirmMerge] = useState(false);
  const [commitMsg, setCommitMsg] = useState(`merge(forge): ${task.title}`);
  const [merging, setMerging] = useState(false);

  const meta = taskStatusMeta(task.status);
  const provider = providers.find((p) => p.id === task.providerId);
  const isSim = isSimulatorProvider(task.providerId, providers);
  const planDeltas = useMemo(() => taskPlanDeltas(task), [task]);
  const isStale = Boolean(task.verificationStale || latestReport?.stale);
  const isSignedOff = Boolean(latestReport?.manualSignedOffAt);
  const requiresSignOff = Boolean(
    latestReport &&
      !isStale &&
      (latestReport.overallStatus === 'incomplete' || latestReport.manualSignOffRequired) &&
      !isSignedOff,
  );
  const waivableChecks = useMemo(
    () => (latestReport?.checks ?? []).filter((c) => c.status === 'incomplete' || c.status === 'warning' || c.status === 'skipped'),
    [latestReport],
  );
  const counts = useMemo(() => groupCheckCounts(latestReport?.checks ?? []), [latestReport]);
  const overallMeta = latestReport
    ? verificationOverallMeta(latestReport.overallStatus, { stale: isStale, signedOff: isSignedOff })
    : null;

  const canMerge =
    !isViewer &&
    task.status === 'review' &&
    Boolean(latestReport) &&
    !isStale &&
    latestReport!.overallStatus !== 'failed' &&
    (!requiresSignOff || isSignedOff);

  const runVerify = async () => {
    setVerifying(true);
    try {
      const r = await api.verifyTask(task.id);
      if (r.overallStatus === 'passed') notify('ok', `Verification passed for "${task.title}".`);
      else if (r.overallStatus === 'incomplete') notify('ok', `Verification incomplete — explicit sign-off required.`);
      else notify('err', `Verification failed for "${task.title}".`);
      onRefresh?.();
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setVerifying(false);
    }
  };

  const submitSignOff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!latestReport?.contentDigest) {
      notify('err', 'No content digest is bound to this report. Re-run verification first.');
      return;
    }
    setSigningOff(true);
    try {
      await api.signOffVerification(task.id, {
        contentDigest: latestReport.contentDigest,
        note: signOffNote.trim() || undefined,
        waivedCheckIds: waivedIds.length ? waivedIds : undefined,
      });
      setSignOffNote('');
      setWaivedIds([]);
      notify('ok', `Manual sign-off recorded for digest ${truncateHash(latestReport.contentDigest)}.`);
      onRefresh?.();
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setSigningOff(false);
    }
  };

  const submitMerge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!latestReport) return;
    setMerging(true);
    try {
      const res = await api.mergeTask(task.id, {
        commitMessage: commitMsg.trim() || undefined,
        expectedContentDigest: latestReport.contentDigest ?? undefined,
        expectedBaseCommit: latestReport.baseCommit ?? undefined,
      });
      setConfirmMerge(false);
      notify('ok', `Merged "${task.title}" (${res.commitHash.slice(0, 7)}).`);
      onRefresh?.();
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setMerging(false);
    }
  };

  const recover = async () => {
    if (!latestSession) return;
    setRecovering(true);
    try {
      const res = await api.recoverSession(latestSession.id);
      if (res.recovered) notify('ok', `Session recovered for "${task.title}".`);
      else notify('err', res.reason ?? 'Could not recover session automatically.');
      onRefresh?.();
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setRecovering(false);
    }
  };

  const toggleWaiver = (id: string) => {
    setWaivedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const previewFeedbackComments = useMemo(
    () => comments.filter((c) => /preview/i.test(c.body) || c.targetId.includes('preview')),
    [comments],
  );

  const blockers = useMemo(() => {
    const list: Array<{ tone: 'bad' | 'needs' | 'warn'; text: string }> = [];
    if (isStale) {
      list.push({ tone: 'bad', text: 'Verification is stale — re-verify before merging.' });
    }
    if (requiresSignOff) {
      list.push({ tone: 'needs', text: 'Manual sign-off required for incomplete/unconfigured checks.' });
    }
    if (unmergedParents.length > 0 && task.status !== 'done') {
      list.push({
        tone: 'warn',
        text: `Waiting for parent merge: ${unmergedParents.map((p) => p.title).join(', ')}.`,
      });
    }
    if (providerNeedsAuth && task.status !== 'done') {
      list.push({
        tone: 'needs',
        text: `Provider "${provider?.name ?? task.providerId}" needs authentication before execution.`,
      });
    }
    if (latestSession?.state === 'stopped' && task.status !== 'done') {
      list.push({ tone: 'warn', text: 'Agent session is stopped/interrupted — recover or retry.' });
    }
    if (preview?.stale) {
      list.push({ tone: 'warn', text: 'Active app preview is stale — restart to inspect latest code.' });
    }
    return list;
  }, [isStale, requiresSignOff, unmergedParents, task.status, task.providerId, providerNeedsAuth, provider?.name, latestSession?.state, preview?.stale]);

  return (
    <li className="overflow-hidden rounded-lg border border-line bg-surface">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-raised/40 px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {onSelectTask ? (
              <button
                type="button"
                onClick={() => onSelectTask(task.id)}
                className="text-left text-[14px] font-semibold text-fg hover:underline"
              >
                {task.title}
              </button>
            ) : (
              <h4 className="text-[14px] font-semibold text-fg">{task.title}</h4>
            )}
            <StatusBadge meta={meta} />
            {isSim && <SimulatorBadge />}
            {isStale && <Badge tone="bad">Stale evidence</Badge>}
            {requiresSignOff && <Badge tone="needs">Sign-off required</Badge>}
            {preview && (preview.status === 'running' || preview.status === 'starting') && (
              <Badge tone={preview.stale ? 'bad' : 'run'}>
                <Globe className="h-3 w-3" aria-hidden="true" />
                {preview.stale ? 'Preview stale' : 'Preview live'}
              </Badge>
            )}
          </div>
          {task.branchName && (
            <p className="mt-1 flex items-center gap-1.5 mono text-[11px] text-fg-subtle">
              <GitBranch className="h-3 w-3 text-fg-faint" />
              {task.branchName}
              {task.mergedCommit && (
                <>
                  <span className="text-fg-faint">→ merged</span>
                  <span className="text-ok">{truncateHash(task.mergedCommit, 8)}</span>
                </>
              )}
              {task.prerequisiteCommit && (
                <span className="text-fg-faint">· prereq {truncateHash(task.prerequisiteCommit, 8)}</span>
              )}
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {task.worktreeName && onOpenPreview && (
            <Button size="sm" variant="ghost" icon={<Globe className="h-3.5 w-3.5" />} onClick={() => onOpenPreview(task.id)}>
              {preview?.status === 'running' ? 'Open preview' : 'Preview'}
            </Button>
          )}
          {task.worktreeName && onNavigate && (
            <Button size="sm" variant="ghost" icon={<FileDiff className="h-3.5 w-3.5" />} onClick={() => onNavigate('review', task.id)}>
              Open diff
            </Button>
          )}
          {!isViewer && task.status !== 'done' && task.status !== 'running' && task.worktreeName && (
            <Button
              size="sm"
              variant="secondary"
              icon={<RefreshCw className={cx('h-3 w-3', verifying && 'animate-spin')} />}
              onClick={runVerify}
              busy={verifying}
            >
              Re-verify
            </Button>
          )}
        </div>
      </header>

      {/* Unmistakable blockers / next action strip */}
      {blockers.length > 0 && (
        <div className="space-y-1 border-b border-line bg-canvas/50 px-4 py-2 text-[12px]" role="region" aria-label="Task blockers and next actions">
          {blockers.map((b, i) => (
            <p key={i} className="flex items-center gap-2 text-fg-muted">
              <AlertTriangle
                className={cx(
                  'h-3.5 w-3.5 shrink-0',
                  b.tone === 'bad' ? 'text-bad' : b.tone === 'needs' ? 'text-needs' : 'text-warn',
                )}
                aria-hidden="true"
              />
              <span>{b.text}</span>
            </p>
          ))}
        </div>
      )}

      {/* Connected 6-stage review flow */}
      <div className="divide-y divide-line">
        {/* 1. Objective */}
        <StageRow step="1" title="Objective">
          <p className="text-[12.5px] leading-relaxed text-fg-muted">
            {task.description && task.description.trim() ? task.description : 'No extra instructions provided beyond the task title.'}
          </p>
        </StageRow>

        {/* 2. Approved Scope & Plan vs Actual */}
        <StageRow
          step="2"
          title="Approved scope"
          meta={planDeltas.length > 0 ? <Badge tone="warn">{planDeltas.length} changed since approval</Badge> : undefined}
        >
          {task.ownedPaths.length ? (
            <div className="flex flex-wrap gap-1.5">
              {task.ownedPaths.map((p) => (
                <PathChip key={p} path={p} />
              ))}
            </div>
          ) : (
            <p className="text-[12px] text-warn">No ownedPaths configured.</p>
          )}
          {planDeltas.length > 0 && (
            <div className="mt-2.5 rounded-md border border-warn/25 bg-warn/[0.06] px-3 py-2 text-[11.5px]">
              <p className="font-medium text-warn">Changed from approved plan baseline:</p>
              <ul className="mt-1 space-y-1 text-fg-muted">
                {planDeltas.map((d) => (
                  <li key={d.field}>
                    <span className="font-medium text-fg">{d.field}:</span>{' '}
                    <span className="mono text-[11px] text-fg-subtle line-through">{d.before}</span>{' '}
                    <span className="text-fg-faint">→</span>{' '}
                    <span className="mono text-[11px] text-fg">{d.after}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </StageRow>

        {/* 3. Agent Activity */}
        <StageRow
          step="3"
          title="Agent activity"
          meta={isSim ? <SimulatorBadge /> : <ReadinessBadge provider={provider} />}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-fg-muted">
              <span className="font-medium text-fg">{provider?.name ?? task.providerId}</span>
              {latestSession ? (
                <>
                  <StatusBadge meta={agentStateMeta(latestSession.state)} className="h-[18px] text-[10px]" />
                  <span className="mono text-[11px] text-fg-subtle">
                    {duration((latestSession.endedAt ?? Date.now()) - latestSession.startedAt)}
                  </span>
                  {latestSession.exitCode !== null && (
                    <span className={cx('mono text-[11px]', latestSession.exitCode === 0 ? 'text-ok' : 'text-bad')}>
                      exit {latestSession.exitCode}
                    </span>
                  )}
                </>
              ) : (
                <span className="text-fg-subtle">No session started yet.</span>
              )}
              {task.attempts > 0 && (
                <span className="mono text-[11px] text-fg-subtle">
                  attempt {task.attempts}/{task.maxAttempts}
                </span>
              )}
            </div>

            {!isViewer && latestSession && latestSession.state === 'stopped' && task.status !== 'done' && (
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
          {isSim && (
            <p className="mt-1.5 text-[11.5px] text-warn">
              This task uses the offline simulator provider. Changes are scripted demo outputs, not real AI work.
            </p>
          )}
        </StageRow>

        {/* 4. Changes */}
        <StageRow step="4" title="Changes">
          {latestReport ? (
            <div className="space-y-1.5 text-[12px]">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mono text-[11.5px]">
                <span className="text-fg">
                  {latestReport.changedFiles.length} file{latestReport.changedFiles.length === 1 ? '' : 's'}
                </span>
                <span className="text-ok">+{latestReport.insertions}</span>
                <span className="text-bad">−{latestReport.deletions}</span>
                {latestReport.scopeViolations.length > 0 ? (
                  <Badge tone="bad">
                    <AlertTriangle className="h-3 w-3" /> {latestReport.scopeViolations.length} out of scope
                  </Badge>
                ) : (
                  <Badge tone="ok">Within owned scope</Badge>
                )}
              </div>
              {latestReport.scopeViolations.length > 0 && (
                <div className="flex flex-wrap gap-1 pt-1">
                  {latestReport.scopeViolations.map((p) => (
                    <PathChip key={p} path={p} tone="bad" />
                  ))}
                </div>
              )}
            </div>
          ) : (
            <p className="text-[12px] text-fg-subtle">No verified diff snapshot recorded yet.</p>
          )}
        </StageRow>

        {/* 5. Verification Evidence */}
        <StageRow
          step="5"
          title="Verification evidence"
          meta={overallMeta ? <Badge tone={overallMeta.tone}>{overallMeta.label}</Badge> : undefined}
        >
          {latestReport ? (
            <div className="space-y-2.5">
              {/* Stale warning banner */}
              {isStale && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-bad/35 bg-bad/[0.08] px-3 py-2 text-[12px] text-fg-muted"
                >
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-bad" />
                  <div>
                    <p className="font-medium text-bad">Verification evidence is stale</p>
                    <p className="mt-0.5 text-[11.5px]">
                      {latestReport.staleReason ?? 'Files, base branch, or task scope changed after verification ran. Re-run verification before merging.'}
                    </p>
                  </div>
                </div>
              )}

              {latestReport.mutatedDuringVerification && (
                <div className="flex items-start gap-2 rounded-md border border-warn/35 bg-warn/[0.08] px-3 py-2 text-[12px] text-fg-muted">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn" />
                  <span>Verification commands mutated the worktree during execution. Re-run cleanly before trusting this result.</span>
                </div>
              )}

              {/* Check category counts (never color-only) */}
              <div className="flex flex-wrap gap-1.5 text-[11px]">
                <Badge tone="ok">{counts.passed} passed</Badge>
                <Badge tone={counts.failed ? 'bad' : 'faint'}>{counts.failed} failed</Badge>
                <Badge tone={counts.incomplete ? 'needs' : 'faint'}>{counts.incomplete} incomplete</Badge>
                <Badge tone={counts.warning ? 'warn' : 'faint'}>{counts.warning} warning</Badge>
                <Badge tone="faint">{counts.skipped} skipped</Badge>
              </div>

              {/* Snapshot binding */}
              <dl className="grid grid-cols-1 gap-x-4 gap-y-1 rounded-md border border-line bg-canvas/50 px-3 py-2 mono text-[11px] sm:grid-cols-3">
                <div title={latestReport.baseCommit ?? undefined}>
                  <dt className="text-[10px] uppercase tracking-[0.05em] text-fg-faint">baseCommit</dt>
                  <dd className="text-fg-muted">{truncateHash(latestReport.baseCommit, 12)}</dd>
                </div>
                <div title={latestReport.headCommit ?? undefined}>
                  <dt className="text-[10px] uppercase tracking-[0.05em] text-fg-faint">headCommit</dt>
                  <dd className="text-fg-muted">{truncateHash(latestReport.headCommit, 12)}</dd>
                </div>
                <div title={latestReport.contentDigest ?? undefined}>
                  <dt className="text-[10px] uppercase tracking-[0.05em] text-fg-faint">contentDigest</dt>
                  <dd className="text-fg-muted">{truncateHash(latestReport.contentDigest, 12)}</dd>
                </div>
              </dl>

              {/* Check rows */}
              <ul className="divide-y divide-line overflow-hidden rounded-md border border-line">
                {latestReport.checks.map((c) => {
                  const cm = checkStatusMeta(c.status);
                  const waived = latestReport.waivedChecks?.find((w) => w.checkId === c.id);
                  return (
                    <li key={c.id} className="bg-canvas/30 px-3 py-2 text-[12px]">
                      <div className="flex flex-wrap items-center gap-2">
                        <CheckIcon status={c.status} />
                        <span className="font-medium text-fg">{c.name}</span>
                        <Badge tone={cm.tone} className="h-[18px] text-[10px]">
                          {cm.label}
                        </Badge>
                        {waived && (
                          <Badge tone="ok" className="h-[18px] text-[10px]" title={`Waived by ${waived.waivedBy}: ${waived.reason}`}>
                            Waived
                          </Badge>
                        )}
                        <span className="ml-auto text-[11px] text-fg-faint">{c.category}</span>
                      </div>
                      {c.summary && <p className="mt-1 pl-5 text-[11.5px] text-fg-subtle">{c.summary}</p>}
                    </li>
                  );
                })}
              </ul>

              {/* Attempt history */}
              {reports.length > 1 && (
                <details className="group rounded-md border border-line bg-canvas/30">
                  <summary className="flex items-center gap-2 px-3 py-2 text-[11.5px] text-fg-subtle hover:text-fg">
                    <History className="h-3.5 w-3.5" />
                    Attempt history ({reports.length} verification runs)
                    <ChevronRight className="ml-auto h-3 w-3 transition-transform group-open:rotate-90" />
                  </summary>
                  <ul className="divide-y divide-line border-t border-line">
                    {reports.map((rep) => {
                      const rm = verificationOverallMeta(rep.overallStatus, {
                        stale: rep.stale,
                        signedOff: Boolean(rep.manualSignedOffAt),
                      });
                      return (
                        <li key={rep.id} className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-[11.5px]">
                          <span className="mono text-fg-muted">attempt {rep.attempt}</span>
                          <Badge tone={rm.tone} className="h-[18px] text-[10px]">
                            {rm.label}
                          </Badge>
                          <span className="mono text-[11px] text-fg-faint">{truncateHash(rep.contentDigest, 8)}</span>
                          <span className="ml-auto text-[11px] text-fg-faint">{relativeTime(rep.completedAt)}</span>
                        </li>
                      );
                    })}
                  </ul>
                </details>
              )}
            </div>
          ) : (
            <p className="text-[12px] text-fg-subtle">
              {task.status === 'running' ? 'Checks run after the agent finishes.' : 'No verification report exists yet.'}
            </p>
          )}
        </StageRow>

        {/* 6. Human Decision */}
        <StageRow step="6" title="Human decision">
          <div className="space-y-3">
            {isSignedOff && latestReport && (
              <div className="flex items-start gap-2 rounded-md border border-ok/25 bg-ok/[0.06] px-3 py-2 text-[12px] text-fg-muted">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
                <div>
                  <p className="font-medium text-ok">
                    Manual sign-off recorded by {latestReport.manualSignedOffBy ?? 'reviewer'}
                  </p>
                  <p className="mt-0.5 text-[11.5px]">
                    Bound to digest <span className="mono">{truncateHash(latestReport.contentDigest, 12)}</span>
                    {latestReport.manualSignedOffAt ? ` · ${relativeTime(latestReport.manualSignedOffAt)}` : ''}
                    {latestReport.manualSignOffNote ? ` — "${latestReport.manualSignOffNote}"` : ''}
                  </p>
                </div>
              </div>
            )}

            {/* Manual sign-off / waiver form when incomplete */}
            {requiresSignOff && latestReport && !isViewer && (
              <form onSubmit={submitSignOff} className="space-y-2.5 rounded-md border border-needs/35 bg-needs/[0.06] p-3">
                <div>
                  <p className="text-[12.5px] font-medium text-fg">Explicit manual sign-off required</p>
                  <p className="mt-0.5 text-[11.5px] text-fg-subtle">
                    Incomplete or unverified checks cannot silently pass. Confirm manual review for exact snapshot{' '}
                    <span className="mono text-fg-muted">{truncateHash(latestReport.contentDigest, 12)}</span>.
                  </p>
                </div>
                {waivableChecks.length > 0 && (
                  <div className="space-y-1">
                    <span className="text-[11px] font-medium text-fg-muted">Waive specific incomplete / warning checks:</span>
                    {waivableChecks.map((c) => (
                      <label key={c.id} className="flex cursor-pointer items-center gap-2 text-[12px] text-fg-muted">
                        <input
                          type="checkbox"
                          className="accent-[#eb8544]"
                          checked={waivedIds.includes(c.id)}
                          onChange={() => toggleWaiver(c.id)}
                        />
                        <span className="truncate">{c.name}</span>
                        <Badge tone={checkStatusMeta(c.status).tone} className="h-[16px] text-[9.5px]">
                          {checkStatusMeta(c.status).label}
                        </Badge>
                      </label>
                    ))}
                  </div>
                )}
                <textarea
                  rows={2}
                  value={signOffNote}
                  onChange={(e) => setSignOffNote(e.target.value)}
                  placeholder="Document what you manually verified (e.g. tested endpoint locally, reviewed docs)…"
                  aria-label="Manual sign-off note"
                  className="field min-h-[54px] text-[12px]"
                  required
                />
                <Button type="submit" size="sm" variant="needs" busy={signingOff} disabled={!signOffNote.trim() || !latestReport.contentDigest}>
                  Sign off digest {truncateHash(latestReport.contentDigest, 8)}
                </Button>
              </form>
            )}

            {/* Merge gate */}
            {task.status === 'done' ? (
              <div className="flex items-center gap-2 text-[12.5px] text-ok">
                <GitMerge className="h-4 w-4" />
                Merged into branch {task.mergedCommit && <span className="mono text-[11.5px] text-fg-subtle">{truncateHash(task.mergedCommit, 10)}</span>}
              </div>
            ) : canMerge ? (
              confirmMerge ? (
                <form onSubmit={submitMerge} className="space-y-2 rounded-md border border-line-strong bg-canvas p-3">
                  <label className="block text-[11.5px] font-medium text-fg-muted">
                    Merge commit message (bound to digest <span className="mono">{truncateHash(latestReport?.contentDigest, 10)}</span>)
                  </label>
                  <input
                    className="field mono text-[12px]"
                    value={commitMsg}
                    onChange={(e) => setCommitMsg(e.target.value)}
                    required
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="submit" size="sm" variant="success" icon={<GitMerge className="h-3.5 w-3.5" />} busy={merging}>
                      Confirm merge
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmMerge(false)} disabled={merging}>
                      Cancel
                    </Button>
                  </div>
                </form>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="success" icon={<GitMerge className="h-3.5 w-3.5" />} onClick={() => setConfirmMerge(true)}>
                    Merge snapshot {truncateHash(latestReport?.contentDigest, 8)}
                  </Button>
                  <span className="text-[11.5px] text-fg-subtle">Host re-checks exact digest &amp; base commit before merging.</span>
                </div>
              )
            ) : (
              <div className="flex items-center gap-2 rounded-md border border-line bg-canvas/40 px-3 py-2 text-[12px] text-fg-subtle">
                <Lock className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {isViewer
                    ? 'Viewer mode — merge requires Editor or Host approval.'
                    : isStale
                      ? 'Merge locked — verification is stale. Re-verify this worktree first.'
                      : !latestReport
                        ? 'Merge locked — waiting for verification report.'
                        : latestReport.overallStatus === 'failed'
                          ? 'Merge locked — verification failed.'
                          : requiresSignOff
                            ? 'Merge locked — submit manual sign-off for incomplete checks.'
                            : `Merge locked while task is "${meta.label}".`}
                </span>
              </div>
            )}

            {/* Preview feedback provenance */}
            {previewFeedbackComments.length > 0 && (
              <div className="space-y-1.5 rounded-md border border-line bg-canvas/40 px-3 py-2 text-[11.5px]">
                <p className="flex items-center gap-1.5 font-medium text-fg-muted">
                  <Globe className="h-3.5 w-3.5 text-brand-light" aria-hidden="true" />
                  Preview feedback provenance ({previewFeedbackComments.length})
                </p>
                <ul className="space-y-1 text-fg-subtle">
                  {previewFeedbackComments.slice(0, 3).map((c) => (
                    <li key={c.id} className="truncate">
                      <span className="font-medium text-fg-muted">{c.authorName}</span>: {c.body}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Anchored comments & handoffs summary */}
            {(comments.length > 0 || handoffs.length > 0) && (
              <div className="flex flex-wrap gap-3 pt-1 text-[11.5px] text-fg-subtle">
                {comments.length > 0 && (
                  <span className="inline-flex items-center gap-1.5">
                    <MessageSquare className="h-3.5 w-3.5 text-fg-faint" />
                    {comments.length} anchored comment{comments.length === 1 ? '' : 's'} (
                    {comments.filter((c) => !c.resolved).length} open)
                  </span>
                )}
                {handoffs.length > 0 && (
                  <span className="inline-flex items-center gap-1.5">
                    <ArrowRightLeft className="h-3.5 w-3.5 text-fg-faint" />
                    {handoffs.length} handoff{handoffs.length === 1 ? '' : 's'}
                  </span>
                )}
              </div>
            )}
          </div>
        </StageRow>
      </div>
    </li>
  );
};

const StageRow: React.FC<{
  step: string;
  title: string;
  meta?: React.ReactNode;
  children: React.ReactNode;
}> = ({ step, title, meta, children }) => (
  <div className="grid grid-cols-1 gap-2 px-4 py-3 sm:grid-cols-[160px_minmax(0,1fr)] sm:gap-4">
    <div className="flex items-start justify-between gap-2 sm:flex-col sm:justify-start sm:gap-1">
      <div className="flex items-center gap-2 text-[12px] font-medium text-fg-muted">
        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border border-line-strong bg-canvas mono text-[10px] text-fg-subtle">
          {step}
        </span>
        {title}
      </div>
      {meta}
    </div>
    <div className="min-w-0">{children}</div>
  </div>
);
